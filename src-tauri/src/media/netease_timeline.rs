//! Read-only playback timing from NetEase Cloud Music's per-user Windows log.
//! The codec and event names are described by BrimDeck's Apache-2.0 NetEase log
//! adapter (MoFeng2223/BrimDeck v1.3.3, src/BrimDeck.Core/NeteaseLog.cs).
//! Crest only supplies timing for an independently matched GSMTC track.

use std::collections::{HashMap, VecDeque};
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::PathBuf;

use serde_json::Value;
use windows::core::PWSTR;
use windows::Win32::Foundation::{FILETIME, HANDLE, WAIT_TIMEOUT};
use windows::Win32::Storage::FileSystem::{
    GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY,
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE, FILE_SHARE_READ,
    FILE_SHARE_WRITE,
};
use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
use windows::Win32::System::SystemInformation::{GetSystemTimePreciseAsFileTime, GetTickCount64};
use windows::Win32::System::Threading::{
    GetCurrentProcessId, GetProcessTimes, OpenProcess, QueryFullProcessImageNameW,
    WaitForSingleObject, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    PROCESS_SYNCHRONIZE,
};

const POLL_MS: u64 = 250;
const TAIL_BYTES: u64 = 2 * 1024 * 1024;
const MAX_REPLAY_BYTES: u64 = 16 * 1024 * 1024;
const MAX_LINE_BYTES: usize = 256 * 1024;
const MAX_TRACKS: usize = 200;
const MAX_PID_PROBES: usize = 24;
const MAX_SECONDS: f64 = 604_800.0;
const SIGNATURE_BYTES: usize = 32;
const CLOCK_SLACK_MS: u64 = 1_000;

#[derive(Debug)]
pub(super) struct Timeline {
    pub(super) song_id: String,
    pub(super) duration: f64,
    // A matched track's duration and ID remain valid even if the clock is unknown.
    pub(super) position: Option<f64>,
    pub(super) advancing: bool,
}

#[derive(Default)]
pub(super) struct TimelineReader {
    last_poll: Option<u64>,
    cursor: Cursor,
    owner: Option<Owner>,
    playback: Playback,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct FileId(u32, u64, u64);

#[derive(Default)]
struct Cursor {
    file: Option<FileId>,
    offset: u64,
    signature: Vec<u8>,
    line: Vec<u8>,
    discard: bool,
}

impl TimelineReader {
    pub(super) fn sample(
        &mut self,
        title: &str,
        artist: &str,
        system_playing: bool,
    ) -> Option<Timeline> {
        let now = unsafe { GetTickCount64() };
        let owner_ended = self.owner.as_ref().is_some_and(|owner| !owner.live());
        if owner_ended {
            self.reset();
            self.last_poll = None;
        }
        if self
            .last_poll
            .is_none_or(|last| now.saturating_sub(last) >= POLL_MS)
        {
            self.last_poll = Some(now);
            if self.poll().is_err() {
                // Unavailable/rotated/truncated logs must not keep a fabricated clock running.
                self.reset();
            }
        }
        if !self.owner.as_ref()?.live() {
            self.reset();
            return None;
        }
        self.playback
            .sample(title, artist, system_playing, unsafe { GetTickCount64() })
    }

    fn reset(&mut self) {
        self.cursor = Cursor::default();
        self.owner = None;
        self.playback = Playback::default();
    }

