// Calendar rules: the saved settings repaired, the agenda by day, the next event and the notice before it. Pure, every function takes `now`.

export interface CalendarEventLike {
  id: string;
  start: number;
  end: number;
  allDay: boolean;
}

/** An ICS link (the link itself is the secret `calendar.<id>`, `host` only labels it) or a CalDAV account (password in the secret). */
export interface CalendarSource {
  id: string;
  kind: "ics" | "caldav";
  name: string;
  /** `#rrggbb`: the ICS calendar's colour, and the fallback for CalDAV calendars without one. */
  color: string;
  /** CalDAV: server or calendar URL. */
  url: string;
  /** CalDAV: user name. */
  user: string;
  /** ICS: the link's host, shown in the settings. */
  host: string;
}

export const LOCAL_CALENDAR_ID = "local";
export const LOCAL_CALENDAR_COLOR = "#419cff";
export const MAX_LOCAL_EVENTS = 500;

export interface CalendarSettings {
  sources: CalendarSource[];
  /** A notice in the closed notch before the next event. */
  notice: boolean;
  noticeMin: 5 | 10;
  /** The "Next event" part shows an event starting within this many minutes. */
  horizonMin: number;
}

/** Rust refuses more sources than this, for all of them at once. */
export const MAX_SOURCES = 20;
export const HORIZONS = [30, 60, 120, 240, 480] as const;
export const PALETTE = ["#419cff", "#30d158", "#ff9f0a", "#ff453a", "#bf5af2", "#ffd60a", "#64d2ff", "#ff375f"] as const;
export const CALENDAR_DEFAULTS: CalendarSettings = { sources: [], notice: true, noticeMin: 10, horizonMin: 60 };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : "");

/** Valid sources kept (ids as Rust accepts them, no duplicates), the rest from the defaults. */
export function normalizeCalendar(saved: unknown): CalendarSettings {
  const s = isObj(saved) ? saved : {};
  const seen = new Set<string>();
  const sources = (Array.isArray(s.sources) ? s.sources : []).flatMap((x): CalendarSource[] => {
    if (!isObj(x) || (x.kind !== "ics" && x.kind !== "caldav")) return [];
    const id = str(x.id);
    if (!/^[a-z0-9]{1,24}$/.test(id) || seen.has(id)) return [];
    seen.add(id);
    const color = /^#[0-9a-f]{6}$/i.test(str(x.color)) ? str(x.color) : PALETTE[seen.size % PALETTE.length];
    return [{ id, kind: x.kind, name: str(x.name), color, url: str(x.url), user: str(x.user), host: str(x.host) }];
  }).slice(0, MAX_SOURCES);
  return {
    sources,
    notice: typeof s.notice === "boolean" ? s.notice : CALENDAR_DEFAULTS.notice,
    noticeMin: s.noticeMin === 5 ? 5 : 10,
    horizonMin: HORIZONS.includes(s.horizonMin as (typeof HORIZONS)[number]) ? (s.horizonMin as number) : CALENDAR_DEFAULTS.horizonMin,
  };
}

/** A fresh source id: lowercase letters and digits, not one in use. */
export function newSourceId(taken: string[], random: () => number = Math.random): string {
  for (;;) {
    const id = Array.from({ length: 8 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(random() * 36)]).join("");
    if (!taken.includes(id)) return id;
  }
}

/** The first colour of the palette no source uses yet. */
export function nextColor(sources: { color: string }[]): string {
  return PALETTE.find((c) => !sources.some((s) => s.color.toLowerCase() === c)) ?? PALETTE[sources.length % PALETTE.length];
}

