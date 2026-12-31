//! SSH profiles are configured explicitly. Reachability is a TCP handshake, never an authentication attempt.
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::net::IpAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const MAX_PROFILES: usize = 24;
const PARALLEL_PROBES: usize = 4;
const PROBE_TIMEOUT: Duration = Duration::from_millis(1600);
#[cfg(windows)]
const MAX_CONFIG_BYTES: u64 = 256 * 1024;
static PROBING: AtomicBool = AtomicBool::new(false);

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshProfile {
    label: String,
    host: String,
    port: u16,
    user: String,
    identity_file: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshTarget {
    id: String,
    host: String,
    port: u16,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshReachability {
    id: String,
    reachable: bool,
    latency_ms: Option<u32>,
}

fn host_value(host: &str) -> Option<&str> {
    if let Some(raw) = host.strip_prefix('[').and_then(|v| v.strip_suffix(']')) {
        return raw.parse::<std::net::Ipv6Addr>().ok().map(|_| raw);
    }
    if host.len() > 253 || host.is_empty() {
        return None;
    }
    if host.parse::<IpAddr>().is_ok() {
        return Some(host);
    }
    let name = host.strip_suffix('.').unwrap_or(host);
    let valid_dns = name.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    });
    valid_dns.then_some(host)
}

fn valid_user(user: &str) -> bool {
    user.len() <= 64
        && !user.starts_with('-')
        && user
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

fn local_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() > 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'/' | b'\\')
        && !matches!(bytes[3], b'/' | b'\\')
        && !path[3..].contains([':', '<', '>', '"', '|', '?', '*'])
        && !path.chars().any(char::is_control)
}

fn valid_identity(path: &str) -> bool {
    if path.len() > 1024 || path.contains('%') {
        return false;
    }
    if let Some(relative) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        // OpenSSH expands '~'. The user's explicit path remains relative to its home.
        return !relative.is_empty()
            && !relative.starts_with(['/', '\\'])
            && !relative.contains([':', '<', '>', '"', '|', '?', '*'])
            && !relative.chars().any(char::is_control);
    }
    local_path(path)
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

struct ProbeGuard;

impl Drop for ProbeGuard {
    fn drop(&mut self) {
        PROBING.store(false, Ordering::Release);
    }
}

#[tauri::command]
pub async fn desktop_widget_ssh_probe(
    targets: Vec<SshTarget>,
) -> Result<Vec<SshReachability>, &'static str> {
    if targets.len() > MAX_PROFILES {
        return Err("ssh-invalid-profile");
    }
    if PROBING.swap(true, Ordering::Acquire) {
        return Err("ssh-busy");
    }
    let _guard = ProbeGuard;
    let mut pending = tokio::task::JoinSet::new();
    let mut result = Vec::with_capacity(targets.len());
    let mut ids = HashSet::new();
    for target in targets {
        if target.port == 0 || !valid_id(&target.id) || !ids.insert(target.id.clone()) {
            continue;
        }
        let Some(host) = host_value(&target.host).map(str::to_owned) else {
            continue;
        };
        if pending.len() >= PARALLEL_PROBES {
            if let Some(Ok(status)) = pending.join_next().await {
                result.push(status);
            }
        }
        pending.spawn(async move {
            let start = Instant::now();
            let result = tokio::time::timeout(
                PROBE_TIMEOUT,
                tokio::net::TcpStream::connect((host.as_str(), target.port)),
            )
            .await;
            let reachable = matches!(result, Ok(Ok(_)));
            SshReachability {
                id: target.id,
                reachable,
                latency_ms: reachable.then(|| (start.elapsed().as_millis() as u32).max(1)),
            }
        });
    }
    while let Some(status) = pending.join_next().await {
        if let Ok(status) = status {
            result.push(status);
        }
    }
    Ok(result)
}

fn ssh_args(profile: &SshProfile) -> Option<Vec<String>> {
    let host = host_value(&profile.host)?;
    if profile.port == 0 || !valid_user(&profile.user) {
        return None;
    }
    // Explicit profile properties are the whole configuration. This avoids evaluating
    // local SSH directives (such as ProxyCommand) while preserving OpenSSH's host-key checks.
    let mut args = vec![
        "-F".into(),
        "none".into(),
        "-p".into(),
        profile.port.to_string(),
    ];
    if !profile.user.is_empty() {
        args.extend(["-l".into(), profile.user.clone()]);
    }
    if let Some(path) = &profile.identity_file {
        if !valid_identity(path) {
            return None;
        }
        let path = if path.starts_with("~\\") {
            path.replace('\\', "/")
        } else {
            path.clone()
        };
        args.extend(["-i".into(), path]);
    }
    args.extend(["--".into(), host.into()]);
    Some(args)
}