    fn open() -> io::Result<(File, FileId, u64)> {
        let path = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .ok_or(io::ErrorKind::NotFound)?
            .join("NetEase/CloudMusic/cloudmusic.elog");
        let file = OpenOptions::new()
            .read(true)
            .share_mode((FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE).0)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
            .open(path)?;
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }
            .map_err(io::Error::other)?;
        if info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY).0 != 0
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok((
            file,
            FileId(
                info.dwVolumeSerialNumber,
                parts(info.nFileIndexHigh, info.nFileIndexLow),
                filetime(info.ftCreationTime),
            ),
            parts(info.nFileSizeHigh, info.nFileSizeLow),
        ))
    }

    fn poll(&mut self) -> io::Result<()> {
        let (mut file, file_id, len) = Self::open()?;
        // Behind the captured length: bytes arriving during this read wait for the next poll.
        let tick = unsafe { GetTickCount64() };
        let retained = self.cursor.file == Some(file_id)
            && len >= self.cursor.offset
            && len - self.cursor.offset <= TAIL_BYTES
            && self.cursor.signature_matches(&mut file)?;
        if retained {
            if len == self.cursor.offset {
                return Ok(());
            }
            return self.read_to(&mut file, len, tick);
        }

        let mut window = TAIL_BYTES;
        loop {
            self.reset();
            let start = len.saturating_sub(window);
            self.cursor.file = Some(file_id);
            self.cursor.offset = start;
            self.cursor.discard = start != 0;
            self.read_to(&mut file, len, tick)?;
            if start == 0
                || window >= MAX_REPLAY_BYTES
                || self.playback.anchor.is_some()
                || self.playback.ended
            {
                return Ok(());
            }
            // The last play/seek (or metadata for a restored title) can precede the normal tail.
            window *= 2;
        }
    }

    fn read_to(&mut self, file: &mut File, end: u64, tick: u64) -> io::Result<()> {
        file.seek(SeekFrom::Start(self.cursor.offset))?;
        let mut buf = [0u8; 32 * 1024];
        // Probes are limited to recognized events; never retain a list of old PIDs between polls.
        let mut probes = HashMap::new();
        while self.cursor.offset < end {
            let size = (end - self.cursor.offset).min(buf.len() as u64) as usize;
            file.read_exact(&mut buf[..size])?;
            self.cursor.offset += size as u64;
            for &raw in &buf[..size] {
                let byte = DECODE[raw as usize];
                if byte == b'\n' {
                    if !self.cursor.discard {
                        if let Some(record) = parse_line(&self.cursor.line) {
                            self.apply(record, tick, &mut probes);
                        }
                    }
                    self.cursor.line.clear();
                    self.cursor.discard = false;
                } else if !self.cursor.discard {
                    if self.cursor.line.len() == MAX_LINE_BYTES {
                        self.cursor.line.clear();
                        self.cursor.discard = true;
                    } else {
                        self.cursor.line.push(byte);
                    }
                }
            }
        }
        let tail_size = end.min(SIGNATURE_BYTES as u64) as usize;
        self.cursor.signature.resize(tail_size, 0);
        file.seek(SeekFrom::Start(end - tail_size as u64))?;
        file.read_exact(&mut self.cursor.signature)
    }

    fn apply(&mut self, record: Record, now: u64, probes: &mut HashMap<u32, Option<Owner>>) {
        // Metadata from a previous process is only useful when a verified live owner
        // subsequently restores that exact ID; replayed old events never set position.
        if let Event::Track(ref track) = record.kind {
            self.playback.remember(track);
        }
        if record.tick > now {
            return;
        }
        if self.owner.is_none() {
            if probes.len() < MAX_PID_PROBES {
                probes
                    .entry(record.pid)
                    .or_insert_with(|| Owner::open(record.pid));
            }
            if probes
                .get(&record.pid)
                .and_then(Option::as_ref)
                .is_some_and(|owner| owner.accepts(record.pid, record.tick))
            {
                self.owner = probes.remove(&record.pid).flatten();
            }
        }
        if self
            .owner
            .as_ref()
            .is_some_and(|owner| owner.accepts(record.pid, record.tick))
        {
            self.playback.apply(record.tick, record.kind);
        }
    }
}

impl Cursor {
    fn signature_matches(&self, file: &mut File) -> io::Result<bool> {
        let size = self.signature.len();
        let mut tail = [0u8; SIGNATURE_BYTES];
        file.seek(SeekFrom::Start(self.offset - size as u64))?;
        file.read_exact(&mut tail[..size])?;
        Ok(self.signature == tail[..size])
    }
}

struct Owner {
    pid: u32,
    process: OwnedHandle,
    first_tick: u64,
}

