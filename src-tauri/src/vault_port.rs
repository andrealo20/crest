//! Vault import and export formats (Windows): encrypted Crest backups (PBKDF2-HMAC-SHA256 + AES-256-GCM),
//! standard password CSVs (Chrome/Edge, Bitwarden, 1Password, Firefox), otpauth:// URI lists, and Bitwarden/Aegis JSON.
//! Pure parsing, serialization, crypto, and deduplicating merge; file I/O and vault locking stay in `vault.rs`.

use std::collections::HashSet;

use aes_gcm::aead::{Aead, AeadCore, KeyInit, OsRng};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

use crate::vault::{normalize_secret, parse_input, parse_otpauth, Item, Kind, Otp};

pub(crate) const MAX_IMPORT_BYTES: u64 = 10 * 1024 * 1024;
pub(crate) const MIN_PASSPHRASE_LEN: usize = 6;
const PBKDF2_ITERATIONS: u32 = 600_000;
const MIN_ITERATIONS: u32 = 10_000;
const MAX_ITERATIONS: u32 = 2_000_000;
const ENCRYPTED_VERSION: u32 = 1;
const KDF_NAME: &str = "pbkdf2-sha256";

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub(crate) struct PortItem {
    pub kind: Kind,
    pub name: String,
    #[serde(default)]
    pub username: String,
    pub secret: String,
    #[serde(default)]
    pub otp: Otp,
}

impl From<&Item> for PortItem {
    fn from(item: &Item) -> Self {
        Self {
            kind: item.kind,
            name: item.name.clone(),
            username: item.username.clone(),
            secret: item.secret.clone(),
            otp: item.otp.clone(),
        }
    }
}

