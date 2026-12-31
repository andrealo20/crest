//! Desktop collections store references. Opening a directory must never block the UI.
use std::collections::BTreeSet;
use std::fs;
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use serde::Serialize;
use tauri::{AppHandle, Manager};
use tokio::sync::Semaphore;
use windows::core::{GUID, HSTRING};
use windows::Win32::Foundation::POINT;
use windows::Win32::UI::Shell::{
    FOLDERID_Desktop, IShellItem, KF_FLAG_DEFAULT,
    SHCreateItemFromParsingName, SHGetKnownFolderPath, SIGDN_NORMALDISPLAY,
};
use windows::Win32::UI::WindowsAndMessaging::{GetAncestor, GetCursorPos, WindowFromPoint, GA_ROOT};

use crate::{controls, launcher, taskbar::disks};

fn known_folder(id: &GUID) -> Option<PathBuf> {
    let raw = unsafe { SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None) }.ok()?;
    unsafe { controls::take(raw) }.map(PathBuf::from)
}

#[tauri::command]
pub async fn desktop_folder_pick(window: tauri::WebviewWindow, folders: Option<bool>) -> Vec<String> {
    crate::picker::pick_desktop_files(&window, known_folder(&FOLDERID_Desktop), folders.unwrap_or(false)).await
}


#[derive(Serialize)]
pub struct Entry {
    path: String,
    name: String,
    icon: Option<String>,
    modified: u64,
    created: u64,
    missing: bool,
    directory: bool,
}

#[tauri::command]
pub async fn desktop_folder_icons(paths: Vec<String>, icons: bool, pixels: Option<i32>) -> Result<Vec<Entry>, String> {
    let pixels = pixels.unwrap_or(64).clamp(32, 192);
    tauri::async_runtime::spawn_blocking(move || launcher::on_sta(move || {
        paths.into_iter().filter(|p| Path::new(p).is_absolute()).map(|path| {
            let meta = fs::metadata(&path).ok();
            let item: Option<IShellItem> = unsafe { SHCreateItemFromParsingName(&HSTRING::from(&path), None) }.ok();
            let name = item.as_ref().and_then(|x| unsafe { launcher::display_name(x, SIGDN_NORMALDISPLAY) })
                .unwrap_or_else(|| Path::new(&path).file_name().unwrap_or_default().to_string_lossy().into_owned());
            let icon = if icons { item.as_ref().and_then(|item| launcher::item_png_at_size(item, pixels)) } else { None };
            Entry { path, name, icon,
                directory: meta.as_ref().is_some_and(|m| m.is_dir()),
                modified: meta.as_ref().map_or(0, |m| m.last_write_time() / 10000),
                created: meta.as_ref().map_or(0, |m| m.creation_time() / 10000), missing: meta.is_none() }
        }).collect()
    })).await.ok().flatten().ok_or_else(|| "desktop-icons".into())
}

// A timed-out lookup may still be inside Windows. Its worker keeps a permit,
// but the caller can forget that path immediately: a lookup alone cannot open it.
static DESKTOP_IO: Semaphore = Semaphore::const_new(4);
static OPENING: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

struct Opening(String);

impl Opening {
    fn reserve(path: &str) -> Result<Self, String> {
        let key = path.to_ascii_lowercase();
        if !OPENING.lock().unwrap_or_else(|e| e.into_inner()).insert(key.clone()) {
            return Err("launch-pending".into());
        }
        Ok(Self(key))
    }
}

impl Drop for Opening {
    fn drop(&mut self) {
        OPENING.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.0);
    }
}

async fn blocking_until<T: Send + 'static>(
    deadline: Instant,
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let task = tauri::async_runtime::spawn_blocking(move || {
        if Instant::now() >= deadline {
            return Err("timeout".into());
        }
        work()
    });
    tokio::time::timeout_at(deadline.into(), task).await.map_err(|_| "timeout")?.map_err(|_| "failed")?
}