impl Owner {
    fn open(pid: u32) -> Option<Self> {
        unsafe {
            let (mut current_session, mut player_session) = (0, 0);
            ProcessIdToSessionId(GetCurrentProcessId(), &mut current_session).ok()?;
            ProcessIdToSessionId(pid, &mut player_session).ok()?;
            if player_session != current_session {
                return None;
            }
            let handle = OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                false,
                pid,
            )
            .ok()?;
            let process = OwnedHandle::from_raw_handle(handle.0);
            let mut image = [0u16; 1024];
            let mut len = image.len() as u32;
            QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_WIN32,
                PWSTR(image.as_mut_ptr()),
                &mut len,
            )
            .ok()?;
            let exe = String::from_utf16(&image[..len as usize]).ok()?;
            if !exe
                .rsplit(['\\', '/'])
                .next()?
                .eq_ignore_ascii_case("cloudmusic.exe")
            {
                return None;
            }
            let (mut created, mut exited, mut kernel, mut user) = (
                FILETIME::default(),
                FILETIME::default(),
                FILETIME::default(),
                FILETIME::default(),
            );
            GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user).ok()?;
            let age =
                filetime(GetSystemTimePreciseAsFileTime()).checked_sub(filetime(created))? / 10_000;
            let now = GetTickCount64();
            // Running before the current boot (e.g. a wall-clock change) is ambiguous.
            if age > now.saturating_add(CLOCK_SLACK_MS) {
                return None;
            }
            let owner = Self {
                pid,
                process,
                first_tick: now.saturating_sub(age.saturating_add(CLOCK_SLACK_MS)),
            };
            owner.live().then_some(owner)
        }
    }

    fn live(&self) -> bool {
        unsafe { WaitForSingleObject(HANDLE(self.process.as_raw_handle()), 0) == WAIT_TIMEOUT }
    }

    fn accepts(&self, pid: u32, tick: u64) -> bool {
        pid == self.pid && tick >= self.first_tick
    }
}

fn parts(high: u32, low: u32) -> u64 {
    (u64::from(high) << 32) | u64::from(low)
}

fn filetime(t: FILETIME) -> u64 {
    parts(t.dwHighDateTime, t.dwLowDateTime)
}

const DECODE: [u8; 256] = {
    let mut out = [0u8; 256];
    let mut value = 0;
    while value < out.len() {
        let high = value >> 4;
        let low = value & 15;
        out[value] = (((high ^ ((low + 8) & 15)) & 15) * 16 + (value >> 6) * 4 + (!high & 3)) as u8;
        value += 1;
    }
    out
};

#[derive(Clone, Debug)]
struct Track {
    id: String,
    title: String,
    artist: String,
    duration: Option<f64>,
}

#[derive(Debug)]
enum Event {
    Track(Track),
    Loaded(String),
    Run(bool, String),
    Buffer(bool, String),
    Seek(f64),
    Restore(String, f64, bool),
    End(String, bool),
    Exit,
}

#[derive(Debug)]
struct Record {
    pid: u32,
    tick: u64,
    kind: Event,
}

fn parse_line(bytes: &[u8]) -> Option<Record> {
    let line = std::str::from_utf8(bytes).ok()?.trim_end_matches('\r');
    let (header, payload) = line.split_once("【playing】,").or_else(|| {
        line.split_once("【app】,")
            .filter(|(_, s)| s.contains("exitApp"))
    })?;
    let mut fields = header.strip_prefix('[')?.split(':');
    let pid = fields.next()?.parse::<u32>().ok()?;
    fields.next()?;
    fields.next()?;
    let tick = fields.next()?.parse::<u64>().ok()?;
    if !line.contains("【playing】,") {
        let action: Value = serde_json::from_str(payload).ok()?;
        return (action["actionId"].as_str()? == "exitApp").then_some(Record {
            pid,
            tick,
            kind: Event::Exit,
        });
    }
    let (name, _) = payload.strip_prefix('"')?.split_once('"')?;
    if !matches!(
        name,
        "playOneTrackInPlayingList"
            | "nativePlay"
            | "setPlaying"
            | "native播放资源load完成，开始播放"
            | "native播放state"
            | "resume"
            | "pause"
            | "setPlayingPosition"
            | "loadingSeek"
            | "appRestore，播放信息恢复"
            | "PlayerBuffering"
            | "PlayerBufferingEnd"
            | "onPlayEnd handle reason"
            | "stop playId="
    ) {
        return None;
    }
    let args: Vec<Value> = serde_json::from_str(&format!("[{payload}]")).ok()?;
    let first = args.get(1).unwrap_or(&Value::Null);
    let second = args.get(2).unwrap_or(&Value::Null);
    let text = |v: &Value| {
        v.as_str()
            .filter(|s| s.len() <= 128)
            .unwrap_or_default()
            .to_owned()
    };
    let kind = match name {
        // Some releases also emit setPlaying with a string while loading the
        // already reported track. It is not a metadata or playback transition.
        "playOneTrackInPlayingList" | "nativePlay" | "setPlaying" => {
            Event::Track(read_track(&first["track"])?)
        }
        "native播放资源load完成，开始播放" => Event::Loaded(song_id(&first["songId"])?),
        "native播放state" => Event::Run(
            match first.as_u64()? {
                1 => true,
                2 => false,
                _ => return None,
            },
            text(second),
        ),
        "resume" | "pause" => Event::Run(name == "resume", text(first)),
        "PlayerBuffering" | "PlayerBufferingEnd" => {
            Event::Buffer(name == "PlayerBuffering", text(first))
        }
        "setPlayingPosition" | "loadingSeek" => Event::Seek(seconds(first)?),
        "appRestore，播放信息恢复" => Event::Restore(
            song_id(&first["id"])?,
            seconds(&first["current"])?,
            first["pause"].as_bool().unwrap_or(false),
        ),
        "onPlayEnd handle reason" => {
            if first["reason"].as_str() == Some("call") {
                return None;
            }
            Event::End(song_id(&first["songId"]).unwrap_or_default(), false)
        }
        "stop playId=" => Event::End(text(first), true),
        _ => return None,
    };
    Some(Record { pid, tick, kind })
}