#[derive(Serialize, Deserialize)]
struct BackupPayload {
    version: u32,
    items: Vec<PortItem>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EncryptedEnvelope {
    crest_vault: u32,
    kdf: String,
    iterations: u32,
    salt: String,
    nonce: String,
    ciphertext: String,
}

#[derive(Debug, PartialEq)]
pub(crate) enum ParseOutcome {
    NeedsPassphrase,
    Entries(Vec<PortItem>),
}

#[derive(Debug, Default, PartialEq)]
pub(crate) struct MergeSummary {
    pub added_passwords: usize,
    pub added_totp: usize,
    pub skipped: usize,
}

// ---------- PBKDF2-HMAC-SHA256 + AES-256-GCM ----------

/// RFC 2898 PBKDF2-HMAC-SHA256 deriving a single 32-byte (256-bit) key block.
pub(crate) fn pbkdf2_sha256(password: &[u8], salt: &[u8], iterations: u32) -> [u8; 32] {
    let mut first = Vec::with_capacity(salt.len() + 4);
    first.extend_from_slice(salt);
    first.extend_from_slice(&1u32.to_be_bytes());
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(password).expect("HMAC takes any key length");
    mac.update(&first);
    let mut u: [u8; 32] = mac.finalize().into_bytes().into();
    let mut out = u;
    for _ in 1..iterations {
        let mut step = <Hmac<Sha256> as Mac>::new_from_slice(password).expect("HMAC takes any key length");
        step.update(&u);
        u = step.finalize().into_bytes().into();
        for (o, b) in out.iter_mut().zip(u.iter()) {
            *o ^= *b;
        }
    }
    out
}

pub(crate) fn encrypt_backup(items: &[Item], passphrase: &str) -> Result<String, String> {
    encrypt_backup_with_iterations(items, passphrase, PBKDF2_ITERATIONS)
}

fn encrypt_backup_with_iterations(items: &[Item], passphrase: &str, iterations: u32) -> Result<String, String> {
    if passphrase.chars().count() < MIN_PASSPHRASE_LEN {
        return Err("passphrase-short".into());
    }
    let payload = BackupPayload { version: ENCRYPTED_VERSION, items: items.iter().map(PortItem::from).collect() };
    let plain = serde_json::to_vec(&payload).map_err(|_| "write".to_string())?;
    let salt_key = Aes256Gcm::generate_key(&mut OsRng);
    let salt = &salt_key[..16];
    let key = pbkdf2_sha256(passphrase.as_bytes(), salt, iterations);
    let cipher = Aes256Gcm::new((&key).into());
    let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
    let ciphertext = cipher.encrypt(&nonce, plain.as_slice()).map_err(|_| "write".to_string())?;
    let b64 = base64::engine::general_purpose::STANDARD;
    let envelope = EncryptedEnvelope {
        crest_vault: ENCRYPTED_VERSION,
        kdf: KDF_NAME.into(),
        iterations,
        salt: b64.encode(salt),
        nonce: b64.encode(nonce.as_slice()),
        ciphertext: b64.encode(ciphertext),
    };
    serde_json::to_string_pretty(&envelope).map_err(|_| "write".to_string())
}

pub(crate) fn is_encrypted_backup(text: &str) -> bool {
    let trimmed = text.trim_start_matches('\u{feff}').trim();
    if !trimmed.starts_with('{') {
        return false;
    }
    let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else { return false };
    val.get("crestVault").and_then(|v| v.as_u64()).is_some() && val.get("ciphertext").and_then(|v| v.as_str()).is_some()
}

pub(crate) fn decrypt_backup(text: &str, passphrase: &str) -> Result<Vec<PortItem>, String> {
    let trimmed = text.trim_start_matches('\u{feff}').trim();
    let env: EncryptedEnvelope = serde_json::from_str(trimmed).map_err(|_| "import-format".to_string())?;
    if env.crest_vault != ENCRYPTED_VERSION || env.kdf != KDF_NAME || !(MIN_ITERATIONS..=MAX_ITERATIONS).contains(&env.iterations) {
        return Err("import-format".into());
    }
    let b64 = base64::engine::general_purpose::STANDARD;
    let salt = b64.decode(&env.salt).map_err(|_| "import-format".to_string())?;
    let nonce_bytes = b64.decode(&env.nonce).map_err(|_| "import-format".to_string())?;
    let ciphertext = b64.decode(&env.ciphertext).map_err(|_| "import-format".to_string())?;
    if salt.len() < 8 || nonce_bytes.len() != 12 {
        return Err("import-format".into());
    }
    let key = pbkdf2_sha256(passphrase.as_bytes(), &salt, env.iterations);
    let plain = Aes256Gcm::new((&key).into())
        .decrypt(Nonce::from_slice(&nonce_bytes), ciphertext.as_slice())
        .map_err(|_| "wrong-passphrase".to_string())?;
    let payload: BackupPayload = serde_json::from_slice(&plain).map_err(|_| "import-format".to_string())?;
    Ok(sanitize_items(payload.items))
}

// ---------- Standard Plaintext Export ----------

fn csv_escape(field: &str) -> String {
    if field.contains([',', '"', '\r', '\n']) {
        format!("\"{}\"", field.replace('"', "\"\""))
    } else {
        field.to_string()
    }
}

/// RFC 4180 CSV of all password entries (`name,username,password`).
pub(crate) fn export_passwords_csv(items: &[Item]) -> String {
    let mut out = String::from("name,username,password\r\n");
    for item in items.iter().filter(|i| i.kind == Kind::Password) {
        out.push_str(&csv_escape(&item.name));
        out.push(',');
        out.push_str(&csv_escape(&item.username));
        out.push(',');
        out.push_str(&csv_escape(&item.secret));
        out.push_str("\r\n");
    }
    out
}

fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(*b as char),
            _ => {
                use std::fmt::Write;
                let _ = write!(&mut out, "%{b:02X}");
            }
        }
    }
    out
}

