//! Kimi Code's durable agent wire records, under sessions/<workspace>/<session>/agents/<agent>/wire.jsonl.
//! Only model aliases, settlement timestamps and usage deltas are read.

use std::{env, path::PathBuf};

use serde::Deserialize;

use super::Entry;

pub(super) fn root() -> Option<PathBuf> {
    let home = env::var_os("KIMI_CODE_HOME")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(|| env::home_dir().map(|p| p.join(".kimi-code")))?;
    Some(home.join("sessions"))
}

#[derive(Deserialize)]
struct Kind<'a> {
    #[serde(rename = "type")]
    kind: Option<&'a str>,
}

#[derive(Deserialize)]
struct Forked<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    #[serde(rename = "agentId")]
    agent_id: &'a str,
    time: u64,
}

/// The session lifecycle copies or rewrites inherited wires, then appends this boundary.
/// The caller can discard the accumulated prefix when it sees the marker.
pub(super) fn is_fork_marker(line: &str) -> bool {
    line.contains("\"forked\"")
        && serde_json::from_str::<Forked<'_>>(line)
            .is_ok_and(|e| e.kind == "forked" && !e.agent_id.is_empty() && e.time > 0)
}

#[derive(Deserialize)]
struct UsageRecord {
    time: u64,
    model: String,
    usage: Usage,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Usage {
    input_other: u64,
    output: u64,
    // Some providers don't report the cache-read split. Keep the reported prompt count
    // in inputOther with no separate read count, as Kimi's adapter does for OpenAI.
    #[serde(default)]
    input_cache_read: u64,
    input_cache_creation: u64,
}

/// The durable `usage.record` carries one call's delta, including session and prediction work.
/// Ignore nested copies and cumulative snapshots. The end offset is unique within this wire;
/// the caller adds file identity before cross-file aggregation.
pub(super) fn parse(line: &str, offset: u64) -> Result<Option<Entry>, ()> {
    if !line.contains("\"usage.record\"") {
        return Ok(None);
    }
    if serde_json::from_str::<Kind<'_>>(line).map_err(|_| ())?.kind != Some("usage.record") {
        return Ok(None);
    }
    let UsageRecord { time, model, usage } = serde_json::from_str(line).map_err(|_| ())?;
    let model = model.trim();
    if time == 0 || model.is_empty() {
        return Err(());
    }
    usage.input_other.checked_add(usage.input_cache_read)
        .and_then(|n| n.checked_add(usage.input_cache_creation)).ok_or(())?;
    Ok(Some(Entry {
        key: offset.to_string(),
        at: time,
        model: model.into(),
        input: usage.input_other,
        output: usage.output,
        cache_read: usage.input_cache_read,
        cache_write: usage.input_cache_creation,
        cache_write_1h: 0,
    }))
}
