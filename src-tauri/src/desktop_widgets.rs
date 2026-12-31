//! Detached widgets are Crest-owned top-level windows. Explorer owns them in the
//! z-order without becoming the parent of the WebView2 child window.

mod layout;

use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc,
};
use std::time::{Duration, Instant};

use self::layout::{arrange, Layout, Placement, Priority, Screen};
use crate::{display, taskbar::genie::motion::spring};

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, EventTarget, Manager, Monitor, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use tokio::sync::Mutex;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Dwm::DwmFlush;
use windows::Win32::Graphics::Gdi::{MonitorFromWindow, HMONITOR, MONITOR_DEFAULTTONEAREST};
use windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
use windows::Win32::UI::Shell::{
    DefSubclassProc, RemoveWindowSubclass, SHQueryUserNotificationState, SetWindowSubclass,
    QUNS_RUNNING_D3D_FULL_SCREEN,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetForegroundWindow, GetShellWindow, GetWindow, GetWindowLongPtrW, GetWindowRect,
    IsWindow, IsWindowVisible, SetWindowLongPtrW, SetWindowPos, ShowWindow, WindowFromPoint,
    GA_ROOT, GWLP_HWNDPARENT, GWL_EXSTYLE, GWL_STYLE, GW_OWNER, HWND_BOTTOM, HWND_TOP, STYLESTRUCT,
    SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SWP_SHOWWINDOW,
    SW_HIDE, WINDOWPOS, WINDOW_LONG_PTR_INDEX, WM_ENTERSIZEMOVE, WM_ERASEBKGND, WM_EXITSIZEMOVE,
    WM_MOVING, WM_NCACTIVATE, WM_NCDESTROY, WM_STYLECHANGING, WM_WINDOWPOSCHANGING, WS_CAPTION,
    WS_EX_WINDOWEDGE, WS_POPUP, WS_SYSMENU, WS_THICKFRAME,
};

const PAGE: &str = "desktop-widget.html";
const MOVED: &str = "desktop-widget://moved";
const VISIBILITY: &str = "desktop-widget://visibility";
const SLEEP: &str = "desktop-widget://sleep";
const SLEEP_AFTER: Duration = Duration::from_secs(20);
const WATCH: Duration = Duration::from_millis(400);
const DRAG_SUBCLASS: usize = 1;

/// Original cards keep their labels and settings. Additional cards get a UUID,
/// and only known kinds may create windows or use kind-specific commands.
pub(crate) fn widget_kind(id: &str) -> Option<&str> {
    let kind = if let Some((kind, key)) = id.split_once('-') {
        if key.len() != 36
            || !key.bytes().enumerate().all(|(i, byte)| {
                if matches!(i, 8 | 13 | 18 | 23) {
                    byte == b'-'
                } else {
                    byte.is_ascii_hexdigit()
                }
            })
        {
            return None;
        }
        kind
    } else {
        id
    };
    match kind {
        "clock" | "calendar" | "weather" | "music" | "system" | "notes" | "photos"
        | "reminders" | "ssh" | "folder" => Some(kind),
        _ => None,
    }
}

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Size {
    S,
    M,
    L,
}

impl Size {
    fn dimensions(self, kind: &str) -> (f64, f64) {
        match self {
            Size::S => (160.0, 160.0),
            Size::M => (336.0, 160.0),
            Size::L if kind == "weather" => (512.0, 336.0),
            Size::L => (336.0, 336.0),
        }
    }
}

impl WidgetRequest {
    fn destination(&self) -> Option<&Position> {
        self.pending.as_ref().or(self.position.as_ref())
    }

    fn dimensions(&self) -> (f64, f64) {
        self.size.dimensions(widget_kind(&self.id).unwrap_or_default())
    }
}

/// Logical pixels from the top-left of the monitor's work area.
#[derive(Clone, Deserialize, PartialEq, Serialize)]
pub struct Position {
    monitor: String,
    x: f64,
    y: f64,
}

#[derive(Deserialize)]
pub struct WidgetRequest {
    id: String,
    size: Size,
    locked: bool,
    // Last confirmed position and the requested destination, if still in flight.
    position: Option<Position>,
    pending: Option<Position>,
}

#[derive(Default)]
struct Motion {
    dragging: AtomicBool,
    expanded: AtomicBool,
    // Invalidate queued animation frames on a new target, a new drag or close.
    revision: AtomicU64,
}

struct Realized {
    window: WebviewWindow,
    hwnd: isize,
    motion: Arc<Motion>,
    // Always the saved footprint, even during a folder expansion or resize preview.
    target: Option<Layout>,
    slide_start: Option<Instant>,
    visibility: Option<Visibility>,
    covered_since: Option<Instant>,
}

struct Host {
    wanted: Vec<WidgetRequest>,
    windows: BTreeMap<String, Realized>,
    screens: Vec<Screen>,
    watching: bool,
    snap: bool,
    reduced_motion: bool,
}

fn keep_positions(widgets: &mut [WidgetRequest], previous: &[WidgetRequest]) {
    // A toggle can arrive before the notch has persisted a native drag.
    // Keep the host's position as long as the widget stays enabled.
    for widget in widgets {
        if let Some(previous) = previous.iter().find(|request| request.id == widget.id) {
            widget.position.clone_from(&previous.position);
            if widget.pending.is_none() {
                widget.pending.clone_from(&previous.pending);
            }
        }
    }
}