/// Standard `otpauth://totp/...` URI list, one per line.
pub(crate) fn export_totp_uris(items: &[Item]) -> String {
    let mut lines = Vec::new();
    for item in items.iter().filter(|i| i.kind == Kind::Totp) {
        let issuer = percent_encode(&item.name);
        let label = if item.username.is_empty() {
            issuer.clone()
        } else {
            format!("{issuer}:{}", percent_encode(&item.username))
        };
        let digits = item.otp.digits.clamp(6, 8);
        let period = item.otp.period.max(1);
        let alg = match item.otp.algorithm.as_str() {
            "SHA256" => "SHA256",
            "SHA512" => "SHA512",
            _ => "SHA1",
        };
        lines.push(format!(
            "otpauth://totp/{label}?secret={}&issuer={issuer}&algorithm={alg}&digits={digits}&period={period}",
            item.secret
        ));
    }
    let mut out = lines.join("\r\n");
    if !out.is_empty() {
        out.push_str("\r\n");
    }
    out
}

// ---------- Smart Auto-Detecting Import ----------

pub(crate) fn parse_import(text: &str, passphrase: Option<&str>) -> Result<ParseOutcome, String> {
    let trimmed = text.trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return Err("import-empty".into());
    }
    if trimmed.starts_with('{') {
        if is_encrypted_backup(trimmed) {
            return match passphrase.filter(|p| !p.is_empty()) {
                Some(pass) => Ok(ParseOutcome::Entries(decrypt_backup(trimmed, pass)?)),
                None => Ok(ParseOutcome::NeedsPassphrase),
            };
        }
        let entries = parse_json_import(trimmed)?;
        if entries.is_empty() {
            return Err("import-empty".into());
        }
        return Ok(ParseOutcome::Entries(entries));
    }
    if trimmed.lines().any(|l| l.trim().to_ascii_lowercase().starts_with("otpauth://")) {
        let entries = parse_otpauth_lines(trimmed);
        if entries.is_empty() {
            return Err("import-empty".into());
        }
        return Ok(ParseOutcome::Entries(entries));
    }
    let entries = parse_csv_import(trimmed)?;
    if entries.is_empty() {
        return Err("import-empty".into());
    }
    Ok(ParseOutcome::Entries(entries))
}

fn parse_otpauth_lines(text: &str) -> Vec<PortItem> {
    let mut out = Vec::new();
    for line in text.lines() {
        let l = line.trim();
        if !l.to_ascii_lowercase().starts_with("otpauth://") {
            continue;
        }
        if let Some((secret, otp, issuer, account)) = parse_otpauth(l) {
            let name = if !issuer.is_empty() {
                issuer
            } else if !account.is_empty() {
                account.clone()
            } else {
                "2FA".into()
            };
            out.push(PortItem { kind: Kind::Totp, name, username: account, secret, otp });
        }
    }
    sanitize_items(out)
}