fn song_id(v: &Value) -> Option<String> {
    let id = v
        .as_str()
        .map(str::to_owned)
        .or_else(|| v.as_u64().map(|id| id.to_string()))?;
    (!id.is_empty()
        && id.len() <= 16
        && id.bytes().all(|b| b.is_ascii_digit())
        && id.bytes().any(|b| b != b'0'))
    .then_some(id)
}

fn seconds(v: &Value) -> Option<f64> {
    v.as_f64().filter(|s| (0.0..=MAX_SECONDS).contains(s))
}

fn read_track(v: &Value) -> Option<Track> {
    let id = song_id(&v["id"])?;
    let title = normalized(
        v["name"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 2_048)?,
    );
    let artist = v["artists"]
        .as_array()
        .into_iter()
        .flatten()
        .take(30)
        .filter_map(|a| a["name"].as_str().filter(|s| s.len() <= 2_048))
        .collect::<Vec<_>>()
        .join(" / ");
    let duration = v["duration"]
        .as_f64()
        .map(|ms| ms / 1_000.0)
        .filter(|s| *s > 0.0 && *s <= MAX_SECONDS);
    Some(Track {
        id,
        title,
        artist,
        duration,
    })
}

fn normalized(text: &str) -> String {
    text.chars()
        .filter(|c| !c.is_whitespace())
        .flat_map(char::to_lowercase)
        .collect()
}

fn artists(text: &str) -> Vec<String> {
    let mut parts = text
        .split(['/', '／', '、', ',', '，', '&', '＆', ';', '；'])
        .map(normalized)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>();
    parts.sort_unstable();
    parts.dedup();
    parts
}

struct Anchor {
    position: f64,
    tick: u64,
}

#[derive(Default)]
struct Playback {
    track: Option<Track>,
    anchor: Option<Anchor>,
    playing: bool,
    buffering: bool,
    play_id: String,
    retired: String,
    last_tick: u64,
    ended: bool,
    exited: bool,
    restored: Option<(String, f64, bool)>,
    seen: HashMap<String, Track>,
    order: VecDeque<String>,
}

impl Playback {
    fn remember(&mut self, track: &Track) {
        if !self.seen.contains_key(&track.id) {
            if self.order.len() >= MAX_TRACKS {
                if let Some(id) = self.order.pop_front() {
                    self.seen.remove(&id);
                }
            }
            self.order.push_back(track.id.clone());
        }
        self.seen.insert(track.id.clone(), track.clone());
    }

    fn clear_track(&mut self) {
        self.track = None;
        self.anchor = None;
        self.playing = false;
        self.buffering = false;
        if !self.play_id.is_empty() {
            self.retired = std::mem::take(&mut self.play_id);
        }
    }