async fn open_item(
    path: String,
    timeout: Duration,
    inspect: impl FnOnce(&Path) -> std::io::Result<bool> + Send + 'static,
    open_folder: impl FnOnce(&Path) -> Result<(), String> + Send + 'static,
) -> Result<(), String> {
    if !Path::new(&path).is_absolute() || path.contains(['"', '\0']) {
        return Err("invalid-path".into());
    }
    let started = Instant::now();
    let deadline = started + timeout;
    let opening = Opening::reserve(&path)?;
    let permit = DESKTOP_IO.try_acquire().map_err(|_| "launch-busy")?;
    let checked = blocking_until(deadline, move || {
        let directory = inspect(Path::new(&path)).map_err(|error| match error.kind() {
            std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory => "missing",
            _ => "lookup-failed",
        })?;
        Ok((path, directory, permit))
    }).await;
    match checked {
        Err(error) if error == "timeout" => Err("lookup-timeout".into()),
        Err(error) => Err(error),
        Ok((path, true, permit)) => {
            // Once submission begins only the worker can release the path.
            // A slow CreateProcess must not result in a second Explorer launch.
            let sent = blocking_until(deadline, move || {
                let _request = opening;
                let _permit = permit;
                open_folder(Path::new(&path))
            }).await;
            sent
        }
        Ok((path, false, permit)) => {
            blocking_until(deadline, move || {
                let _request = opening;
                let _permit = permit;
                crate::terminal::refresh_process_environment();
                crate::open_url(&path)
            }).await
        }
    }
}

#[tauri::command]
pub async fn desktop_folder_open(path: String) -> Result<(), String> {
    open_item(
        path,
        Duration::from_secs(5),
        |path| disks::path_metadata(path).map(|meta| meta.is_dir()),
        disks::open_checked_folder,
    ).await
}

/// A pointer capture crosses WebView boundaries. Identify the real window at
/// release, so dropping on an unrelated application simply cancels the move.
#[tauri::command]
pub fn desktop_folder_target(app: AppHandle) -> Option<String> {
    let mut point = POINT::default();
    unsafe { GetCursorPos(&mut point) }.ok()?;
    let root = unsafe { GetAncestor(WindowFromPoint(point), GA_ROOT) };
    if root.is_invalid() { return None; }
    if crate::display::is_desktop(root) { return Some("desktop".into()); }
    app.webview_windows().into_iter().find_map(|(label, window)| {
        let id = label.strip_prefix("desktop-widget-")?;
        (crate::desktop_widgets::widget_kind(id) == Some("folder") && window.hwnd().ok()? == root).then(|| id.to_string())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[tokio::test]
    async fn a_late_lookup_cannot_open_a_folder_after_a_retry() {
        let path = r"C:\桌面\报告, 初稿";
        let (resume, wait) = mpsc::channel();
        let (late, opened) = mpsc::channel();
        let result = open_item(path.into(), Duration::from_millis(300), move |_| {
            wait.recv_timeout(Duration::from_secs(5)).unwrap();
            Ok(true)
        }, move |_| {
            late.send(()).unwrap();
            Ok(())
        }).await;
        assert_eq!(result.unwrap_err(), "lookup-timeout");
        open_item(path.into(), Duration::from_secs(5), |_| Ok(true), move |arg| {
            assert_eq!(arg, Path::new(path));
            Ok(())
        }).await.unwrap();
        resume.send(()).unwrap();
        assert_eq!(opened.recv_timeout(Duration::from_secs(1)), Err(mpsc::RecvTimeoutError::Disconnected));
    }

    #[tokio::test]
    async fn a_slow_explorer_submission_stays_deduplicated() {
        let path = r"C:\Desktop\Shared";
        let (resume, wait) = mpsc::channel();
        let (started, submitting) = tokio::sync::oneshot::channel();
        let open = open_item(path.into(), Duration::from_millis(300), |_| Ok(true), move |_| {
            started.send(()).unwrap();
            wait.recv_timeout(Duration::from_secs(5)).unwrap();
            Ok(())
        });
        let second = async {
            submitting.await.unwrap();
            let duplicate = open_item(path.to_ascii_lowercase(), Duration::from_secs(5),
                |_| panic!("duplicate lookup"), |_| panic!("duplicate launch")).await;
            assert_eq!(duplicate.unwrap_err(), "launch-pending");
        };
        let (result, _) = tokio::join!(open, second);
        assert_eq!(result.unwrap_err(), "timeout");
        assert_eq!(Opening::reserve(path).err().as_deref(), Some("launch-pending"));
        resume.send(()).unwrap();
    }

    #[tokio::test]
    async fn a_missing_item_never_falls_back_to_explorer_or_the_shell() {
        let result = open_item(r"C:\Desktop\Gone".into(), Duration::from_secs(5),
            |_| Err(std::io::ErrorKind::NotFound.into()), |_| panic!("unexpected open")).await;
        assert_eq!(result.unwrap_err(), "missing");
    }
}