fn parse_json_import(text: &str) -> Result<Vec<PortItem>, String> {
    let root: serde_json::Value = serde_json::from_str(text).map_err(|_| "import-format".to_string())?;
    let mut out = Vec::new();

    // 1) Aegis unencrypted export: { "db": { "entries": [ { "type": "totp", "name": ..., "issuer": ..., "info": { "secret", "algo", "digits", "period" } } ] } }
    if let Some(entries) = root.get("db").and_then(|d| d.get("entries")).and_then(|e| e.as_array()) {
        for e in entries {
            if !e.get("type").and_then(|v| v.as_str()).is_some_and(|t| t.eq_ignore_ascii_case("totp")) {
                continue;
            }
            let Some(info) = e.get("info") else { continue };
            let Some(raw_secret) = info.get("secret").and_then(|v| v.as_str()) else { continue };
            let Some(secret) = normalize_secret(raw_secret) else { continue };
            let issuer = e.get("issuer").and_then(|v| v.as_str()).unwrap_or("").trim();
            let account = e.get("name").and_then(|v| v.as_str()).unwrap_or("").trim();
            let name = if !issuer.is_empty() { issuer } else if !account.is_empty() { account } else { "2FA" };
            let otp = Otp {
                algorithm: normalize_algo(info.get("algo").and_then(|v| v.as_str()).unwrap_or("SHA1")),
                digits: info.get("digits").and_then(|v| v.as_u64()).unwrap_or(6).clamp(6, 8) as u32,
                period: info.get("period").and_then(|v| v.as_u64()).unwrap_or(30).clamp(1, 300),
            };
            out.push(PortItem { kind: Kind::Totp, name: name.into(), username: account.into(), secret, otp });
        }
        return Ok(sanitize_items(out));
    }

    // 2) Bitwarden unencrypted JSON or plain Crest JSON: { "items": [...] }
    if let Some(items) = root.get("items").and_then(|v| v.as_array()) {
        for item in items {
            // Plain Crest format
            if let Ok(parsed) = serde_json::from_value::<PortItem>(item.clone()) {
                out.push(parsed);
                continue;
            }
            // Bitwarden login item (type == 1)
            if item.get("type").and_then(|v| v.as_u64()) == Some(1) {
                let Some(login) = item.get("login") else { continue };
                let raw_name = item.get("name").and_then(|v| v.as_str()).unwrap_or("").trim();
                let uri = login.get("uris").and_then(|u| u.as_array()).and_then(|a| a.first()).and_then(|u| u.get("uri")).and_then(|v| v.as_str()).unwrap_or("");
                let name = if !raw_name.is_empty() { raw_name.to_string() } else { host_of(uri) };
                let username = login.get("username").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                if let Some(pw) = login.get("password").and_then(|v| v.as_str()).filter(|p| !p.is_empty()) {
                    if !name.is_empty() {
                        out.push(PortItem { kind: Kind::Password, name: name.clone(), username: username.clone(), secret: pw.to_string(), otp: Otp::default() });
                    }
                }
                if let Some(totp_raw) = login.get("totp").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                    if let Ok((secret, otp, acc)) = parse_input(totp_raw) {
                        let totp_name = if !name.is_empty() { name } else if !acc.is_empty() { acc.clone() } else { "2FA".into() };
                        let totp_user = if !username.is_empty() { username } else { acc };
                        out.push(PortItem { kind: Kind::Totp, name: totp_name, username: totp_user, secret, otp });
                    }
                }
            }
        }
        return Ok(sanitize_items(out));
    }

    Err("import-format".into())
}

/// RFC 4180 CSV parser supporting quoted fields, escaped quotes, and embedded line breaks.
fn parse_csv_rows(text: &str) -> Vec<Vec<String>> {
    let mut rows = Vec::new();
    let mut row = Vec::new();
    let mut field = String::new();
    let mut in_quotes = false;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if in_quotes {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    field.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                field.push(c);
            }
        } else {
            match c {
                '"' if field.is_empty() => in_quotes = true,
                ',' => {
                    row.push(std::mem::take(&mut field));
                }
                '\r' => {
                    if chars.peek() == Some(&'\n') {
                        chars.next();
                    }
                    row.push(std::mem::take(&mut field));
                    if row.iter().any(|s| !s.trim().is_empty()) {
                        rows.push(std::mem::take(&mut row));
                    } else {
                        row.clear();
                    }
                }
                '\n' => {
                    row.push(std::mem::take(&mut field));
                    if row.iter().any(|s| !s.trim().is_empty()) {
                        rows.push(std::mem::take(&mut row));
                    } else {
                        row.clear();
                    }
                }
                _ => field.push(c),
            }
        }
    }
    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        if row.iter().any(|s| !s.trim().is_empty()) {
            rows.push(row);
        }
    }
    rows
}