static HOST: Mutex<Host> = Mutex::const_new(Host {
    wanted: Vec::new(),
    windows: BTreeMap::new(),
    screens: Vec::new(),
    watching: false,
    snap: true,
    reduced_motion: false,
});

/// The notch owns the list of enabled widgets. As with the detached timer, a
/// window must be built from an async command rather than inside a Win32 event.
#[tauri::command]
pub async fn desktop_widgets_apply(
    mut widgets: Vec<WidgetRequest>,
    snap: bool,
    restore: bool,
    reduced_motion: bool,
    app: AppHandle,
) -> Result<(), String> {
    let mut seen = BTreeSet::new();
    for widget in &widgets {
        if widget_kind(&widget.id).is_none() {
            return Err("invalid-widget-id".into());
        }
        if !seen.insert(&widget.id) {
            return Err("duplicate-widget".into());
        }
        if widget.position.iter().chain(&widget.pending).any(|p| {
            p.monitor.is_empty()
                || p.monitor.len() > 256
                || p.monitor.chars().any(char::is_control)
                || !p.x.is_finite()
                || !p.y.is_finite()
        }) {
            return Err("invalid-widget-position".into());
        }
    }

    let mut host = HOST.lock().await;
    if !restore {
        keep_positions(&mut widgets, &host.wanted);
    }
    let resized = widgets.iter().position(|new| {
        !restore
            && host
                .wanted
                .iter()
                .any(|old| old.id == new.id && old.size != new.size)
    });
    host.snap = snap;
    host.reduced_motion = reduced_motion;
    host.wanted = widgets;
    let result = reconcile(&app, &mut host, resized);
    if !host.watching && !(host.wanted.is_empty() && host.windows.is_empty()) {
        host.watching = true;
        tauri::async_runtime::spawn(watch(app));
    }
    result
}

async fn watch(app: AppHandle) {
    let mut next_layout = Instant::now() + Duration::from_secs(2);
    loop {
        tokio::time::sleep(WATCH).await;
        let mut host = HOST.lock().await;
        if host.wanted.is_empty() && host.windows.is_empty() {
            host.watching = false;
            break;
        }
        if Instant::now() >= next_layout
            && !host
                .windows
                .values()
                .any(|w| w.motion.dragging.load(Ordering::Relaxed))
        {
            // Explorer can briefly lose its owner and destroy its owned windows.
            let _ = reconcile(&app, &mut host, None);
            next_layout = Instant::now() + Duration::from_secs(2);
        }
        let scene = Scene::read();
        for (id, slot) in &mut host.windows {
            slot.update_visibility(id, &scene, false);
        }
    }
}

#[derive(Serialize, Clone, Copy, PartialEq)]
struct Visibility {
    covered: bool,
    sleeping: bool,
    fullscreen: bool,
    battery: bool,
    background: bool,
}

struct Scene {
    suspended: bool,
    fullscreen: Option<HMONITOR>,
    battery: bool,
    background: bool,
}

impl Scene {
    fn read() -> Self {
        let front = unsafe { GetForegroundWindow() };
        let background = !front.is_invalid() && !display::is_desktop(front) && !crest_hwnd(front);
        let fullscreen = if background {
            let monitor = unsafe { MonitorFromWindow(front, MONITOR_DEFAULTTONEAREST) };
            let exclusive = unsafe { SHQueryUserNotificationState() }
                .is_ok_and(|s| s == QUNS_RUNNING_D3D_FULL_SCREEN);
            display::fills(front, monitor, exclusive).then_some(monitor)
        } else {
            None
        };
        let mut power = SYSTEM_POWER_STATUS::default();
        let battery = unsafe { GetSystemPowerStatus(&mut power) }.is_ok()
            && power.ACLineStatus == 0
            && power.BatteryFlag & 128 == 0;
        Self {
            suspended: crate::sysevents::locked() || crate::standby::settling(),
            fullscreen,
            battery,
            background,
        }
    }

    fn visibility(&self, hwnd: HWND, covered_since: &mut Option<Instant>) -> Visibility {
        let fullscreen = self.fullscreen.is_some_and(|monitor| {
            (unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) }) == monitor
        });
        let covered = self.suspended
            || !unsafe { IsWindowVisible(hwnd) }.as_bool()
            || window_rect(hwnd).is_some_and(|rect| obscured(hwnd, rect));
        Visibility {
            covered,
            sleeping: sleeping(covered_since, covered, self.suspended, Instant::now()),
            fullscreen,
            battery: self.battery,
            background: self.background,
        }
    }
}

// Keep the grace period on the native clock. A covered WebView may throttle timers.
fn sleeping(since: &mut Option<Instant>, covered: bool, suspended: bool, now: Instant) -> bool {
    if !covered {
        *since = None;
        return false;
    }
    now.duration_since(*since.get_or_insert(now)) >= SLEEP_AFTER || suspended
}

impl Realized {
    fn update_visibility(&mut self, id: &str, scene: &Scene, seed: bool) {
        let hwnd = HWND(self.hwnd as _);
        if !crest_hwnd(hwnd) {
            return;
        }
        let state = scene.visibility(hwnd, &mut self.covered_since);
        if !seed && self.visibility == Some(state) {
            return;
        }
        let was_sleeping = self.visibility.is_some_and(|previous| previous.sleeping);
        if was_sleeping != state.sleeping {
            crate::memory::memory_low(state.sleeping, self.window.clone());
        }
        if seed || was_sleeping != state.sleeping {
            let _ = self.window.emit_to(EventTarget::webview_window("notch"), SLEEP, (id, state.sleeping));
        }
        self.visibility = Some(state);
        let _ = self.window.emit_to(
            EventTarget::webview_window(self.window.label()),
            VISIBILITY,
            state,
        );
    }
}

