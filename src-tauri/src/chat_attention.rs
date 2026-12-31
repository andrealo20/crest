//! Optional Windows attention signals from WeChat and QQ. A shell flash identifies a window, not a message.
use std::cell::RefCell;
use std::collections::HashSet;
use std::path::Path;
use std::sync::{mpsc, Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde::Serialize;
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System};
use tauri::{AppHandle, Emitter};
use windows::core::{w, HSTRING};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::Storage::FileSystem::{
    GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DeregisterShellHookWindow, DestroyWindow, DispatchMessageW,
    GetForegroundWindow, GetMessageW, GetWindow, GetWindowLongPtrW, GetWindowPlacement,
    GetWindowTextLengthW, GetWindowTextW, IsIconic, IsWindowVisible, PostMessageW, PostQuitMessage,
    RegisterClassW, RegisterShellHookWindow, RegisterWindowMessageW, ShowWindowAsync, GWL_EXSTYLE,
    GW_OWNER, MSG, SW_SHOW, WINDOWPLACEMENT, WM_APP, WM_DESTROY, WNDCLASSW, WS_EX_NOACTIVATE,
    WS_EX_TOOLWINDOW, WS_POPUP,
};

use crate::display::{class_name, top_windows, window_pid};
use crate::mixer::process_path;

#[path = "chat_attention_model.rs"]
mod model;
use model::{ChatApp, FlashBursts};

const CLASS_NAME: windows::core::PCWSTR = w!("CrestChatAttention");
const HSHELL_FLASH: usize = 0x8006;
const STOP: u32 = WM_APP;
const SIGNAL: &str = "chat-attention://signal";

static CLASS: OnceLock<bool> = OnceLock::new();
static LISTENER: Mutex<Option<(isize, JoinHandle<()>)>> = Mutex::new(None);

thread_local! {
    static STATE: RefCell<Option<Listener>> = const { RefCell::new(None) };
}

struct Listener {
    app: AppHandle,
    shell: u32,
    taskbar_created: u32,
    bursts: FlashBursts,
}

#[derive(Clone, Serialize)]
struct Signal {
    app: &'static str,
}

#[tauri::command]
pub async fn chat_attention_configure(on: bool, app: AppHandle) -> Result<(), String> {
    crate::quick::blocking(move || {
        if on {
            start(app)
        } else {
            stop();
            Ok(())
        }
    })
    .await?
}

/// App identity is resolved again at click time. Only reuse an existing client.
#[tauri::command]
pub async fn chat_attention_open(app_id: String) -> Result<(), String> {
    let id = ChatApp::from_key(&app_id).ok_or("unknown-chat")?;
    crate::quick::blocking(move || resume(id)).await?
}

fn resume(id: ChatApp) -> Result<(), String> {
    let verified: HashSet<_> = chat_processes(id)?.into_iter()
        .filter(|&pid| verified_process(pid) == Some(id))
        .collect();
    if verified.is_empty() {
        return Err("gone".into());
    }
    let is_main = |hwnd| match id {
        ChatApp::Wechat => wechat_window(hwnd),
        ChatApp::Qq => normal_window(hwnd),
    };
    let owns = |hwnd| verified.contains(&window_pid(hwnd));
    let main_in_front = || {
        let hwnd = unsafe { GetForegroundWindow() };
        owns(hwnd) && unsafe { IsWindowVisible(hwnd).as_bool() && !IsIconic(hwnd).as_bool() } && is_main(hwnd)
    };
    if main_in_front() {
        return Ok(());
    }
    let windows: Vec<_> = top_windows()
        .into_iter()
        .filter(|&hwnd| owns(hwnd) && is_main(hwnd))
        .collect();
    let bring = |hwnd| {
        owns(hwnd) && is_main(hwnd) && crate::taskbar::tasks::bring(hwnd).is_ok()
            && wait_until(Duration::from_millis(150), main_in_front)
    };
    for &hwnd in &windows {
        if shown(hwnd) && bring(hwnd) {
            return Ok(());
        }
    }
    // A real tray callback lets the client restore itself, even while its icon is in the overflow.
    if crate::taskbar::tray::open_chat(&verified, |pid| verified_process(pid) == Some(id)).is_ok()
        && wait_until(Duration::from_millis(450), main_in_front)
    {
        return Ok(());
    }
    // If Crest isn't mirroring the tray, a positively identified and unambiguous WeChat main window can still be restored.
    // Never show an arbitrary Qt window (the login screen and other auxiliary windows can belong to the same process).
    if let (ChatApp::Wechat, [hwnd]) = (id, windows.as_slice()) {
        if owns(*hwnd)
            && is_main(*hwnd)
            && (shown(*hwnd)
                || (unsafe { ShowWindowAsync(*hwnd, SW_SHOW) }.as_bool()
                    && wait_until(Duration::from_millis(240), || owns(*hwnd) && shown(*hwnd))))
            && bring(*hwnd)
        {
            return Ok(());
        }
    }
    Err("chat-running".into())
}

