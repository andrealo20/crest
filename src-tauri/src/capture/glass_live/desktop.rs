//! One Explorer desktop layer for all the cards. Capturing the shell window rather
//! than the monitor keeps apps above the cards out of the glass, without excluding
//! the cards from screenshots. Only the calling card's rectangle goes to its page.
use super::*;
use std::collections::HashMap;
use windows::Win32::UI::WindowsAndMessaging::{GetShellWindow, IsWindow};

static DESKTOP: Mutex<Option<Desktop>> = Mutex::new(None);
const DESKTOP_GPU: &str = "desktop-widget-glass";

struct Card {
    zone: Rect,
    staging: ID3D11Texture2D,
    last: Arc<Vec<u8>>,
    send: Sink,
    alive: Arc<AtomicBool>,
    seq: u32,
}

impl Drop for Card {
    fn drop(&mut self) {
        self.alive.store(false, Ordering::Release);
    }
}

impl Card {
    fn update(&mut self, gpu: &Gpu, frame: &Direct3D11CaptureFrame) -> windows::core::Result<()> {
        if !self.last.is_empty()
            && frame
                .DirtyRegions()
                .is_ok_and(|dirty| dirty_parts(dirty, self.zone).is_empty())
        {
            return Ok(());
        }
        let access: IDirect3DDxgiInterfaceAccess = frame.Surface()?.cast()?;
        let texture: ID3D11Texture2D = unsafe { access.GetInterface()? };
        if read_zone(gpu, &texture, &self.staging, self.zone, &mut self.last)? {
            self.seq = self.seq.wrapping_add(1);
            (self.send)(self.seq, self.last.clone());
        }
        Ok(())
    }
}

struct Layers {
    gpu: Gpu,
    // A still desktop may not produce another frame. Keep one of the pool's
    // buffers for newly shown or moved cards and release it at the next frame.
    current: Option<Direct3D11CaptureFrame>,
    cards: HashMap<isize, Card>,
}

struct Desktop {
    shell: isize,
    bounds: Rect,
    session: GraphicsCaptureSession,
    pool: Direct3D11CaptureFramePool,
    _item: GraphicsCaptureItem,
    layers: Arc<Mutex<Layers>>,
}

impl Drop for Desktop {
    fn drop(&mut self) {
        {
            let mut layers = lock(&self.layers);
            layers.cards.clear();
            if let Some(frame) = layers.current.take() {
                let _ = frame.Close();
            }
        }
        let _ = self.session.Close();
        let _ = self.pool.Close();
        claim(DESKTOP_GPU, None);
    }
}

// The capture thread cannot close its own pool. Ignore late events from
// a previous desktop, including Explorer restarting during a display change.
fn reset(layers: &Arc<Mutex<Layers>>, app: &AppHandle) {
    let (previous, app) = (Arc::downgrade(layers), app.clone());
    tauri::async_runtime::spawn_blocking(move || {
        let mut desktop = lock(&DESKTOP);
        if desktop
            .as_ref()
            .is_some_and(|d| previous.ptr_eq(&Arc::downgrade(&d.layers)))
        {
            desktop.take();
            drop(desktop);
            let _ = app.emit("desktop-widget://glass-reset", ());
        }
    });
}

impl Desktop {
    fn open(
        app: &AppHandle,
        shell: HWND,
        bounds: Rect,
        monitor: HMONITOR,
    ) -> windows::core::Result<Self> {
        let item: GraphicsCaptureItem = unsafe {
            factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()?.CreateForWindow(shell)?
        };
        let size = item.Size()?;
        if size.Width != bounds.w || size.Height != bounds.h {
            return Err(windows::core::Error::from(E_ACCESSDENIED));
        }
        let gpu = gpu(monitor, true)?;
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            &gpu.winrt,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            2,
            size,
        )?;
        let session = pool.CreateCaptureSession(&item)?;
        session.SetIsCursorCaptureEnabled(false)?;
        session.SetIsBorderRequired(false)?;
        session.SetMinUpdateInterval(TimeSpan {
            Duration: interval(Some(24)),
        })?;
        let layers = Arc::new(Mutex::new(Layers {
            gpu,
            current: None,
            cards: HashMap::new(),
        }));
        let (handler, owner) = (Arc::downgrade(&layers), app.clone());
        pool.FrameArrived(&TypedEventHandler::new(
            move |pool: Ref<Direct3D11CaptureFramePool>, _| {
                let (Some(pool), Some(layers)) = (pool.as_ref(), handler.upgrade()) else {
                    return Ok(());
                };
                let mut state = lock(&layers);
                let Ok(frame) = pool.TryGetNextFrame() else {
                    return Ok(());
                };
                if frame.ContentSize().ok() != Some(size) {
                    let _ = frame.Close();
                    reset(&layers, &owner);
                    return Ok(());
                }
                let Layers {
                    gpu,
                    current,
                    cards,
                } = &mut *state;
                if let Some(previous) = current.take() {
                    let _ = previous.Close();
                }
                for card in cards.values_mut() {
                    if card.update(gpu, &frame).is_err()
                        && unsafe { gpu.device.GetDeviceRemovedReason() }.is_err()
                    {
                        reset(&layers, &owner);
                        break;
                    }
                }
                *current = Some(frame);
                Ok(())
            },
        ))?;
        let (closed, owner) = (Arc::downgrade(&layers), app.clone());
        item.Closed(&TypedEventHandler::new(move |_, _| {
            if let Some(layers) = closed.upgrade() {
                reset(&layers, &owner);
            }
            Ok(())
        }))?;
        session.StartCapture()?;
        claim(DESKTOP_GPU, lock(&layers).gpu.luid);
        Ok(Self {
            shell: shell.0 as isize,
            bounds,
            session,
            pool,
            _item: item,
            layers,
        })
    }
}