fn parse_csv_import(text: &str) -> Result<Vec<PortItem>, String> {
    let rows = parse_csv_rows(text);
    if rows.len() < 2 {
        return Err("import-format".into());
    }
    let headers: Vec<String> = rows[0].iter().map(|h| h.trim().to_ascii_lowercase()).collect();
    let find = |names: &[&str]| headers.iter().position(|h| names.contains(&h.as_str()));
    let col_name = find(&["name", "title", "service", "site", "login_name"]);
    let col_url = find(&["url", "origin_url", "login_uri", "website", "hostname"]);
    let col_user = find(&["username", "login_username", "user", "email", "login"]);
    let col_pass = find(&["password", "login_password", "pass"]);
    let col_totp = find(&["totp", "login_totp", "otp", "2fa"]);
    if col_pass.is_none() && col_totp.is_none() {
        return Err("import-format".into());
    }
    fn cell(row: &[String], idx: Option<usize>) -> &str {
        idx.and_then(|i| row.get(i)).map(|s| s.as_str()).unwrap_or("")
    }
    let mut out = Vec::new();
    for row in &rows[1..] {
        let raw_name = cell(row, col_name).trim();
        let url = cell(row, col_url).trim();
        let name = if !raw_name.is_empty() { raw_name.to_string() } else { host_of(url) };
        let username = cell(row, col_user).trim().to_string();
        let password = cell(row, col_pass);
        if !name.is_empty() && !password.is_empty() {
            out.push(PortItem { kind: Kind::Password, name: name.clone(), username: username.clone(), secret: password.to_string(), otp: Otp::default() });
        }
        let totp_raw = cell(row, col_totp).trim();
        if !totp_raw.is_empty() {
            if let Ok((secret, otp, acc)) = parse_input(totp_raw) {
                let totp_name = if !name.is_empty() { name } else if !acc.is_empty() { acc.clone() } else { "2FA".into() };
                let totp_user = if !username.is_empty() { username } else { acc };
                out.push(PortItem { kind: Kind::Totp, name: totp_name, username: totp_user, secret, otp });
            }
        }
    }
    Ok(sanitize_items(out))
}

fn host_of(url: &str) -> String {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let without_scheme = trimmed.split_once("://").map(|(_, rest)| rest).unwrap_or(trimmed);
    let host = without_scheme.split(['/', '?', '#']).next().unwrap_or("").trim();
    host.strip_prefix("www.").unwrap_or(host).to_string()
}

fn normalize_algo(raw: &str) -> String {
    match raw.trim().to_ascii_uppercase().as_str() {
        "SHA256" => "SHA256".into(),
        "SHA512" => "SHA512".into(),
        _ => "SHA1".into(),
    }
}

fn sanitize_items(items: Vec<PortItem>) -> Vec<PortItem> {
    let mut out = Vec::new();
    for mut item in items {
        item.name = item.name.trim().to_string();
        item.username = item.username.trim().to_string();
        if item.name.is_empty() || item.secret.is_empty() {
            continue;
        }
        match item.kind {
            Kind::Password => {
                item.otp = Otp::default();
                out.push(item);
            }
            Kind::Totp => {
                let Some(secret) = normalize_secret(&item.secret) else { continue };
                item.secret = secret;
                item.otp = Otp {
                    algorithm: normalize_algo(&item.otp.algorithm),
                    digits: item.otp.digits.clamp(6, 8),
                    period: item.otp.period.clamp(1, 300),
                };
                out.push(item);
            }
        }
    }
    out
}