/** The host of a link (webcal included, a bare host read as https like Rust does), for its label; "" when it is not a link. */
export function linkHost(link: string): string {
  try {
    const url = link.trim().replace(/^webcals?:\/\//i, "https://");
    return new URL(url.includes("://") ? url : `https://${url}`).host;
  } catch {
    return "";
  }
}

export function startOfDay(t: number): number {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Local midnight `n` days after `day` (a local midnight), DST-safe. */
export function addDays(day: number, n: number): number {
  const d = new Date(day);
  d.setDate(d.getDate() + n);
  // A day whose midnight the clock skips starts at 01:00, and the days after it must not keep that hour.
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * Today and the next `days - 1` days, each with the events that touch it: all-day ones first, then by start.
 * Past events of today stay (dimmed by the view); a multi-day event shows on each of its days.
 */
export function agenda<T extends CalendarEventLike>(events: T[], now: number, days: number): { day: number; events: T[] }[] {
  const today = startOfDay(now);
  return Array.from({ length: days }, (_, i) => {
    const day = addDays(today, i);
    const list = eventsOn(events, day)
      .sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.start - b.start || a.end - b.end);
    return { day, events: list };
  });
}

/** The events that touch the day starting at local midnight `day` (a zero-length event counts on its own day). */
export function eventsOn<T extends CalendarEventLike>(events: T[], day: number): T[] {
  const next = addDays(day, 1);
  return events.filter((e) => e.start < next && (e.end > day || (e.end === e.start && e.start >= day)));
}

/**
 * The month around `month` (any time in it) as 6 weeks of 7 days, starting on `firstWeekday` (0 Sunday, 1 Monday ...).
 * Each day lists the calendars with events on it, in order of first appearance, for the dots under the number.
 */
export function monthGrid<T extends CalendarEventLike & { calendar: string }>(
  events: T[],
  month: number,
  firstWeekday: number,
): { day: number; inMonth: boolean; calendars: string[] }[] {
  const first = new Date(month);
  first.setDate(1);
  first.setHours(0, 0, 0, 0);
  const start = addDays(first.getTime(), -((first.getDay() - firstWeekday + 7) % 7));
  return Array.from({ length: 42 }, (_, i) => {
    const day = addDays(start, i);
    const calendars = [...new Set(eventsOn(events, day).map((e) => e.calendar))];
    return { day, inMonth: new Date(day).getMonth() === first.getMonth(), calendars };
  });
}

/** First day of the week for the language `lang` (Intl week info, 0 Sunday, 1 Monday ...), Monday when the runtime cannot tell. */
export function firstWeekday(lang: string): number {
  try {
    const l = new Intl.Locale(lang) as Intl.Locale & { getWeekInfo?: () => { firstDay: number }; weekInfo?: { firstDay: number } };
    const info = l.getWeekInfo?.() ?? l.weekInfo;
    return info ? info.firstDay % 7 : 1;
  } catch {
    return 1;
  }
}

/** The seven local midnights of the week `now` falls in, from `firstWeekday` (0 Sunday, 1 Monday ...), as monthGrid lays a row. */
export function weekOf(now: number, firstWeekday: number): number[] {
  const today = startOfDay(now);
  const start = addDays(today, -((new Date(today).getDay() - firstWeekday + 7) % 7));
  return Array.from({ length: 7 }, (_, i) => addDays(start, i));
}

/** The next timed event that has not started yet (all-day events have no time to wait for). */
export function nextEvent<T extends CalendarEventLike>(events: T[], now: number): T | null {
  let best: T | null = null;
  for (const e of events) if (!e.allDay && e.start > now && (!best || e.start < best.start)) best = e;
  return best;
}

/** Key for a dismissed notice: moving an event to a new start time lets its notice show again. */
export function noticeKey(e: Pick<CalendarEventLike, "id" | "start">): string {
  return `${e.id}@${e.start}`;
}

/** The event to announce: starting within `minutes`, not dismissed; the soonest first. */
export function dueEvent<T extends CalendarEventLike>(events: T[], now: number, minutes: number, dismissed: ReadonlySet<string>): T | null {
  let best: T | null = null;
  for (const e of events) {
    if (e.allDay || dismissed.has(e.id) || dismissed.has(noticeKey(e)) || e.start <= now || e.start - minutes * 60_000 > now) continue;
    if (!best || e.start < best.start) best = e;
  }
  return best;
}

/** The next moment the notice or the part may change: an event's start, or `leads` (ms) before it. null when nothing is ahead. */
export function nextChange(events: CalendarEventLike[], now: number, leads: number[]): number | null {
  let next: number | null = null;
  for (const e of events) {
    if (e.allDay) continue;
    for (const lead of [0, ...leads]) {
      const at = e.start - lead;
      if (at > now && (next === null || at < next)) next = at;
    }
  }
  return next;
}

/** Hosts of the meeting services the Join button opens; anything else (and every lookalike) is no meeting. */
function isMeeting(u: URL): boolean {
  const h = u.hostname;
  if (h === "meet.google.com" || h === "teams.microsoft.com" || h === "teams.live.com") return true;
  if (h.endsWith(".zoom.us") || h.endsWith(".webex.com")) return true;
  // The bare domain also serves sign-in and marketing pages: only its meeting paths.
  return h === "zoom.us" && /^\/(j|my)\//.test(u.pathname);
}

/**
 * The first https link to a Google Meet, Zoom, Teams or Webex meeting in the event's URL, location or description, or null.
 * Angle brackets and quotes end a link (Outlook writes "Join<https://...>"); trailing punctuation is not part of it.
 */
export function meetingLink(e: { url?: string; location?: string; description?: string }): string | null {
  for (const text of [e.url, e.location, e.description]) {
    for (const [raw] of (text ?? "").matchAll(/https:\/\/[^\s<>"']+/gi)) {
      try {
        const u = new URL(raw.replace(/[.,;:!?)\]}*]+$/, ""));
        if (!u.username && !u.password && isMeeting(u)) return u.href;
      } catch {
        // Not a URL after all: try the next one.
      }
    }
  }
  return null;
}

/** "Today", "Tomorrow" or the weekday and date, for a day header. `labels` are the translated words. */
export function dayLabel(day: number, now: number, labels: { today: string; tomorrow: string }, format: (d: Date) => string): string {
  const today = startOfDay(now);
  if (day === today) return labels.today;
  if (day === addDays(today, 1)) return labels.tomorrow;
  return format(new Date(day));
}

export interface LocalEventItem extends CalendarEventLike {
  calendar: string;
  title: string;
  location: string;
  url: string;
  description: string;
  color?: string;
}

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

/** Cycles through `PALETTE` starting from the next colour after `current` (or the first if not in the palette). */
export function cycleEventColor(current: string): string {
  const norm = current.trim().toLowerCase();
  const idx = PALETTE.findIndex((c) => c === norm);
  return PALETTE[(idx + 1) % PALETTE.length];
}

/** Validates persisted local calendar events, dropping corrupted items and enforcing sane limits. */
export function normalizeLocalEvents(saved: unknown): LocalEventItem[] {
  if (!Array.isArray(saved)) return [];
  const seen = new Set<string>();
  const out: LocalEventItem[] = [];
  for (const x of saved) {
    if (!isObj(x)) continue;
    const id = str(x.id).trim();
    const title = str(x.title).trim().slice(0, 500);
    const start = typeof x.start === "number" && Number.isFinite(x.start) ? x.start : NaN;
    const end = typeof x.end === "number" && Number.isFinite(x.end) ? x.end : NaN;
    if (!id || !title || !Number.isFinite(start) || !Number.isFinite(end) || end < start || seen.has(id)) continue;
    seen.add(id);
    const allDay = x.allDay === true;
    const rawColor = str(x.color).trim();
    const color = HEX_COLOR.test(rawColor) ? rawColor.toLowerCase() : "";
    out.push({
      id,
      calendar: LOCAL_CALENDAR_ID,
      title,
      location: str(x.location).trim().slice(0, 500),
      url: "",
      description: str(x.description).trim().slice(0, 4000),
      start,
      end: allDay && end <= start ? addDays(startOfDay(start), 1) : end,
      allDay,
      color,
    });
    if (out.length >= MAX_LOCAL_EVENTS) break;
  }
  return out.sort((a, b) => a.start - b.start || a.end - b.end);
}

/** Merges remote and local events, deduplicating by id and sorting chronologically. */
export function mergeCalendarEvents<T extends CalendarEventLike>(remote: readonly T[], local: readonly T[]): T[] {
  if (!local.length) return [...remote];
  if (!remote.length) return [...local].sort((a, b) => a.start - b.start || a.end - b.end);
  const seen = new Set<string>();
  const out: T[] = [];
  for (const e of [...remote, ...local]) {
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    out.push(e);
  }
  return out.sort((a, b) => a.start - b.start || a.end - b.end);
}

/** Local `YYYY-MM-DD` string for a timestamp. */
export function formatDateInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Next whole-hour 1-hour slot on the same day, clamped to 22:00 - 23:00 late at night. */
export function defaultTimeSlot(now: number): { start: string; end: string } {
  const d = new Date(now);
  const next = Math.min(22, d.getHours() + 1);
  const pad = (n: number) => String(n).padStart(2, "0");
  return { start: `${pad(next)}:00`, end: `${pad(next + 1)}:00` };
}

/** Number of local calendar days between the midnights of `start` and `end`, DST-safe. */
export function spanDaysBetween(start: number, end: number): number {
  if (end <= start) return 0;
  return Math.max(0, Math.round((startOfDay(end) - startOfDay(start)) / 86_400_000));
}

/**
 * Parses form date/time strings into local epoch ms.
 * When `original` is given, preserves multi-day spans for both all-day and timed events
 * (for example Mon 09:00 to Wed 17:00 stays 2 calendar days apart) and keeps a zero-length event
 * (`end === start`) at zero length instead of turning it into 24 hours.
 */
export function buildEventTimes(
  dateStr: string,
  startTime: string,
  endTime: string,
  allDay: boolean,
  original?: { start: number; end: number; allDay: boolean } | null,
): { start: number; end: number } | null {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!dm) return null;
  const y = Number(dm[1]), m = Number(dm[2]), day = Number(dm[3]);
  const base = new Date(y, m - 1, day, 0, 0, 0, 0);
  if (base.getFullYear() !== y || base.getMonth() !== m - 1 || base.getDate() !== day) return null;
  if (allDay) {
    const start = base.getTime();
    const days = original?.allDay ? Math.max(1, spanDaysBetween(original.start, original.end)) : 1;
    return { start, end: addDays(start, days) };
  }
  const parseTime = (s: string) => {
    const tm = /^(\d{2}):(\d{2})$/.exec(s.trim());
    if (!tm) return null;
    const h = Number(tm[1]), min = Number(tm[2]);
    return h >= 0 && h <= 23 && min >= 0 && min <= 59 ? ([h, min] as const) : null;
  };
  const st = parseTime(startTime), et = parseTime(endTime);
  if (!st || !et) return null;
  const start = new Date(y, m - 1, day, st[0], st[1], 0, 0).getTime();
  const extraDays = original && !original.allDay ? spanDaysBetween(original.start, original.end) : 0;
  if (extraDays > 0) {
    const endDay = new Date(addDays(base.getTime(), extraDays));
    endDay.setHours(et[0], et[1], 0, 0);
    return { start, end: endDay.getTime() };
  }
  const sameDayEnd = new Date(y, m - 1, day, et[0], et[1], 0, 0).getTime();
  if (sameDayEnd >= start) {
    return { start, end: sameDayEnd };
  }
  const nextDay = new Date(addDays(base.getTime(), 1));
  nextDay.setHours(et[0], et[1], 0, 0);
  return { start, end: nextDay.getTime() };
}