    fn apply(&mut self, tick: u64, kind: Event) {
        if tick < self.last_tick || self.exited {
            return;
        }
        self.last_tick = tick;
        match kind {
            Event::Track(track) => {
                self.clear_track();
                self.ended = false;
                if let Some((id, position, paused)) = self.restored.take() {
                    if id == track.id {
                        self.anchor = Some(Anchor { tick, position });
                        self.playing = !paused;
                    }
                }
                self.track = Some(track);
            }
            Event::Loaded(id) if self.matches_id(&id) => {
                self.anchor = Some(Anchor {
                    tick,
                    position: 0.0,
                });
                self.playing = true;
                self.buffering = false;
            }
            Event::Run(playing, play_id) if self.accepts_play_id(&play_id, true) => {
                self.reanchor(tick);
                self.playing = playing;
                if !play_id.is_empty() {
                    self.play_id = play_id;
                }
            }
            Event::Buffer(buffering, play_id) if self.accepts_play_id(&play_id, true) => {
                self.reanchor(tick);
                self.buffering = buffering;
            }
            Event::Seek(position) if self.track.is_some() => {
                self.anchor = Some(Anchor { tick, position });
            }
            Event::Restore(id, position, paused) => {
                if !self.matches_id(&id) {
                    self.clear_track();
                    self.track = self.seen.get(&id).cloned();
                }
                if self.track.is_some() {
                    self.anchor = Some(Anchor { tick, position });
                    self.playing = !paused;
                    self.ended = false;
                    self.buffering = false;
                } else {
                    self.restored = Some((id, position, paused));
                }
            }
            Event::End(id, by_play)
                if if by_play {
                    self.accepts_play_id(&id, false)
                } else {
                    id.is_empty() || self.matches_id(&id)
                } =>
            {
                if self.anchor.is_some() {
                    self.clear_track();
                    self.restored = None;
                    self.ended = true;
                }
            }
            Event::Exit => {
                self.clear_track();
                self.restored = None;
                self.ended = true;
                self.exited = true;
            }
            _ => {}
        }
    }

    fn matches_id(&self, id: &str) -> bool {
        self.track.as_ref().is_some_and(|track| track.id == id)
    }

    fn accepts_play_id(&self, id: &str, allow_empty: bool) -> bool {
        if self.track.is_none() {
            return false;
        }
        if id.is_empty() {
            return allow_empty;
        }
        self.matches_id(id.split('_').next().unwrap_or_default())
            && id != self.retired
            && (self.play_id.is_empty() || self.play_id == id)
    }

    fn position(&self, tick: u64) -> Option<f64> {
        let anchor = self.anchor.as_ref()?;
        let elapsed = if self.playing && !self.buffering {
            tick.saturating_sub(anchor.tick) as f64 / 1_000.0
        } else {
            0.0
        };
        Some(anchor.position + elapsed)
    }

    fn reanchor(&mut self, tick: u64) {
        self.anchor = self
            .position(tick)
            .map(|position| Anchor { tick, position });
    }

    fn sample(
        &self,
        title: &str,
        artist: &str,
        system_playing: bool,
        now: u64,
    ) -> Option<Timeline> {
        let track = self.track.as_ref()?;
        let duration = track.duration?;
        let reported_artists = artists(artist);
        // NetEase's system session can report just the first artist of a collaboration.
        let first_artist = track.artist.split(" / ").next().unwrap_or_default();
        if track.title.is_empty()
            || track.title != normalized(title)
            || reported_artists.is_empty()
            || (artists(&track.artist) != reported_artists
                && artists(first_artist) != reported_artists)
        {
            return None;
        }
        // A missed playback transition can make the extrapolated clock run past the song.
        // Keep the verified ID and duration, but wait for a fresh seek/load to sync again.
        // A temporary play/pause disagreement is likewise not a trustworthy position.
        let position = self
            .position(now)
            .filter(|position| *position <= duration + 2.0)
            .filter(|_| self.playing == system_playing || self.buffering)
            .map(|position| position.min(duration));
        Some(Timeline {
            song_id: track.id.clone(),
            duration,
            position,
            advancing: position.is_some() && self.playing && !self.buffering,
        })
    }
}