fn wait_until(timeout: Duration, ready: impl Fn() -> bool) -> bool {
    let start = Instant::now();
    loop {
        if ready() {
            return true;
        }
        if start.elapsed() >= timeout {
            return false;
        }
        std::thread::sleep(Duration::from_millis(15));
    }
}

/// A client can be running without a taskbar window or a tray icon Crest knows about.
fn chat_processes(id: ChatApp) -> Result<HashSet<u32>, String> {
    let mut session = 0;
    unsafe { ProcessIdToSessionId(std::process::id(), &mut session) }
        .map_err(|_| "chat-running")?;
    let mut system = System::new();
    if system.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing(),
    ) == 0
    {
        return Err("chat-running".into());
    }
    Ok(system
        .processes()
        .values()
        .filter_map(|process| {
            let name = process.name().to_str()?;
            if ChatApp::from_exe(name) != Some(id) {
                return None;
            }
            let pid = process.pid().as_u32();
            let mut own_session = 0;
            (unsafe { ProcessIdToSessionId(pid, &mut own_session) }.is_ok()
                && own_session == session)
                .then_some(pid)
        })
        .collect())
}

fn shown(hwnd: HWND) -> bool {
    unsafe { IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() }
}

fn normal_window(hwnd: HWND) -> bool {
    unsafe {
        shown(hwnd)
            && GetWindow(hwnd, GW_OWNER).is_err()
            && (GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_TOOLWINDOW.0) == 0
            && GetWindowTextLengthW(hwnd) > 0
    }
}

fn wechat_window(hwnd: HWND) -> bool {
    unsafe {
        if GetWindow(hwnd, GW_OWNER).is_ok()
            || GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32 & (WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE).0
                != 0
        {
            return false;
        }
        let mut place = WINDOWPLACEMENT {
            length: std::mem::size_of::<WINDOWPLACEMENT>() as u32,
            ..Default::default()
        };
        let dpi = GetDpiForWindow(hwnd) as i64;
        if dpi == 0 || GetWindowPlacement(hwnd, &mut place).is_err() {
            return false;
        }
        let rect = place.rcNormalPosition;
        let logical = |length: i32| (i64::from(length) * 96 / dpi) as i32;
        let mut title = [0u16; 24];
        let len = GetWindowTextW(hwnd, &mut title).max(0) as usize;
        model::wechat_main(
            &class_name(hwnd),
            &String::from_utf16_lossy(&title[..len]),
            logical(rect.right - rect.left),
            logical(rect.bottom - rect.top),
        )
    }
}

fn verified_process(pid: u32) -> Option<ChatApp> {
    identify(&process_path(pid)?)
}

fn identify(path: &str) -> Option<ChatApp> {
    let exe = Path::new(path);
    let app = ChatApp::from_exe(exe.file_name()?.to_str()?)?;
    if !exe.is_absolute() {
        return None;
    }
    // Match both the executable name and Tencent's product metadata; a label or executable name alone is insufficient.
    // This is product identification, not an authentication decision.
    let path = HSTRING::from(path);
    let size = unsafe { GetFileVersionInfoSizeW(&path, None) };
    if size == 0 || size > 1024 * 1024 {
        return None;
    }
    let mut data = vec![0u8; size as usize];
    unsafe { GetFileVersionInfoW(&path, None, size, data.as_mut_ptr().cast()) }.ok()?;
    let translations = version_value(&data, &HSTRING::from(r"\VarFileInfo\Translation"));
    let languages = translations
        .into_iter()
        .flat_map(|(bytes, len)| {
            bytes[..bytes.len().min(len as usize)]
                .chunks_exact(4)
                .take(32)
                .map(|p| (u16::from_le_bytes([p[0], p[1]]), u16::from_le_bytes([p[2], p[3]])))
        })
        .chain([(0x0409, 0x04b0), (0x0804, 0x04b0), (0, 0x04b0)]);
    for (lang, page) in languages {
        let read = |key: &str| {
            let name = HSTRING::from(format!(r"\StringFileInfo\{lang:04x}{page:04x}\{key}"));
            let (bytes, len) = version_value(&data, &name)?;
            let chars: Vec<u16> =
                bytes.chunks_exact(2).take((len as usize).min(1024)).map(|p| u16::from_le_bytes([p[0], p[1]])).take_while(|ch| *ch != 0).collect();
            Some(String::from_utf16_lossy(&chars))
        };
        let company = read("CompanyName").unwrap_or_default();
        let company = company.trim();
        if (company.to_ascii_lowercase().starts_with("tencent") || company.starts_with("腾讯"))
            && read("ProductName").is_some_and(|name| app.matches_product(&name))
        {
            return Some(app);
        }
    }
    None
}