/** Local `"HH:MM"` string for a timestamp. */
export function timeStringOf(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Formats `"HH:MM"` as 24-hour (`"19:00"`) or 12-hour (`"7:00 PM"`). */
export function formatTimeSlot(hhmm: string, h12: boolean): string {
  const tm = /^(\d{2}):(\d{2})$/.exec(hhmm);
  if (!tm || !h12) return hhmm;
  const h = Number(tm[1]), min = tm[2];
  const suffix = h >= 12 ? "PM" : "AM";
  const h12v = h % 12 || 12;
  return `${h12v}:${min} ${suffix}`;
}

/** Parses `"HH:MM"` into numeric hour (0..23) and minute (0..59). */
export function parseTimeParts(hhmm: string): { hour: number; minute: number } {
  const tm = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!tm) return { hour: 9, minute: 0 };
  const hour = Math.min(23, Math.max(0, Number(tm[1])));
  const minute = Math.min(59, Math.max(0, Number(tm[2])));
  return { hour, minute };
}

/** Formats hour (0..23) and minute (0..59) as `"HH:MM"`. */
export function joinTimeParts(hour: number, minute: number): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.min(23, Math.max(0, hour)))}:${pad(Math.min(59, Math.max(0, minute)))}`;
}

/**
 * Adjusts end time when start time changes, preserving the duration modulo 24 hours so
 * picking an hour and then AM/PM on the 12-hour clock never truncates the duration at midnight.
 */
export function shiftEndTime(prevStart: string, prevEnd: string, nextStart: string): string {
  const toMin = (s: string) => {
    const m = /^(\d{2}):(\d{2})$/.exec(s);
    return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
  };
  const ps = toMin(prevStart), pe = toMin(prevEnd), ns = toMin(nextStart);
  if (!Number.isFinite(ns)) return prevEnd;
  const dur = Number.isFinite(ps) && Number.isFinite(pe) ? (pe >= ps ? pe - ps : 1440 - ps + pe) : 60;
  const target = (ns + dur) % 1440;
  return joinTimeParts(Math.floor(target / 60), target % 60);
}