/// Skip the transparent rounded corners. If any of the five samples reaches
/// this card or the desktop, keep its content live.
fn obscured(hwnd: HWND, bounds: RECT) -> bool {
    let dx = (bounds.right - bounds.left) / 8;
    let dy = (bounds.bottom - bounds.top) / 8;
    let (left, right) = (bounds.left + dx, bounds.right - dx);
    let (top, bottom) = (bounds.top + dy, bounds.bottom - dy);
    [
        (left, top),
        (right, top),
        (left, bottom),
        (right, bottom),
        ((left + right) / 2, (top + bottom) / 2),
    ]
    .iter()
    .all(|&(x, y)| {
        let above = unsafe { GetAncestor(WindowFromPoint(POINT { x, y }), GA_ROOT) };
        !above.is_invalid() && above != hwnd && !display::is_desktop(above)
    })
}

pub(crate) async fn visibility_seed(id: &str) {
    if let Some(slot) = HOST.lock().await.windows.get_mut(id) {
        slot.update_visibility(id, &Scene::read(), true);
    }
}

fn reconcile(app: &AppHandle, host: &mut Host, resized: Option<usize>) -> Result<(), String> {
    let mut error = None;
    host.windows.retain(|id, slot| {
        if host.wanted.iter().any(|request| request.id == *id) {
            return live_handle(&slot.window).is_some();
        }
        if live_handle(&slot.window).is_some() {
            if let Err(failed) = slot.window.destroy() {
                error.get_or_insert(failed.to_string());
                return true;
            }
        }
        false
    });

    if host.wanted.is_empty() {
        return error.map_or(Ok(()), Err);
    }

    let Some(owner) = shell_owner() else {
        for slot in host.windows.values() {
            let hwnd = slot.hwnd;
            let _ = slot.window.run_on_main_thread(move || {
                let hwnd = HWND(hwnd as _);
                if crest_hwnd(hwnd) && shell_owner().is_none() {
                    let _ = unsafe { ShowWindow(hwnd, SW_HIDE) };
                }
            });
        }
        return error.map_or(Ok(()), Err);
    };
    let monitors = app.available_monitors().unwrap_or_default();
    let mut screens: Vec<_> = monitors.iter().filter_map(Screen::new).collect();
    if screens.is_empty() {
        return error.map_or(Ok(()), Err);
    }
    if let Some(primary) = app
        .primary_monitor()
        .ok()
        .flatten()
        .as_ref()
        .and_then(Screen::new)
    {
        if let Some(index) = screens.iter().position(|s| s.name == primary.name) {
            screens.swap(0, index);
        }
    }
    host.screens = screens;
    for request in &host.wanted {
        if !host.windows.contains_key(&request.id) {
            match build(app, request) {
                Ok(slot) => {
                    host.windows.insert(request.id.clone(), slot);
                }
                Err(failed) => {
                    error.get_or_insert(failed);
                }
            }
        }
    }
    let mut entries = placement_requests(host);
    if let Some(i) = resized {
        if entries[i].priority == Priority::Existing {
            entries[i].priority = Priority::Moving;
        }
    }
    arrange(&host.screens, &mut entries, None);
    apply_layout(app, host, entries, owner, false)?;
    error.map_or(Ok(()), Err)
}

fn placement_requests(host: &Host) -> Vec<Placement> {
    host.wanted
        .iter()
        .map(|request| {
            let mut screen = 0;
            let mut priority = Priority::New;
            let mut at = (0.0, 0.0);
            if let Some(position) = request.destination() {
                at = (position.x, position.y);
                if let Some(index) = host.screens.iter().position(|s| s.name == position.monitor) {
                    screen = index;
                    priority = if request.locked {
                        Priority::Locked
                    } else {
                        Priority::Existing
                    };
                } else {
                    priority = Priority::Disconnected;
                }
            }
            let layout = host.screens[screen].layout(request.dimensions(), at);
            Placement {
                screen,
                layout,
                priority,
            }
        })
        .collect()
}

/// A target can spend some time in the UI queue, in a slide, or behind a
/// temporary expanded viewport. Only the actual compact window can confirm it.
fn confirm_positions(app: &AppHandle, host: &mut Host) {
    if host.wanted.iter().all(|request| request.pending.is_none()) {
        return;
    }
    let Some(owner) = shell_owner() else { return };
    for request in &mut host.wanted {
        let Some(position) = &request.pending else {
            continue;
        };
        let Some(slot) = host.windows.get(&request.id) else {
            continue;
        };
        let Some(screen) = host.screens.iter().find(|s| s.name == position.monitor) else {
            continue;
        };
        let expected = screen.layout(request.dimensions(), (position.x, position.y));
        let hwnd = HWND(slot.hwnd as _);
        if slot.target != Some(expected)
            || slot.motion.dragging.load(Ordering::Relaxed)
            || slot.motion.expanded.load(Ordering::Relaxed)
            || !crest_hwnd(hwnd)
            || !visible_on_desktop(hwnd, owner)
            || window_rect(hwnd).map(Layout::from) != Some(expected)
        {
            continue;
        }
        let moved = Move {
            id: request.id.clone(),
            position: position.clone(),
        };
        if app.emit_to("notch", MOVED, moved).is_ok() {
            request.position = request.pending.take();
        }
    }
}