fn version_value<'a>(data: &'a [u8], key: &HSTRING) -> Option<(&'a [u8], u32)> {
    let (mut ptr, mut len) = (std::ptr::null_mut(), 0);
    if !unsafe { VerQueryValueW(data.as_ptr().cast(), key, &mut ptr, &mut len) }.as_bool() {
        return None;
    }
    let offset = (ptr as usize).checked_sub(data.as_ptr() as usize)?;
    Some((data.get(offset..)?, len))
}

fn start(app: AppHandle) -> Result<(), String> {
    let mut thread = LISTENER.lock().unwrap_or_else(|e| e.into_inner());
    if thread.as_ref().is_some_and(|(_, handle)| !handle.is_finished()) {
        return Ok(());
    }
    let (ready, result) = mpsc::sync_channel(1);
    let handle = std::thread::Builder::new().name("crest-chat-attention".into()).spawn(move || run(app, ready)).map_err(|e| e.to_string())?;
    let window = result.recv().map_err(|_| "could not listen for chat attention")?;
    *thread = Some((window, handle));
    Ok(())
}

pub(crate) fn stop() {
    let mut thread = LISTENER.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((window, handle)) = thread.take() {
        let sent = unsafe { PostMessageW(Some(HWND(window as _)), STOP, WPARAM(window as usize), LPARAM(0)) };
        if sent.is_ok() || handle.is_finished() {
            let _ = handle.join();
        } else {
            // Don't wait on a window that did not accept the stop message.
            *thread = Some((window, handle));
        }
    }
}

fn run(app: AppHandle, ready: mpsc::SyncSender<isize>) {
    unsafe {
        let Ok(instance) = GetModuleHandleW(None) else { return };
        if !*CLASS.get_or_init(|| {
            RegisterClassW(&WNDCLASSW { lpfnWndProc: Some(wndproc), hInstance: instance.into(), lpszClassName: CLASS_NAME, ..Default::default() })
                != 0
        }) {
            return;
        }
        let Ok(window) =
            CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, CLASS_NAME, w!(""), WS_POPUP, 0, 0, 0, 0, None, None, Some(instance.into()), None)
        else {
            return;
        };
        let shell = RegisterWindowMessageW(w!("SHELLHOOK"));
        let taskbar_created = RegisterWindowMessageW(w!("TaskbarCreated"));
        if shell == 0 || !RegisterShellHookWindow(window).as_bool() {
            let _ = DestroyWindow(window);
            return;
        }
        STATE.replace(Some(Listener { app, shell, taskbar_created, bursts: FlashBursts::default() }));
        if ready.send(window.0 as isize).is_err() {
            let _ = DestroyWindow(window);
            return;
        }
        let mut message = MSG::default();
        while GetMessageW(&mut message, None, 0, 0).0 > 0 {
            DispatchMessageW(&message);
        }
        let _ = DestroyWindow(window);
        STATE.replace(None);
    }
}

unsafe extern "system" fn wndproc(window: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    if msg == STOP && wp.0 == window.0 as usize {
        let _ = unsafe { DestroyWindow(window) };
        return LRESULT(0);
    }
    if msg == WM_DESTROY {
        unsafe {
            let _ = DeregisterShellHookWindow(window);
            PostQuitMessage(0);
        }
        return LRESULT(0);
    }
    // Don't hold the thread-local borrow across Win32 registration calls or an emitted event.
    let (restart, flash) =
        STATE.with_borrow(|state| state.as_ref().map_or((false, false), |s| (msg == s.taskbar_created, msg == s.shell && wp.0 == HSHELL_FLASH)));
    if restart {
        unsafe {
            let _ = DeregisterShellHookWindow(window);
            let _ = RegisterShellHookWindow(window);
        }
    } else if flash {
        let pid = window_pid(HWND(lp.0 as _));
        if pid != 0 && pid != window_pid(unsafe { GetForegroundWindow() }) {
            if let Some(app) = verified_process(pid) {
                let emit = STATE.with_borrow_mut(|state| {
                    let state = state.as_mut()?;
                    state.bursts.first(app, Instant::now()).then(|| state.app.clone())
                });
                if let Some(handle) = emit {
                    let _ = handle.emit_to("notch", SIGNAL, Signal { app: app.key() });
                }
            }
        }
    }
    unsafe { DefWindowProcW(window, msg, wp, lp) }
}