#[tauri::command]
pub async fn desktop_widget_ssh_connect(profile: SshProfile) -> Result<(), &'static str> {
    let args = ssh_args(&profile).ok_or("ssh-invalid-profile")?;
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || open_ssh(args))
            .await
            .map_err(|_| "ssh-open-failed")?
    }
    #[cfg(not(windows))]
    {
        let _ = args;
        Err("ssh-unavailable")
    }
}

#[cfg(windows)]
fn open_ssh(args: Vec<String>) -> Result<(), &'static str> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::process::CommandExt;
    use std::path::PathBuf;
    use windows::Win32::System::SystemInformation::GetSystemDirectoryW;
    use windows::Win32::System::Threading::CREATE_NEW_CONSOLE;

    let mut path = [0u16; 260];
    let len = unsafe { GetSystemDirectoryW(Some(&mut path)) } as usize;
    if len == 0 || len >= path.len() {
        return Err("ssh-unavailable");
    }
    let client = PathBuf::from(OsString::from_wide(&path[..len]))
        .join("OpenSSH")
        .join("ssh.exe");
    if !client.is_file() {
        return Err("ssh-unavailable");
    }
    std::process::Command::new(client)
        .args(args)
        .creation_flags(CREATE_NEW_CONSOLE.0)
        .spawn()
        .map_err(|_| "ssh-open-failed")?;
    Ok(())
}

#[tauri::command]
pub async fn desktop_widget_ssh_import(
    window: tauri::WebviewWindow,
) -> Result<Option<Vec<SshProfile>>, &'static str> {
    #[cfg(windows)]
    {
        use crate::picker::{self, Pick};
        let pick = Pick::File {
            name: "OpenSSH config",
            exts: &["*"],
            dir: None,
        };
        let Some(path) = picker::pick(pick, &window).await else {
            return Ok(None);
        };
        tauri::async_runtime::spawn_blocking(move || read_config(&path).map(Some))
            .await
            .map_err(|_| "ssh-import-failed")?
    }
    #[cfg(not(windows))]
    {
        let _ = window;
        Err("ssh-unavailable")
    }
}

#[cfg(windows)]
fn read_config(path: &str) -> Result<Vec<SshProfile>, &'static str> {
    use std::fs::{self, File};
    use std::io::{BufRead, BufReader, Read};
    if !local_path(path)
        || !fs::metadata(path).is_ok_and(|meta| meta.is_file() && meta.len() <= MAX_CONFIG_BYTES)
    {
        return Err("ssh-import-failed");
    }
    let mut reader = BufReader::new(
        File::open(path)
            .map_err(|_| "ssh-import-failed")?
            .take(MAX_CONFIG_BYTES + 1),
    );
    let header = reader.fill_buf().map_err(|_| "ssh-import-failed")?;
    let prefix = header
        .strip_prefix(b"\xef\xbb\xbf")
        .unwrap_or(header)
        .trim_ascii_start();
    if prefix.starts_with(b"-----BEGIN ") || prefix.starts_with(b"PuTTY-User-Key-File-") {
        return Err("ssh-import-failed");
    }
    let mut contents = String::new();
    reader
        .read_to_string(&mut contents)
        .map_err(|_| "ssh-import-failed")?;
    if contents.len() as u64 > MAX_CONFIG_BYTES {
        return Err("ssh-import-failed");
    }
    Ok(parse_config(contents.trim_start_matches('\u{feff}')))
}

/// An intentionally limited projection of explicit, direct Host blocks. No Include, Match, glob expansion or executable directives.
#[derive(Default)]
struct HostBlock {
    names: Vec<String>,
    host: Option<String>,
    port: Option<String>,
    user: Option<String>,
    identity: Option<String>,
    proxy: bool,
}

impl HostBlock {
    fn add_to(self, profiles: &mut Vec<SshProfile>, seen: &mut HashSet<(String, u16, String)>) {
        if self.proxy {
            return;
        }
        let user = self.user.unwrap_or_default();
        let port = self
            .port
            .as_deref()
            .unwrap_or("22")
            .parse::<u16>()
            .unwrap_or(0);
        if port == 0 || !valid_user(&user) {
            return;
        }
        let identity_file = self.identity.filter(|p| valid_identity(p));
        for label in self.names {
            if profiles.len() == MAX_PROFILES {
                break;
            }
            let Some(host) = host_value(self.host.as_deref().unwrap_or(&label)) else {
                continue;
            };
            if seen.insert((host.to_ascii_lowercase(), port, user.clone())) {
                profiles.push(SshProfile {
                    host: host.to_owned(),
                    label,
                    port,
                    user: user.clone(),
                    identity_file: identity_file.clone(),
                });
            }
        }
    }
}