pub(super) fn halt() {
    lock(&DESKTOP).take();
}

pub(crate) fn forget(hwnd: isize) {
    let mut desktop = lock(&DESKTOP);
    if let Some(source) = desktop.as_ref() {
        let mut layers = lock(&source.layers);
        layers.cards.remove(&hwnd);
        if !layers.cards.is_empty() {
            return;
        }
    }
    desktop.take();
}

fn subscribe(window: WebviewWindow, hwnd: isize, gen: u32) -> Result<(), &'static str> {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let _ = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
    let shell = unsafe { GetShellWindow() };
    let (bounds, _, monitor) = backdrop::placement(shell).ok_or("no-desktop")?;
    let (win, _, _) = backdrop::placement(HWND(hwnd as _)).ok_or("no-window")?;
    let (at, zone, _) = clip(
        Rect {
            x: 0,
            y: 0,
            w: win.w,
            h: win.h,
        },
        win,
        bounds,
    )
    .ok_or("no-window")?;
    let mut desktop = lock(&DESKTOP);
    let remote = unsafe { GetSystemMetrics(SM_REMOTESESSION) } != 0 || crate::sysevents::remote();
    if let Some(why) = refusal(
        crate::terminal::windows_build(),
        true,
        backdrop::transparency(),
        remote,
        crate::sysevents::locked(),
        crate::standby::settling(),
    ) {
        return Err(why);
    }
    if desktop
        .as_ref()
        .is_some_and(|d| d.shell != shell.0 as isize || d.bounds != bounds)
    {
        desktop.take();
        let _ = window.app_handle().emit("desktop-widget://glass-reset", ());
    }
    if desktop.is_none() {
        if !borderless() {
            return Err("border-denied");
        }
        let stream = Desktop::open(window.app_handle(), shell, bounds, monitor);
        if stream.is_err() {
            claim(DESKTOP_GPU, None);
        }
        *desktop = Some(stream.map_err(|_| "failed")?);
    }
    let source = desktop.as_ref().unwrap();
    let mut layers = lock(&source.layers);
    if !unsafe { IsWindow(Some(HWND(hwnd as _))) }.as_bool() {
        return Err("no-window");
    }
    let alive = Arc::new(AtomicBool::new(true));
    let mut card = Card {
        zone,
        staging: staging(&layers.gpu.device, zone).map_err(|_| "failed")?,
        last: Arc::default(),
        send: to_page(window, alive.clone(), gen, at, win),
        alive,
        seq: 0,
    };
    if let Some(frame) = &layers.current {
        let _ = card.update(&layers.gpu, frame);
    }
    layers.cards.insert(hwnd, card);
    Ok(())
}

/// A non-zero generation subscribes or relocates this card. Zero releases it.
#[tauri::command]
pub async fn desktop_widget_live(window: WebviewWindow, generation: u32) -> Result<(), String> {
    if window
        .label()
        .strip_prefix("desktop-widget-")
        .and_then(crate::desktop_widgets::widget_kind)
        .is_none()
    {
        return Err("not-allowed".into());
    }
    let hwnd = own_hwnd(&window);
    if generation != 0 {
        if let Some(reason) = support(&window).await {
            return Err(reason.into());
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        if generation == 0 {
            forget(hwnd);
            Ok(())
        } else {
            subscribe(window, hwnd, generation).inspect_err(|_| forget(hwnd))
        }
    })
    .await
    .unwrap_or(Err("failed"))
    .map_err(String::from)
}