// A Win32 callback must never block on HOST. Re-read the latest pending targets
// after reacquiring it, so a superseded move cannot publish stale coordinates.
fn confirm_after_move(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut host = HOST.lock().await;
        confirm_positions(&app, &mut host);
    });
}

/// The preview and drop use the same plan. Only a committed layout touches
/// persistence. A disconnected screen's positions stay intact for its return.
fn apply_layout(
    app: &AppHandle,
    host: &mut Host,
    entries: Vec<Placement>,
    owner: isize,
    preview: bool,
) -> Result<(), String> {
    let mut slides = Vec::new();
    let mut error = None;
    for (request, entry) in host.wanted.iter_mut().zip(entries) {
        let Some(slot) = host.windows.get_mut(&request.id) else {
            continue;
        };
        if slot.motion.dragging.load(Ordering::Relaxed) {
            continue;
        }
        // Reserve the final slot while it moves. Other requests and retries use
        // this destination, but a drag preview never changes the saved layout.
        if !preview && entry.priority != Priority::Disconnected {
            let screen = &host.screens[entry.screen];
            let (x, y) = screen.relative(entry.layout.x, entry.layout.y);
            let position = Position {
                monitor: screen.name.clone(),
                x,
                y,
            };
            request.pending = (request.position.as_ref() != Some(&position)).then_some(position);
        }
        if slot.motion.expanded.load(Ordering::Relaxed) {
            slot.target = Some(entry.layout);
            // Keep the editor's bounds while recovering from a shell restart.
            let hwnd = HWND(slot.hwnd as _);
            if !preview && !visible_on_desktop(hwnd, owner) {
                let motion = slot.motion.clone();
                let handle = slot.hwnd;
                let _ = slot.window.run_on_main_thread(move || {
                    let hwnd = HWND(handle as _);
                    if motion.expanded.load(Ordering::Relaxed) {
                        if let Some(rect) = window_rect(hwnd) {
                            position_widget(hwnd, owner, rect.into(), true);
                        }
                    }
                });
            }
        } else {
            if preview && slot.target == Some(entry.layout) {
                continue;
            }
            if let Err(failed) = place(slot, entry.layout, owner, host.reduced_motion, &mut slides) {
                error.get_or_insert(failed);
            }
        }
    }
    if !preview {
        // No move needed if the drag already ended at the target.
        confirm_positions(app, host);
    }
    if !slides.is_empty() {
        animate(app.clone(), slides);
    }
    error.map_or(Ok(()), Err)
}

/// Resize just the existing widget window, once at either end of the animation.
/// The layout engine and persisted positions only see the original footprint.
#[tauri::command]
pub async fn desktop_widget_expand(
    window: WebviewWindow,
    open: bool,
    rows: Option<u8>,
    resize: Option<bool>,
) -> Result<[i32; 6], String> {
    let id = window
        .label()
        .strip_prefix("desktop-widget-")
        .ok_or("invalid-widget-id")?;
    let kind = widget_kind(id).ok_or("invalid-widget-id")?;
    let resize = resize.unwrap_or(false);
    let size = match (resize, kind) {
        (true, "clock") => Size::M.dimensions(kind),
        (true, "folder" | "calendar" | "weather" | "system" | "notes" | "photos" | "reminders") => {
            Size::L.dimensions(kind)
        }
        (false, "folder") => (448., 92. + 90. * f64::from(rows.unwrap_or(4).clamp(2, 4))),
        _ => return Err("not-allowed".into()),
    };
    let mut host = HOST.lock().await;
    if resize && open && !host.wanted.iter().any(|w| w.id == id && !w.locked) {
        return Err("widget-locked".into());
    }
    let slot = host.windows.get(id).ok_or("folder-closed")?;
    let hwnd = slot.hwnd;
    if live_handle(&window) != Some(hwnd) || slot.motion.dragging.load(Ordering::Relaxed) {
        return Err("folder-busy".into());
    }
    let home = slot.target.ok_or("folder-pending")?;
    let screen = host
        .screens
        .iter()
        .max_by_key(|s| s.overlap(home))
        .ok_or("no-screen")?;
    let mut expanded = screen.layout(size, (0., 0.));
    expanded.height = expanded.height.max(home.height).min(screen.height);
    // Anchor resize previews to the card's top left. At a monitor edge only
    // the transparent margin moves; the card keeps its saved screen offset.
    let (x, y) = if resize {
        (home.x, home.y)
    } else {
        (home.x + (home.width - expanded.width) / 2, home.y + (home.height - expanded.height) / 2)
    };
    expanded.x = x.clamp(screen.x, screen.x + screen.width - expanded.width);
    expanded.y = y.clamp(screen.y, screen.y + screen.height - expanded.height);
    let origin = [
        home.x - expanded.x,
        home.y - expanded.y,
        home.width,
        home.height,
        expanded.width,
        expanded.height,
    ];
    let Some(owner) = shell_owner() else {
        // A blur can close the editor while Explorer is restarting. Let the
        // next layout restore the compact card at its saved position.
        if !open {
            slot.motion.expanded.store(false, Ordering::Relaxed);
        }
        return Err("no-desktop".into());
    };
    let bounds = if open { expanded } else { home };
    let handle = HWND(hwnd as _);
    if slot.motion.expanded.load(Ordering::Relaxed) == open
        && visible_on_desktop(handle, owner)
        && window_rect(handle).map(Layout::from) == Some(bounds)
    {
        return Ok(origin);
    }
    let motion = slot.motion.clone();
    motion.revision.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = tokio::sync::oneshot::channel();
    window
        .run_on_main_thread(move || {
            let handle = HWND(hwnd as _);
            // WM_WINDOWPOSCHANGING runs inside SetWindowPos. Allow an explicit
            // expansion to rise above the other cards before that message.
            motion.expanded.store(open, Ordering::Relaxed);
            let ok = position_widget(handle, owner, bounds, open);
            if !ok && open {
                motion.expanded.store(false, Ordering::Relaxed);
                position_widget(handle, owner, home, false);
            }
            let _ = tx.send(ok);
        })
        .map_err(|e| e.to_string())?;
    let ok = rx.await.unwrap_or(false);
    if let Some(slot) = host.windows.get_mut(id) {
        slot.slide_start = None;
    }
    if !ok {
        return Err("folder-resize-failed".into());
    }
    if !open {
        confirm_positions(window.app_handle(), &mut host);
    }
    Ok(origin)
}