fn parse_config(contents: &str) -> Vec<SshProfile> {
    let mut profiles = Vec::new();
    let mut seen = HashSet::new();
    let mut block = HostBlock::default();
    for line in contents.lines().map(str::trim) {
        let Some(split) = line.find(|c: char| c.is_whitespace() || c == '=') else {
            continue;
        };
        let words =
            config_words(line[split..].trim_start_matches(|c: char| c.is_whitespace() || c == '='));
        let key = line[..split].to_ascii_lowercase();
        if matches!(key.as_str(), "host" | "match") {
            std::mem::take(&mut block).add_to(&mut profiles, &mut seen);
            if key == "host" {
                block.names = words
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|name| host_value(name).is_some())
                    .collect();
            }
        } else if !block.names.is_empty() {
            let value = words.and_then(|words| (words.len() == 1).then(|| words[0].clone()));
            match key.as_str() {
                "hostname" => {
                    block.host.get_or_insert(value.unwrap_or_default());
                }
                "port" => {
                    block.port.get_or_insert(value.unwrap_or_default());
                }
                "user" => {
                    block.user.get_or_insert(value.unwrap_or_default());
                }
                "identityfile" => {
                    block.identity.get_or_insert(value.unwrap_or_default());
                }
                "proxycommand" | "proxyjump"
                    if !value
                        .as_deref()
                        .is_some_and(|v| v.eq_ignore_ascii_case("none")) =>
                {
                    block.proxy = true
                }
                _ => {}
            }
        }
    }
    block.add_to(&mut profiles, &mut seen);
    profiles
}

fn config_words(text: &str) -> Option<Vec<String>> {
    let mut result = Vec::new();
    let mut word = String::new();
    let mut quoted = false;
    for ch in text.chars() {
        match ch {
            '"' => quoted = !quoted,
            '#' if !quoted => break,
            ch if ch.is_whitespace() && !quoted => {
                if !word.is_empty() {
                    result.push(std::mem::take(&mut word));
                }
            }
            ch => word.push(ch),
        }
    }
    if quoted {
        return None;
    }
    if !word.is_empty() {
        result.push(word);
    }
    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_direct_profile_import_keeps_the_key_reference_and_skips_executable_rules() {
        let profiles = parse_config(
            r#"
Include ~/.ssh/other
Host work *.example.org
    HostName 203.0.113.4
    Port=2202
    User alice
    IdentityFile "C:\keys with spaces\example"
Host jump-target
    ProxyJump work
Host bad
    HostName -oProxyCommand
Host duplicate
    HostName 203.0.113.4
    Port 2202
    User alice
Match exec "anything"
    HostName ignored.example
"#,
        );
        assert_eq!(profiles.len(), 1);
        assert_eq!(profiles[0].label, "work");
        assert_eq!(profiles[0].host, "203.0.113.4");
        assert_eq!(profiles[0].port, 2202);
        assert_eq!(
            profiles[0].identity_file.as_deref(),
            Some(r"C:\keys with spaces\example")
        );
    }

    #[test]
    fn arguments_treat_identity_and_address_as_values_and_disable_implicit_config() {
        let mut profile = SshProfile {
            label: "work".into(),
            host: "[2001:db8::2]".into(),
            port: 22,
            user: "alice".into(),
            identity_file: Some(r"C:\keys with spaces\work".into()),
        };
        assert_eq!(
            ssh_args(&profile).unwrap(),
            [
                "-F",
                "none",
                "-p",
                "22",
                "-l",
                "alice",
                "-i",
                r"C:\keys with spaces\work",
                "--",
                "2001:db8::2"
            ]
        );
        profile.host = "-oProxyCommand=x".into();
        assert!(ssh_args(&profile).is_none());
        profile.host = "example.test".into();
        profile.identity_file = Some(r"\\remote\share\key".into());
        assert!(ssh_args(&profile).is_none());
        profile.identity_file = Some(r"~/.ssh/%h".into());
        assert!(ssh_args(&profile).is_none());
    }
}