/// Merges imported items into `existing`, ignoring exact duplicates and assigning collision-free IDs.
pub(crate) fn merge_items(existing: &mut Vec<Item>, incoming: Vec<PortItem>, base_nanos: u128, now: u64) -> MergeSummary {
    let mut pw_seen: HashSet<(String, String, String)> = existing
        .iter()
        .filter(|i| i.kind == Kind::Password)
        .map(|i| (i.name.to_lowercase(), i.username.to_lowercase(), i.secret.clone()))
        .collect();
    let mut totp_seen: HashSet<String> = existing.iter().filter(|i| i.kind == Kind::Totp).map(|i| i.secret.clone()).collect();
    let mut summary = MergeSummary::default();
    for (seq, item) in incoming.into_iter().enumerate() {
        match item.kind {
            Kind::Password => {
                let key = (item.name.to_lowercase(), item.username.to_lowercase(), item.secret.clone());
                if !pw_seen.insert(key) {
                    summary.skipped += 1;
                    continue;
                }
                existing.push(Item {
                    id: format!("{base_nanos:x}-{seq}"),
                    kind: Kind::Password,
                    name: item.name,
                    username: item.username,
                    secret: item.secret,
                    otp: Otp::default(),
                    created: now,
                });
                summary.added_passwords += 1;
            }
            Kind::Totp => {
                if !totp_seen.insert(item.secret.clone()) {
                    summary.skipped += 1;
                    continue;
                }
                existing.push(Item {
                    id: format!("{base_nanos:x}-{seq}"),
                    kind: Kind::Totp,
                    name: item.name,
                    username: item.username,
                    secret: item.secret,
                    otp: item.otp,
                    created: now,
                });
                summary.added_totp += 1;
            }
        }
    }
    summary
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pw(id: &str, name: &str, user: &str, secret: &str) -> Item {
        Item { id: id.into(), kind: Kind::Password, name: name.into(), username: user.into(), secret: secret.into(), otp: Otp::default(), created: 1 }
    }

    fn totp_item(id: &str, name: &str, user: &str, secret: &str) -> Item {
        Item {
            id: id.into(),
            kind: Kind::Totp,
            name: name.into(),
            username: user.into(),
            secret: secret.into(),
            otp: Otp { algorithm: "SHA256".into(), digits: 6, period: 30 },
            created: 1,
        }
    }

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn pbkdf2_sha256_matches_standard_vectors() {
        // Known PBKDF2-HMAC-SHA256 test vectors (password="password", salt="salt", dkLen=32).
        assert_eq!(
            hex(&pbkdf2_sha256(b"password", b"salt", 1)),
            "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"
        );
        assert_eq!(
            hex(&pbkdf2_sha256(b"password", b"salt", 2)),
            "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43"
        );
        assert_eq!(
            hex(&pbkdf2_sha256(b"password", b"salt", 4096)),
            "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a"
        );
    }

    #[test]
    fn encrypted_backup_round_trips_and_rejects_wrong_passphrase() {
        let items = vec![
            pw("1", "GitHub", "alice@example.com", "p@ss,with\"quotes"),
            totp_item("2", "GitHub", "alice@example.com", "JBSWY3DPEHPK3PXP"),
        ];
        assert_eq!(encrypt_backup_with_iterations(&items, "short", 10_000).unwrap_err(), "passphrase-short");
        let enc = encrypt_backup_with_iterations(&items, "my-strong-passphrase", 10_000).unwrap();
        assert!(is_encrypted_backup(&enc));
        assert_eq!(parse_import(&enc, None).unwrap(), ParseOutcome::NeedsPassphrase);
        assert_eq!(decrypt_backup(&enc, "wrong-passphrase").unwrap_err(), "wrong-passphrase");
        let ParseOutcome::Entries(decoded) = parse_import(&enc, Some("my-strong-passphrase")).unwrap() else {
            panic!("expected entries");
        };
        assert_eq!(decoded.len(), 2);
        assert_eq!(decoded[0].secret, "p@ss,with\"quotes");
        assert_eq!(decoded[1].secret, "JBSWY3DPEHPK3PXP");
        assert_eq!(decoded[1].otp.algorithm, "SHA256");
    }

    #[test]
    fn csv_and_otpauth_export_round_trip() {
        let items = vec![
            pw("1", "ACME, Inc.", "a@b.com", "x\"y,z"),
            totp_item("2", "ACME Co", "a+1@b.com", "HXDMVJECJJWSRB3HWIZR4IFUGFTMXBOZ"),
        ];
        let csv = export_passwords_csv(&items);
        let ParseOutcome::Entries(from_csv) = parse_import(&csv, None).unwrap() else { panic!("expected csv") };
        assert_eq!(from_csv.len(), 1);
        assert_eq!((from_csv[0].name.as_str(), from_csv[0].username.as_str(), from_csv[0].secret.as_str()), ("ACME, Inc.", "a@b.com", "x\"y,z"));

        let uris = export_totp_uris(&items);
        let ParseOutcome::Entries(from_uris) = parse_import(&uris, None).unwrap() else { panic!("expected uris") };
        assert_eq!(from_uris.len(), 1);
        assert_eq!(from_uris[0].name, "ACME Co");
        assert_eq!(from_uris[0].username, "a+1@b.com");
        assert_eq!(from_uris[0].secret, "HXDMVJECJJWSRB3HWIZR4IFUGFTMXBOZ");
        assert_eq!(from_uris[0].otp.algorithm, "SHA256");
    }

    #[test]
    fn imports_chrome_bitwarden_csv_and_aegis_and_bitwarden_json() {
        // Chrome / Bitwarden style CSV with URL fallback and login_totp column
        let csv = "\u{feff}name,login_uri,login_username,login_password,login_totp\r\n,https://www.example.com/login,me@ex.com,s3cr3t,JBSWY3DPEHPK3PXP\r\n";
        let ParseOutcome::Entries(rows) = parse_import(csv, None).unwrap() else { panic!("expected entries") };
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].kind, Kind::Password);
        assert_eq!(rows[0].name, "example.com");
        assert_eq!(rows[1].kind, Kind::Totp);
        assert_eq!(rows[1].secret, "JBSWY3DPEHPK3PXP");

        // Aegis JSON
        let aegis = r#"{"db":{"entries":[{"type":"totp","name":"user@a.com","issuer":"GitLab","info":{"secret":"JBSWY3DPEHPK3PXP","algo":"SHA1","digits":6,"period":30}}]}}"#;
        let ParseOutcome::Entries(from_aegis) = parse_import(aegis, None).unwrap() else { panic!("expected aegis") };
        assert_eq!(from_aegis.len(), 1);
        assert_eq!((from_aegis[0].name.as_str(), from_aegis[0].username.as_str()), ("GitLab", "user@a.com"));

        // Bitwarden JSON with both password and totp
        let bw = r#"{"items":[{"type":1,"name":"Cloudflare","login":{"username":"ops@ex.com","password":"pw1","totp":"otpauth://totp/Cloudflare:ops@ex.com?secret=JBSWY3DPEHPK3PXP"}}]}"#;
        let ParseOutcome::Entries(from_bw) = parse_import(bw, None).unwrap() else { panic!("expected bitwarden") };
        assert_eq!(from_bw.len(), 2);
    }

    #[test]
    fn merge_deduplicates_and_generates_unique_ids() {
        let mut existing = vec![
            pw("e1", "GitHub", "alice", "pw1"),
            totp_item("e2", "GitHub", "alice", "JBSWY3DPEHPK3PXP"),
        ];
        let incoming = vec![
            PortItem { kind: Kind::Password, name: "github".into(), username: "ALICE".into(), secret: "pw1".into(), otp: Otp::default() },
            PortItem { kind: Kind::Password, name: "GitLab".into(), username: "alice".into(), secret: "pw2".into(), otp: Otp::default() },
            PortItem { kind: Kind::Totp, name: "GitHub Copy".into(), username: "alice".into(), secret: "JBSWY3DPEHPK3PXP".into(), otp: Otp::default() },
            PortItem { kind: Kind::Totp, name: "GitLab".into(), username: "alice".into(), secret: "HXDMVJECJJWSRB3HWIZR4IFUGFTMXBOZ".into(), otp: Otp::default() },
        ];
        let summary = merge_items(&mut existing, incoming, 12345, 999);
        assert_eq!(summary, MergeSummary { added_passwords: 1, added_totp: 1, skipped: 2 });
        assert_eq!(existing.len(), 4);
        assert_ne!(existing[2].id, existing[3].id);
    }
}