fn build(app: &AppHandle, request: &WidgetRequest) -> Result<Realized, String> {
    // Match the notch's WebView2 options and portable profile so widget pages
    // share the same app origin and localStorage as its other windows.
    let mut config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "notch")
        .cloned()
        .ok_or("Desktop widgets need the notch window configuration")?;
    let id = &request.id;
    config.label = format!("desktop-widget-{id}");
    config.title = format!("Crest Desktop Widget - {id}");
    config.url = WebviewUrl::App(PAGE.into());
    (config.width, config.height) = request.dimensions();
    config.visible = false;
    config.focus = false;
    config.focusable = true;
    config.decorations = false;
    config.transparent = true;
    config.shadow = false;
    config.resizable = false;
    config.minimizable = false;
    config.maximizable = false;
    config.always_on_top = false;
    // The window starts hidden. Changing Tao flags after a native show would
    // reapply that hidden flag and the non-client styles on each transition.
    config.always_on_bottom = false;
    config.skip_taskbar = true;
    // Use WebView2's own drop target, as in the notch (drop.rs).
    config.drag_drop_enabled = false;
    let mut builder = WebviewWindowBuilder::from_config(app, &config)
        .map_err(|error| error.to_string())?
        .on_navigation(crate::own_page);
    if let Some(dir) = crate::portable::data_dir() {
        builder = builder.data_directory(dir);
    }
    let window = builder.build().map_err(|error| error.to_string())?;
    if widget_kind(id) == Some("folder") {
        crate::drop::install_folder(&window);
    }
    crate::display::keep_out_of_alt_tab(&window);
    crate::capture::exclude_if_capturing(app);
    let motion = Arc::new(Motion::default());
    let hook = DragHook {
        app: app.clone(),
        id: id.clone(),
        motion: motion.clone(),
        alignment: Cell::default(),
        preview: Cell::default(),
    };
    let Some(hwnd) = live_handle(&window) else {
        let _ = window.destroy();
        return Err("widget-window-missing".to_owned());
    };
    let result = {
        window
            .run_on_main_thread(move || {
                let hwnd = HWND(hwnd as _);
                if !crest_hwnd(hwnd) {
                    return;
                }
                let data = Box::into_raw(Box::new(hook));
                if !unsafe {
                    SetWindowSubclass(hwnd, Some(drag_proc), DRAG_SUBCLASS, data as usize)
                }
                .as_bool()
                {
                    drop(unsafe { Box::from_raw(data) });
                }
                prepare_frame(hwnd);
            })
            .map_err(|error| error.to_string())
    };
    if let Err(error) = result {
        let _ = window.destroy();
        return Err(error);
    }
    Ok(Realized {
        window,
        hwnd,
        motion,
        target: None,
        slide_start: None,
        visibility: None,
        covered_since: None,
    })
}

fn crest_hwnd(hwnd: HWND) -> bool {
    display::window_pid(hwnd) == std::process::id()
}

fn live_handle(window: &WebviewWindow) -> Option<isize> {
    let hwnd = window.hwnd().ok()?;
    crest_hwnd(HWND(hwnd.0)).then_some(hwnd.0 as isize)
}

fn shell_owner() -> Option<isize> {
    let hwnd = unsafe { GetShellWindow() };
    (!hwnd.is_invalid() && unsafe { IsWindow(Some(hwnd)) }.as_bool()).then_some(hwnd.0 as isize)
}

fn window_rect(hwnd: HWND) -> Option<RECT> {
    let mut rect = RECT::default();
    unsafe { GetWindowRect(hwnd, &mut rect) }
        .is_ok()
        .then_some(rect)
}

// Tao hides the caption with WM_NCCALCSIZE but keeps its style on top-level
// windows. Activation during a native drag can paint that caption over WebView2.
fn widget_style(index: WINDOW_LONG_PTR_INDEX, style: u32) -> u32 {
    match index {
        GWL_STYLE => (style & !(WS_CAPTION | WS_SYSMENU | WS_THICKFRAME).0) | WS_POPUP.0,
        GWL_EXSTYLE => style & !WS_EX_WINDOWEDGE.0,
        _ => style,
    }
}

