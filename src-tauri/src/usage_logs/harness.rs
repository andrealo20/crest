//! DeepSeek Harness v4 session accounting. Message bodies, prompts and credentials are
//! never deserialized; only native request IDs, timestamps, model IDs and usage are retained.

use std::fs::File;
use std::io::{self, BufRead, BufReader, Read};
use std::path::{Path, PathBuf};

use serde::Deserialize;
use zstd::stream::raw::{DParameter, Decoder, Operation};

use super::{fnv, Entry, FileItem, Models, Rec};

const MAX_RECORD_BYTES: usize = 16 * 1024 * 1024;
const MAX_FRAME_BYTES: usize = 32 * 1024 * 1024;
const READ_BUFFER: usize = 64 * 1024;

pub(super) fn root() -> [PathBuf; 1] {
    [super::super::tool_dir("DSH_HOME", ".dsh").join("sessions")]
}

pub(super) fn includes(path: &Path) -> bool {
    path.file_name()
        .is_some_and(|name| name == "session.v4.jsonl" || name == "session.v4.jsonl.zstd")
}

pub(super) fn read(path: &Path, models: &mut Models, since: u64) -> io::Result<FileItem> {
    let file = BufReader::with_capacity(READ_BUFFER, File::open(path)?);
    if path.extension().is_some_and(|ext| ext == "zstd") {
        read_compressed(file, models, since)
    } else {
        read_records(file, models, since)
    }
}

fn read_compressed(reader: impl BufRead, models: &mut Models, since: u64) -> io::Result<FileItem> {
    let mut decoder = Decoder::new()?;
    decoder.set_parameter(DParameter::WindowLogMax(25))?;
    read_records(
        CompleteFrames {
            reader,
            decoder,
            frame: Vec::new(),
            offset: 0,
        },
        models,
        since,
    )
}

/// Harness appends concatenated Zstandard frames. Publish a frame's bytes only once the
/// decoder validates its end (including any checksum), so a torn final write cannot
/// contribute a record. A limit bounds memory even for an unusually large local file.
struct CompleteFrames<R> {
    reader: R,
    decoder: Decoder<'static>,
    frame: Vec<u8>,
    offset: usize,
}

impl<R: BufRead> Read for CompleteFrames<R> {
    fn read(&mut self, dst: &mut [u8]) -> io::Result<usize> {
        if dst.is_empty() {
            return Ok(0);
        }
        let n = self.fill_buf()?.read(dst)?;
        self.consume(n);
        Ok(n)
    }
}

