//! Settings > Connections control for the installed Antigravity CLI (`agy`) on Windows.
//! Shares the same CLI lookup as `run_agy`; Crest downloads nothing and leaves sign-in to Google.
use super::{agy_command, agy_output, spawn_agy, UsageState};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

fn run_exe(exe: &Path, args: &[&str], timeout: Duration) -> bool {
    let Ok(child) = agy_command(exe).args(args).stdout(Stdio::piped()).stderr(Stdio::null()).spawn() else {
        return false;
    };
    agy_output(child, timeout).is_ok()
}

/// Checks the installed `agy` CLI (same lookup as `run_agy`) and optionally launches `agy login`.
/// Returns `(status, newly_signed_in)`: `newly_signed_in` is true only after a fresh sign-in succeeds,
/// so pressing Connect while already signed in never drops the cached reading or bypasses a 429 pause.
fn probe_cli(connect: bool) -> (&'static str, bool) {
    let Some((exe, child)) = spawn_agy(&["login", "--status"]) else {
        return ("missing", false);
    };
    if agy_output(child, Duration::from_secs(10)).is_ok() {
        return ("connected", false);
    }
    // `agy login` exists since 1.5.28; an older CLI keeps working via `-p /usage` on Refresh.
    if !run_exe(&exe, &["login", "--help"], Duration::from_secs(10)) {
        return ("legacy", false);
    }
    if !connect {
        return ("ready", false);
    }
    if run_exe(&exe, &["login"], Duration::from_secs(180))
        && run_exe(&exe, &["login", "--status"], Duration::from_secs(10))
    {
        ("connected", true)
    } else {
        ("failed", false)
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Status,
    Connect,
    Refresh,
}

fn refreshes_usage(action: &Action) -> bool {
    matches!(action, Action::Status | Action::Refresh)
}

// A working app or CLI needs no re-check while its reading is fresh. An error with old data is not current.
fn current(state: &UsageState, now: u64) -> bool {
    state.cache.lock().unwrap().get("gemini").is_some_and(|(next, p)| {
        *next > now && p.error.is_none() && !p.windows.is_empty()
    })
}

fn request_refresh(state: &UsageState) {
    if let Some((next, p)) = state.cache.lock().unwrap().get_mut("gemini") {
        // Keep the last good reading on failure and honour Retry-After across restarts.
        *next = p.retry_at.unwrap_or(0);
    }
}

/// Drops the cached Antigravity reading and 429 backoff only when a new sign-in succeeded.
fn clear_after_sign_in(state: &UsageState, newly_signed_in: bool) -> bool {
    if !newly_signed_in {
        return false;
    }
    state.cache.lock().unwrap().remove("gemini");
    state.backoff.lock().unwrap().remove("gemini");
    true
}

async fn refresh_gemini(app: &tauri::AppHandle, state: &UsageState) -> Result<&'static str, ()> {
    request_refresh(state);
    let (provider, stored) = super::usage_one("gemini", state).await;
    if stored {
        super::save_disk_cache(app, state);
    }
    if provider.error.is_none() {
        return Ok("connected");
    }
    if !matches!(provider.error.as_deref(), Some("not-found" | "not-signed-in")) {
        return Ok("failed");
    }
    let (status, _) = tauri::async_runtime::spawn_blocking(|| probe_cli(false)).await.map_err(|_| ())?;
    Ok(status)
}

#[tauri::command]
pub async fn antigravity_connection(
    action: Action,
    app: tauri::AppHandle,
    state: tauri::State<'_, UsageState>,
) -> Result<&'static str, ()> {
    static BUSY: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = if matches!(action, Action::Status) {
        BUSY.lock().await
    } else {
        BUSY.try_lock().map_err(|_| ())?
    };
    super::load_disk_cache(&app, &state);
    if matches!(action, Action::Status) && current(&state, crate::now_ms()) {
        return Ok("connected");
    }
    if refreshes_usage(&action) {
        return refresh_gemini(&app, &state).await;
    }
    let connect = matches!(action, Action::Connect);
    let (status, newly_signed_in) = tauri::async_runtime::spawn_blocking(move || probe_cli(connect)).await.map_err(|_| ())?;
    if status == "legacy" && connect {
        return refresh_gemini(&app, &state).await;
    }
    if newly_signed_in {
        let gate = state.inflight.lock().unwrap().entry("gemini".into()).or_default().clone();
        let _running = gate.lock().await;
        if clear_after_sign_in(&state, true) {
            super::save_disk_cache(&app, &state);
        }
    }
    Ok(status)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::usage::{Provider, Window};

    #[test]
    fn status_checks_the_app_usage_source_before_the_cli() {
        assert!(refreshes_usage(&Action::Status));
        assert!(refreshes_usage(&Action::Refresh));
        assert!(!refreshes_usage(&Action::Connect));
    }

    #[test]
    fn refresh_keeps_data_and_rate_limits_and_leaves_other_providers_alone() {
        let state = UsageState::default();
        let mut p = Provider::new("gemini");
        p.windows.push(Window { kind: "session".into(), used_percent: 20.0, resets_at: None, window_secs: None });
        state.cache.lock().unwrap().insert("gemini".into(), (500, p.clone()));
        state.cache.lock().unwrap().insert("codex".into(), (800, Provider::new("codex")));
        assert!(current(&state, 499));
        assert!(!current(&state, 500));
        request_refresh(&state);
        assert_eq!(state.cache.lock().unwrap()["gemini"].0, 0);
        p.error = Some("rate-limited".into());
        p.retry_at = Some(700);
        state.cache.lock().unwrap().insert("gemini".into(), (900, p));
        assert!(!current(&state, 499));
        request_refresh(&state);
        let cache = state.cache.lock().unwrap();
        assert_eq!(cache["gemini"].0, 700);
        assert_eq!(cache["gemini"].1.windows.len(), 1);
        assert_eq!(cache["codex"].0, 800);
    }

    #[test]
    fn connect_drops_cache_only_after_a_new_sign_in() {
        let state = UsageState::default();
        let mut p = Provider::new("gemini");
        p.windows.push(Window { kind: "session".into(), used_percent: 35.0, resets_at: None, window_secs: None });
        p.error = Some("rate-limited".into());
        p.retry_at = Some(900);
        state.cache.lock().unwrap().insert("gemini".into(), (900, p));
        state.backoff.lock().unwrap().entry("gemini".into()).or_default().fail(100, Some(60), 0.0);

        // Already signed in: pressing Connect must preserve both the cached reading and the 429 pause.
        assert!(!clear_after_sign_in(&state, false));
        assert!(state.cache.lock().unwrap().contains_key("gemini"));
        assert!(state.backoff.lock().unwrap().get_mut("gemini").and_then(|b| b.retry_at(120)).is_some());

        // Fresh sign-in succeeded: clear the previous account's reading and backoff.
        assert!(clear_after_sign_in(&state, true));
        assert!(!state.cache.lock().unwrap().contains_key("gemini"));
        assert!(!state.backoff.lock().unwrap().contains_key("gemini"));
    }
}