fn prepare_frame(hwnd: HWND) {
    for index in [GWL_STYLE, GWL_EXSTYLE] {
        let style = unsafe { GetWindowLongPtrW(hwnd, index) } as u32;
        let next = widget_style(index, style);
        if style != next {
            unsafe { SetWindowLongPtrW(hwnd, index, next as isize) };
        }
    }
    let _ = unsafe {
        SetWindowPos(
            hwnd,
            None,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        )
    };
    // The WebView paints alpha, the rounded edge and its shadow. A binary GDI
    // region at that same radius would cut off antialiasing on fractional DPI.
}

fn current_owner(hwnd: HWND) -> Option<isize> {
    unsafe { GetWindow(hwnd, GW_OWNER) }
        .ok()
        .map(|owner| owner.0 as isize)
}

fn visible_on_desktop(hwnd: HWND, owner: isize) -> bool {
    current_owner(hwnd) == Some(owner) && unsafe { IsWindowVisible(hwnd) }.as_bool()
}

/// Creation, expansion and collapse use one native show/position operation.
/// The user's click supplies focus. A late resize must not take it back.
fn position_widget(hwnd: HWND, owner: isize, bounds: Layout, expanded: bool) -> bool {
    if !crest_hwnd(hwnd) || shell_owner() != Some(owner) {
        return false;
    }
    // Change the owner, not the parent: WebView2 retains its own DPI context.
    if current_owner(hwnd) != Some(owner) {
        unsafe { SetWindowLongPtrW(hwnd, GWLP_HWNDPARENT, owner) };
        if current_owner(hwnd) != Some(owner) {
            return false;
        }
    }
    unsafe {
        SetWindowPos(
            hwnd,
            Some(if expanded { HWND_TOP } else { HWND_BOTTOM }),
            bounds.x,
            bounds.y,
            bounds.width,
            bounds.height,
            SWP_NOACTIVATE | SWP_SHOWWINDOW,
        )
        .is_ok()
            && IsWindowVisible(hwnd).as_bool()
    }
}

struct Slide {
    hwnd: isize,
    from: Layout,
    to: Layout,
    motion: Arc<Motion>,
    revision: u64,
}

impl Slide {
    fn current(&self) -> bool {
        self.motion.revision.load(Ordering::Relaxed) == self.revision
    }

    fn draw(&self, amount: f64) {
        if !self.current() {
            return;
        }
        let interpolate = |a: i32, b: i32| a + (f64::from(b - a) * amount).round() as i32;
        let x = interpolate(self.from.x, self.to.x);
        let y = interpolate(self.from.y, self.to.y);
        let _ = unsafe {
            SetWindowPos(
                HWND(self.hwnd as _),
                None,
                x,
                y,
                0,
                0,
                SWP_NOACTIVATE | SWP_NOSIZE | SWP_NOZORDER,
            )
        };
    }
}

/// One compositor-paced spring for all cards changing places. DwmFlush never
/// runs on the UI thread. Re-targeting starts at the current physical position.
fn animate(app: AppHandle, slides: Vec<Slide>) {
    tauri::async_runtime::spawn_blocking(move || {
        let curve = spring(0.24, 0.12); // springs.snappy in design/motion.ts
        let start = Instant::now();
        let slides = Arc::new(slides);
        let queued = Arc::new(AtomicBool::new(false));
        while slides.iter().any(Slide::current) {
            let elapsed = start.elapsed().as_secs_f64();
            let done = curve.settled(elapsed);
            if done || !queued.swap(true, Ordering::Relaxed) {
                let batch = slides.clone();
                let pending = queued.clone();
                let amount = if done { 1.0 } else { curve.at(elapsed) };
                let finished = done.then(|| app.clone());
                if app
                    .run_on_main_thread(move || {
                        for slide in batch.iter() {
                            slide.draw(amount);
                        }
                        pending.store(false, Ordering::Relaxed);
                        if let Some(app) = finished {
                            confirm_after_move(app);
                        }
                    })
                    .is_err()
                    || done
                {
                    return;
                }
            }
            let before = Instant::now();
            let _ = unsafe { DwmFlush() };
            if before.elapsed() < Duration::from_millis(2) {
                // Compositor unavailable (for example in a remote session).
                std::thread::sleep(Duration::from_millis(8));
            }
        }
    });
}