impl<R: BufRead> BufRead for CompleteFrames<R> {
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        while self.offset == self.frame.len() {
            self.frame.clear();
            self.offset = 0;
            if self.reader.fill_buf()?.is_empty() {
                break;
            }
            let mut output = [0; READ_BUFFER];
            loop {
                let status = self
                    .decoder
                    .run_on_buffers(self.reader.fill_buf()?, &mut output)?;
                self.reader.consume(status.bytes_read);
                if self.frame.len() + status.bytes_written > MAX_FRAME_BYTES {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "Harness frame exceeds the read limit",
                    ));
                }
                self.frame
                    .extend_from_slice(&output[..status.bytes_written]);
                if status.remaining == 0 {
                    break;
                }
                if status.bytes_read == 0 && status.bytes_written == 0 {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "incomplete Harness Zstandard frame",
                    ));
                }
            }
        }
        Ok(&self.frame[self.offset..])
    }

    fn consume(&mut self, amount: usize) {
        self.offset = self.offset.saturating_add(amount).min(self.frame.len());
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Header {
    #[serde(rename = "type")]
    kind: String,
    version: u32,
    is_seeded: bool,
}

#[derive(Deserialize)]
struct Event {
    #[serde(rename = "type")]
    kind: String,
    time: Option<u64>,
    #[serde(default)]
    data: Data,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Data {
    inherited: Option<bool>,
    message: Option<Message>,
    compaction_id: Option<String>,
    llm_stream_call: Option<bool>,
    model: Option<String>,
    usage: Option<Usage>,
}

#[derive(Deserialize)]
struct Message {
    id: String,
    source: Source,
}

#[derive(Deserialize)]
struct Source {
    kind: String,
    model: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Usage {
    input_tokens: u64,
    output_tokens: u64,
    #[serde(default)]
    cache_read_tokens: u64,
    #[serde(default)]
    cache_write_tokens: u64,
    total_tokens: u64,
}

fn entry(event: Event) -> Result<Option<Entry>, ()> {
    let Some(usage) = event.data.usage else {
        return Ok(None);
    };
    let (prefix, id, model) = match event.kind.as_str() {
        "assistant/message" => {
            let message = event.data.message.ok_or(())?;
            if message.source.kind != "model" {
                return Ok(None);
            }
            ("assistant:", message.id, message.source.model.ok_or(())?)
        }
        "compaction/summary" if event.data.llm_stream_call == Some(true) => (
            "compaction:",
            event.data.compaction_id.ok_or(())?,
            event.data.model.ok_or(())?,
        ),
        _ => return Ok(None),
    };
    let at = event.time.ok_or(())?;
    let input = usage.input_tokens;
    let output = usage.output_tokens;
    let cache_read = usage.cache_read_tokens;
    let cache_write = usage.cache_write_tokens;
    // Native v4 input is already uncached, and the four counters sum to totalTokens.
    if id.trim().is_empty()
        || model.trim().is_empty()
        || at == 0
        || [input, output, cache_read, cache_write]
            .into_iter()
            .try_fold(0_u64, u64::checked_add)
            != Some(usage.total_tokens)
    {
        return Err(());
    }
    Ok(Some(Entry {
        key: format!("{prefix}{id}"),
        at,
        model,
        input,
        output,
        cache_read,
        cache_write,
        cache_write_1h: 0,
    }))
}

fn read_records(mut reader: impl BufRead, models: &mut Models, since: u64) -> io::Result<FileItem> {
    let mut item = FileItem::default();
    let mut line = Vec::new();
    let mut have_header = false;
    let mut pending_inherited_seed = false;
    loop {
        line.clear();
        let count = match (&mut reader)
            .take((MAX_RECORD_BYTES + 1) as u64)
            .read_until(b'\n', &mut line)
        {
            Ok(0) => break,
            Ok(count) => count,
            Err(_) => {
                item.errors += 1;
                break;
            }
        };
        if count > MAX_RECORD_BYTES {
            item.errors += 1;
            if line.last() != Some(&b'\n') && reader.skip_until(b'\n').is_err() {
                break;
            }
            continue;
        }
        if line.last() != Some(&b'\n') {
            item.errors += 1;
            break;
        }
        if !have_header {
            let header = serde_json::from_slice::<Header>(&line)
                .ok()
                .filter(|h| h.kind == "session" && h.version == 4)
                .ok_or_else(|| {
                    io::Error::new(io::ErrorKind::InvalidData, "invalid Harness v4 header")
                })?;
            have_header = true;
            pending_inherited_seed = header.is_seeded;
            continue;
        }
        // Avoid deserializing unrelated events. The envelope's exact type is checked below.
        let Ok(line) = std::str::from_utf8(&line) else {
            item.errors += 1;
            continue;
        };
        if !line.contains("\"assistant/message\"")
            && !line.contains("\"session/end-seed\"")
            && !line.contains("\"compaction/summary\"")
        {
            continue;
        }
        let event = match serde_json::from_str::<Event>(line) {
            Ok(event) => event,
            Err(_) => {
                item.errors += 1;
                continue;
            }
        };
        if event.kind == "session/end-seed" && event.data.inherited == Some(true) {
            // Only inherited history is replay. Ordinary seed boundaries are part of a
            // native session and may occur after it has already earned usage.
            item.recs.clear();
            pending_inherited_seed = false;
            continue;
        }
        if pending_inherited_seed {
            continue;
        }
        match entry(event) {
            Ok(Some(e)) if e.at >= since => {
                let rec = Rec::from_entry(&e, models);
                let slot = item.recs.entry(fnv(e.key.as_bytes())).or_insert(rec);
                if rec.total() > slot.total() {
                    *slot = rec;
                }
            }
            Ok(_) => {}
            Err(()) => item.errors += 1,
        }
    }
    if !have_header || pending_inherited_seed {
        item.errors += 1;
    }
    Ok(item)
}