fn place(
    slot: &mut Realized,
    layout: Layout,
    owner: isize,
    reduced_motion: bool,
    slides: &mut Vec<Slide>,
) -> Result<(), String> {
    let hwnd = live_handle(&slot.window).ok_or("widget-window-missing")?;
    let window_hwnd = HWND(hwnd as _);
    let current = window_rect(window_hwnd).map(Layout::from);
    let visible = visible_on_desktop(window_hwnd, owner);
    let changed = slot.target.replace(layout) != Some(layout);
    // A drag preview can still be animating when the pointer is released.
    // Let it finish without re-starting the same spring from rest.
    if visible
        && !changed
        && !reduced_motion
        && slot
            .slide_start
            .is_some_and(|start| start.elapsed() < Duration::from_millis(400))
    {
        return Ok(());
    }
    slot.slide_start = None;
    if visible && current == Some(layout) {
        if changed {
            slot.motion.revision.fetch_add(1, Ordering::Relaxed);
        }
        return Ok(());
    }
    let motion = slot.motion.clone();
    let revision = motion.revision.fetch_add(1, Ordering::Relaxed) + 1;
    if visible && !reduced_motion {
        if let Some(from) =
            current.filter(|old| old.width == layout.width && old.height == layout.height)
        {
            slot.slide_start = Some(Instant::now());
            slides.push(Slide {
                hwnd,
                from,
                to: layout,
                motion,
                revision,
            });
            return Ok(());
        }
    }
    let app = slot.window.app_handle().clone();
    slot.window
        .run_on_main_thread(move || {
            let hwnd = HWND(hwnd as _);
            if motion.revision.load(Ordering::Relaxed) != revision
                || motion.dragging.load(Ordering::Relaxed)
            {
                return;
            }
            if position_widget(hwnd, owner, layout, false) {
                confirm_after_move(app);
            }
        })
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[derive(Default, Clone, Copy, PartialEq, Serialize)]
struct Alignment {
    dragging: bool,
    x: bool,
    y: bool,
}

struct DragHook {
    app: AppHandle,
    id: String,
    motion: Arc<Motion>,
    alignment: Cell<Alignment>,
    preview: Cell<Option<Layout>>,
}

impl DragHook {
    fn align(&self, state: Alignment) {
        if self.alignment.replace(state) != state {
            let label = format!("desktop-widget-{}", self.id);
            let _ = self.app.emit_to(
                EventTarget::webview_window(label),
                "desktop-widget://align",
                state,
            );
        }
    }

    fn moving(&self, rect: RECT) {
        // The async reconciler may be waiting for the UI thread. Do not wait
        // for it inside the synchronous Windows move loop.
        let Ok(mut host) = HOST.try_lock() else {
            return;
        };
        if !host.snap {
            return;
        }
        let Some(index) = host
            .wanted
            .iter()
            .position(|request| request.id == self.id && !request.locked)
        else {
            return;
        };
        let Some((screen, target)) = drop_target(&host, index, rect.into()) else {
            return;
        };
        let threshold = (host.screens[screen].scale * 10.0).round() as u32;
        self.align(Alignment {
            dragging: true,
            x: target.x.abs_diff(rect.left) <= threshold,
            y: target.y.abs_diff(rect.top) <= threshold,
        });
        // Let Windows track the pointer at full speed; only a change of
        // destination cell can move the other windows.
        if self.preview.replace(Some(target)) != Some(target) {
            settle_drag(&self.app, &mut host, index, screen, target, true);
        }
    }
}

unsafe extern "system" fn drag_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _subclass: usize,
    data: usize,
) -> LRESULT {
    let hook = unsafe { &*(data as *const DragHook) };
    match message {
        WM_WINDOWPOSCHANGING if lparam.0 != 0 && !hook.motion.expanded.load(Ordering::Relaxed) => {
            let position = unsafe { &mut *(lparam.0 as *mut WINDOWPOS) };
            if !position.flags.contains(SWP_NOZORDER) {
                position.hwndInsertAfter = HWND_BOTTOM;
            }
        }
        WM_STYLECHANGING if lparam.0 != 0 => {
            // Tao regenerates both style words when its window flags change.
            let style = unsafe { &mut *(lparam.0 as *mut STYLESTRUCT) };
            style.styleNew = widget_style(WINDOW_LONG_PTR_INDEX(wparam.0 as i32), style.styleNew);
        }
        // The WebView paints the entire client area. Suppress the host erase
        // and non-client redraw, but let Tao and WebView2 handle focus.
        WM_ERASEBKGND => return LRESULT(1),
        WM_NCACTIVATE => return unsafe { DefSubclassProc(hwnd, message, wparam, LPARAM(-1)) },
        WM_ENTERSIZEMOVE => {
            hook.motion.revision.fetch_add(1, Ordering::Relaxed);
            hook.motion.dragging.store(true, Ordering::Relaxed);
            hook.preview.set(None);
            hook.align(Alignment {
                dragging: true,
                ..Default::default()
            });
        }
        WM_MOVING if lparam.0 != 0 => {
            hook.moving(unsafe { *(lparam.0 as *const RECT) });
        }
        WM_EXITSIZEMOVE => {
            if hook.motion.dragging.swap(false, Ordering::Relaxed) {
                hook.align(Alignment::default());
                if let Some(rect) = window_rect(hwnd) {
                    // The one message at the end of the native drag also
                    // avoids saving programmatic moves and every drag frame.
                    tauri::async_runtime::spawn(save_drag(
                        hook.app.clone(),
                        hook.id.clone(),
                        hwnd.0 as isize,
                        rect,
                    ));
                }
            }
        }
        WM_NCDESTROY => {
            let handle = hwnd.0 as isize;
            tauri::async_runtime::spawn_blocking(move || {
                crate::capture::glass_live::desktop::forget(handle)
            });
            hook.motion.revision.fetch_add(1, Ordering::Relaxed);
            let _ = unsafe { RemoveWindowSubclass(hwnd, Some(drag_proc), DRAG_SUBCLASS) };
            drop(unsafe { Box::from_raw(data as *mut DragHook) });
        }
        _ => {}
    }
    unsafe { DefSubclassProc(hwnd, message, wparam, lparam) }
}

#[derive(Clone, Serialize)]
struct Move {
    id: String,
    position: Position,
}

fn drop_target(host: &Host, index: usize, rect: Layout) -> Option<(usize, Layout)> {
    let (monitor, screen) = host
        .screens
        .iter()
        .enumerate()
        .max_by_key(|(_, screen)| screen.overlap(rect))?;
    let proposed = screen.layout(
        host.wanted[index].dimensions(),
        screen.relative(rect.x, rect.y),
    );
    if !host.snap {
        return Some((monitor, proposed));
    }
    let peers = host.wanted.iter().enumerate().filter_map(|(i, request)| {
        let position = request.destination()?;
        (i != index && position.monitor == screen.name)
            .then(|| screen.layout(request.dimensions(), (position.x, position.y)))
    });
    Some((monitor, screen.snap(proposed, peers)))
}

fn settle_drag(
    app: &AppHandle,
    host: &mut Host,
    index: usize,
    screen: usize,
    target: Layout,
    preview: bool,
) {
    let Some(owner) = shell_owner() else { return };
    let mut entries = placement_requests(host);
    let old = entries[index].layout;
    entries[index] = Placement {
        screen,
        layout: target,
        priority: Priority::Moving,
    };
    arrange(&host.screens, &mut entries, Some(old));
    let _ = apply_layout(app, host, entries, owner, preview);
}

async fn save_drag(app: AppHandle, id: String, hwnd: isize, rect: RECT) {
    let mut host = HOST.lock().await;
    let Some(slot) = host.windows.get_mut(&id) else {
        return;
    };
    if live_handle(&slot.window) != Some(hwnd) || slot.motion.dragging.load(Ordering::Relaxed) {
        return;
    }
    slot.slide_start = None;
    let Some(index) = host.wanted.iter().position(|request| request.id == id) else {
        return;
    };
    if host.wanted[index].locked {
        let _ = reconcile(&app, &mut host, None);
        return;
    }
    let Some((screen, target)) = drop_target(&host, index, rect.into()) else {
        return;
    };
    settle_drag(&app, &mut host, index, screen, target, false);
}

impl From<RECT> for Layout {
    fn from(rect: RECT) -> Self {
        Self {
            x: rect.left,
            y: rect.top,
            width: rect.right.saturating_sub(rect.left),
            height: rect.bottom.saturating_sub(rect.top),
        }
    }
}

impl Screen {
    fn new(monitor: &Monitor) -> Option<Self> {
        let area = monitor.work_area();
        let scale = monitor.scale_factor();
        if !scale.is_finite() || scale <= 0.0 || area.size.width == 0 || area.size.height == 0 {
            return None;
        }
        let name = monitor
            .name()
            .cloned()
            .unwrap_or_else(|| format!("{}:{}", monitor.position().x, monitor.position().y));
        Some(Self {
            name,
            x: area.position.x,
            y: area.position.y,
            width: i32::try_from(area.size.width).ok()?,
            height: i32::try_from(area.size.height).ok()?,
            scale,
            text_size: crate::text_scale::get(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_uninterrupted_coverage_or_session_suspend_puts_a_card_to_sleep() {
        let mut since = None;
        let now = Instant::now();
        assert!(!sleeping(&mut since, true, false, now));
        assert!(!sleeping(&mut since, true, false, now + Duration::from_secs(19)));
        assert!(!sleeping(&mut since, false, false, now + SLEEP_AFTER));
        let later = now + Duration::from_secs(21);
        assert!(!sleeping(&mut since, true, false, later));
        assert!(sleeping(&mut since, true, false, later + SLEEP_AFTER));
        assert!(!sleeping(&mut since, false, false, later + SLEEP_AFTER));
        assert!(sleeping(&mut since, true, true, later + SLEEP_AFTER));
    }

    #[test]
    fn a_toggle_keeps_the_latest_host_position_for_a_surviving_widget() {
        let previous = [WidgetRequest {
            id: "clock".into(),
            size: Size::S,
            locked: false,
            pending: None,
            position: Some(Position {
                monitor: "Left".into(),
                x: 90.0,
                y: 60.0,
            }),
        }];
        let mut incoming = [
            WidgetRequest {
                id: "clock".into(),
                size: Size::S,
                locked: false,
                pending: None,
                position: Some(Position {
                    monitor: "Primary".into(),
                    x: 10.0,
                    y: 20.0,
                }),
            },
            WidgetRequest {
                id: "weather".into(),
                size: Size::M,
                locked: false,
                pending: None,
                position: None,
            },
        ];
        keep_positions(&mut incoming, &previous);
        let clock = incoming[0].position.as_ref().unwrap();
        assert_eq!(
            (clock.monitor.as_str(), clock.x, clock.y),
            ("Left", 90.0, 60.0)
        );
        assert!(incoming[1].position.is_none());
    }

    #[test]
    fn extra_windows_need_a_known_widget_kind_and_a_valid_instance_key() {
        let uuid = "a6791c3f-a650-4e4b-b843-0392cf992191";
        assert_eq!(widget_kind("clock"), Some("clock"));
        assert_eq!(widget_kind(&format!("folder-{uuid}")), Some("folder"));
        assert_eq!(widget_kind("photos-"), None);
        assert_eq!(widget_kind(&format!("ssh-{uuid}-extra")), None);
        assert_eq!(widget_kind("other"), None);
    }
}
