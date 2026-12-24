import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { ArrowClockwise, CalendarBlank, CaretLeft, CaretRight, CaretUpDown, Clock, MapPin, PencilSimple, Plus, SlidersHorizontal, TextAlignLeft, Trash, VideoCamera, WarningCircle } from "../../ui/iconset";
import { design } from "../../design/design";
import { content, popover, spin } from "../../design/motion";
import { formatAgo, formatTime } from "../../lib/format";
import { isNotchWindow } from "../../lib/windowKind";
import { HeaderActions, HeaderButton } from "../../notch/header";
import { navigate } from "../../notch/nav";
import type { CalendarEvent } from "../../platform/services";
import { settings } from "../../settings/store";
import { Button, Empty, Skeleton, Switch } from "../../ui/controls";
import { MENU_PANEL_CLASS } from "../../ui/menu";
import { locale, t } from "../../i18n";
import {
  LOCAL_CALENDAR_COLOR,
  LOCAL_CALENDAR_ID,
  addDays,
  agenda,
  buildEventTimes,
  cycleEventColor,
  dayLabel,
  defaultTimeSlot,
  eventsOn,
  firstWeekday,
  formatDateInput,
  formatTimeSlot,
  joinTimeParts,
  meetingLink,
  mergeCalendarEvents,
  monthGrid,
  parseTimeParts,
  shiftEndTime,
  startOfDay,
  timeStringOf,
} from "./model";
import {
  addLocalEvent,
  calendar,
  eventDraft,
  joinMeeting,
  localEvents,
  refreshCalendar,
  removeLocalEvent,
  updateLocalEvent,
  useCalendarViewer,
  type EventDraft,
} from "./store";

const DAYS = 7;

/** Error codes from Rust (src-tauri/src/calendar.rs) and local calendar writes. */
export const calendarError: Record<string, string> = {
  "calendar-limit": "Zu viele lokale Termine",
  "no-key": "Link oder Passwort fehlt",
  "bad-url": "Adresse ungültig",
  auth: "Anmeldung abgelehnt",
  "not-found": "Kalender nicht gefunden",
  // reqwest reports a refused certificate as a failed connection too, so the text names both.
  offline: "Server nicht erreichbar oder Zertifikat ungültig",
  "too-large": "Kalender zu groß",
  parse: "Kalender nicht lesbar",
  "no-calendars": "Keine Kalender im Konto",
  failed: "Abruf fehlgeschlagen",
};

/** "09:30 - 10:00", or the start alone for an event without length; all-day events say so. */
export function eventTime(e: CalendarEvent): string {
  if (e.allDay) return t("Ganztägig");
  return e.end > e.start ? `${formatTime(e.start)} - ${formatTime(e.end)}` : formatTime(e.start);
}

/*
 *   TODAY · SUN 1 NOV
 *   ▍ 09:30 - 09:45   Standup
 *   ▍ 12:30 - 13:30   Lunch with Sam · Café Central
 *   TOMORROW · MON 2 NOV
 *   ▍ All day         Mum's birthday
 */
export function CalendarView() {
  useCalendarViewer();
  const sources = settings.use().calendar.sources;
  const { data, error, loading } = calendar.use();
  const local = localEvents.use();
  const draft = eventDraft.use();
  // The day the list starts from, picked in the month; null is today (so it moves on at midnight).
  const [picked, setPicked] = useState<number | null>(null);
  // Past events fade, the footer age and "today" follow the clock while the view stays open.
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  const from = picked ?? startOfDay(now);
  const pick = (d: number) => setPicked(d === startOfDay(now) ? null : d);
  const openCreate = () => {
    if (draft?.mode === "create") {
      eventDraft.set(null);
      return;
    }
    const slot = defaultTimeSlot(now);
    eventDraft.set({
      mode: "create",
      day: from,
      title: "",
      location: "",
      note: "",
      color: "",
      startTime: slot.start,
      endTime: slot.end,
      allDay: false,
    });
  };
  const openEdit = (e: CalendarEvent) => {
    const day = startOfDay(e.start);
    pick(day);
    const slot = defaultTimeSlot(now);
    eventDraft.set({
      mode: "edit",
      eventId: e.id,
      original: { start: e.start, end: e.end, allDay: e.allDay },
      day,
      title: e.title,
      location: e.location,
      note: e.description,
      color: e.color ?? "",
      startTime: e.allDay ? slot.start : timeStringOf(e.start),
      endTime: e.allDay ? slot.end : timeStringOf(e.end),
      allDay: e.allDay,
    });
  };
  const merged = mergeCalendarEvents(data?.events ?? [], local);
  const colors = new Map<string, string>([[LOCAL_CALENDAR_ID, LOCAL_CALENDAR_COLOR], ...(data?.calendars.map((c): [string, string] => [c.id, c.color]) ?? [])]);
  const names = new Map<string, string>([[LOCAL_CALENDAR_ID, t("Lokal (Crest)")], ...(data?.calendars.map((c): [string, string] => [c.id, c.name]) ?? [])]);

  const actions = (
    <HeaderActions>
      <HeaderButton label={t("Neuer Termin")} onClick={openCreate}>
        <Plus size={14} weight="bold" />
      </HeaderButton>
      <HeaderButton label={t("Aktualisieren")} disabled={!sources.length} onClick={() => void refreshCalendar(true)}>
        <motion.span className="flex" animate={{ rotate: loading ? 360 : 0 }} transition={loading ? spin : { duration: 0 }}>
          <ArrowClockwise size={14} weight="bold" />
        </motion.span>
      </HeaderButton>
      <HeaderButton label={t("Kalender-Einstellungen")} onClick={() => navigate("settings", "calendar")}>
        <SlidersHorizontal size={14} weight="bold" />
      </HeaderButton>
    </HeaderActions>
  );

  if (draft) {
    const pickDraftDay = (d: number) => {
      pick(d);
      eventDraft.set((cur) => (cur ? { ...cur, day: d } : cur));
    };
    return (
      <div className="flex h-full gap-5 px-5 pt-1 pb-2">
        {actions}
        <Month events={merged} colors={colors} now={now} picked={draft.day} onPick={pickDraftDay} />
        <EventForm
          draft={draft}
          onPickDay={pickDraftDay}
          hasRemoteOrBar={!isNotchWindow || sources.length > 0}
          onDone={() => eventDraft.set(null)}
        />
      </div>
    );
  }

  // The month shows without a calendar too: the clock on Crest's bar opens here, and people look there for the date.
  if (!sources.length && !local.length) {
    return (
      <div className="flex h-full gap-5 px-5 pt-1 pb-2">
        {actions}
        <Month events={[]} colors={colors} now={now} picked={from} onPick={pick} />
        <div className="min-w-0 flex-1">
          <Empty
            icon={CalendarBlank}
            title={t("Kein Kalender verbunden")}
            text={t("Erstelle lokale Termine oder füge einen ICS-Link (Google, Outlook, iCloud) oder ein CalDAV-Konto hinzu.")}
            action={
              <div className="flex items-center gap-2">
                <Button primary onClick={openCreate}>{t("Neuer Termin")}</Button>
                <Button onClick={() => navigate("settings", "calendar")}>{t("Kalender hinzufügen")}</Button>
              </div>
            }
          />
        </div>
      </div>
    );
  }
  if (sources.length > 0 && !data && !local.length) {
    return (
      <>
        {actions}
        {error ? (
          <Empty icon={WarningCircle} title={t(calendarError[error] ?? "Abruf fehlgeschlagen")} action={<Button onClick={() => void refreshCalendar(true)}>{t("Erneut versuchen")}</Button>} />
        ) : (
          <div className="flex h-full flex-col gap-3 px-5 pt-2">
            <Skeleton className="h-4 w-1/3" />
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-full" />
          </div>
        )}
      </>
    );
  }

  // The picked day always shows; later days only when something is on.
  const days = agenda(merged, from, DAYS).filter((d, i) => i === 0 || d.events.length);
  const failing = data?.sources.filter((s) => s.error) ?? [];
  const label = (day: number) => {
    const date = new Date(day).toLocaleDateString(locale(), { weekday: "short", day: "numeric", month: "short" });
    const word = dayLabel(day, now, { today: t("Heute"), tomorrow: t("Morgen") }, () => "");
    return word ? `${word} · ${date}` : date;
  };
  const failText = failing
    .map((f) => {
      const name = settings.get().calendar.sources.find((s) => s.id === f.id)?.name || t("Kalender");
      return `${name}: ${t(calendarError[f.error!] ?? "Abruf fehlgeschlagen")}`;
    })
    .join(" · ");

  return (
    <motion.div
      className="flex h-full flex-col px-5 pt-1 pb-2"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1, transition: content.enter }}
    >
      {actions}
      <div className="flex min-h-0 flex-1 gap-5">
        <Month events={merged} colors={colors} now={now} picked={from} onPick={pick} />
        <div className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1 [scrollbar-width:none]" style={{ maskImage: "linear-gradient(180deg, #000 calc(100% - 20px), transparent)" }}>
          {days.map((d) => (
            <section key={d.day} className="pb-2">
              <h3 className="py-1 text-caption font-medium tracking-wide text-label-3 uppercase">{label(d.day)}</h3>
              {d.events.length === 0 && <div className="py-1 text-footnote text-label-4">{t("Keine Termine")}</div>}
              {d.events.map((e) => {
                const past = e.end <= now && !(e.end === e.start && e.start > now);
                const link = past ? null : meetingLink(e);
                const isLocal = e.calendar === LOCAL_CALENDAR_ID;
                return (
                  <div key={`${d.day}:${e.id}`} className="group flex items-center gap-2.5 py-[3px]" title={names.get(e.calendar)}>
                    <span className={`h-4 w-[3px] shrink-0 rounded-full ${past ? "opacity-45" : ""}`} style={{ background: e.color || colors.get(e.calendar) || "var(--color-link)" }} />
                    <span className="tabular min-w-[104px] shrink-0 whitespace-nowrap text-footnote text-label-3">{eventTime(e)}</span>
                    <span dir="auto" className={`min-w-0 flex-1 truncate text-footnote ${past ? "text-label-2" : "text-label"}`}>
                      {e.title || t("(Ohne Titel)")}
                      {e.location && <span className="text-label-3"> · {e.location}</span>}
                    </span>
                    {link && (
                      <button aria-label={t("Beitreten")} className="pressable pressable-fill flex size-6 shrink-0 items-center justify-center rounded-full bg-fill-2 text-label" title={`${t("Beitreten")} · ${new URL(link).hostname}`} onClick={() => joinMeeting(e.id, link, e.start)}>
                        <VideoCamera size={13} weight="fill" />
                      </button>
                    )}
                    {isLocal && (
                      <button
                        aria-label={t("Bearbeiten")}
                        title={t("Bearbeiten")}
                        onClick={() => openEdit(e)}
                        className="pressable flex size-5 shrink-0 items-center justify-center rounded-full text-label-3 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:bg-fill-2 hover:text-label"
                      >
                        <PencilSimple size={11} weight="bold" />
                      </button>
                    )}
                  </div>
                );
              })}
            </section>
          ))}
        </div>
      </div>
      <div className="truncate pt-1 text-caption text-label-4" title={failText || undefined}>
        {failing.length ? failText : data && sources.length ? formatAgo(now - data.fetchedAt) : t("Lokal (Crest)")}
      </div>
    </motion.div>
  );
}

function EventForm(p: {
  draft: EventDraft;
  onPickDay: (d: number) => void;
  hasRemoteOrBar: boolean;
  onDone: () => void;
}) {
  const { draft } = p;
  const isEdit = draft.mode === "edit" && !!draft.eventId;
  const h12 = settings.use().units.clock === "12";
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const patch = (next: Partial<EventDraft>) => eventDraft.set((cur) => (cur ? { ...cur, ...next } : cur));

  useEffect(() => {
    if (!confirmDelete) return;
    const id = window.setTimeout(() => setConfirmDelete(false), 4000);
    return () => window.clearTimeout(id);
  }, [confirmDelete]);

  // Escape closes the form first and stops there before reaching window's notch-close listener (TimePicker handles Escape in capture phase first).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      p.onDone();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [p.onDone]);

  const dateStr = formatDateInput(draft.day);
  const times = buildEventTimes(dateStr, draft.startTime, draft.endTime, draft.allDay, draft.original);
  const valid = draft.title.trim().length > 0 && times !== null;
  const dateChip = new Date(draft.day).toLocaleDateString(locale(), { weekday: "short", day: "numeric", month: "short" });
  const eventColor = draft.color || LOCAL_CALENDAR_COLOR;

  const onStartChange = (next: string) => {
    patch({ startTime: next, endTime: shiftEndTime(draft.startTime, draft.endTime, next) });
  };

  const submit = () => {
    if (!valid || !times || saving) return;
    setSaving(true);
    setErr(null);
    try {
      const payload = {
        title: draft.title.trim(),
        location: draft.location.trim(),
        description: draft.note.trim(),
        color: draft.color,
        start: times.start,
        end: times.end,
        allDay: draft.allDay,
      };
      if (isEdit && draft.eventId) {
        updateLocalEvent(draft.eventId, payload);
      } else {
        addLocalEvent(payload);
      }
      p.onDone();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setSaving(false);
    }
  };

  const onRemove = () => {
    if (!isEdit || !draft.eventId || saving) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setSaving(true);
    setConfirmDelete(false);
    setErr(null);
    try {
      removeLocalEvent(draft.eventId);
      p.onDone();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setSaving(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pt-0.5 [scrollbar-width:none]">
      <div className="flex shrink-0 items-center justify-between gap-2">
        <h3 className="text-caption font-medium tracking-wide text-label-3 uppercase">{isEdit ? t("Termin bearbeiten") : t("Neuer Termin")}</h3>
        <div className="flex items-center gap-0.5 rounded-full border border-separator bg-fill-1 px-1 py-0.5">
          <button
            type="button"
            aria-label={t("Zurück")}
            onClick={() => p.onPickDay(addDays(draft.day, -1))}
            className="pressable flex size-5 items-center justify-center rounded-full text-label-3 hover:bg-fill-2 hover:text-label"
          >
            <CaretLeft size={10} weight="bold" className="rtl:-scale-x-100" />
          </button>
          <span className="flex items-center gap-1 px-1 text-caption font-medium text-label-2 whitespace-nowrap">
            <CalendarBlank size={11} weight="bold" className="text-label-3" />
            {dateChip}
          </span>
          <button
            type="button"
            aria-label={t("Weiter")}
            onClick={() => p.onPickDay(addDays(draft.day, 1))}
            className="pressable flex size-5 items-center justify-center rounded-full text-label-3 hover:bg-fill-2 hover:text-label"
          >
            <CaretRight size={10} weight="bold" className="rtl:-scale-x-100" />
          </button>
        </div>
      </div>

      <div className="shrink-0 overflow-hidden rounded-[10px] border border-separator bg-fill-1">
        <div className="flex items-center gap-1.5 px-3 py-1.5">
          <button
            type="button"
            aria-label={t("Farbe")}
            title={t("Farbe")}
            onClick={() => patch({ color: cycleEventColor(draft.color || LOCAL_CALENDAR_COLOR) })}
            className="pressable -ms-1 flex size-5 shrink-0 items-center justify-center rounded-full hover:bg-fill-2"
          >
            <span className="size-2.5 rounded-full ring-1 ring-white/20" style={{ background: eventColor }} />
          </button>
          <input
            autoFocus
            type="text"
            value={draft.title}
            onChange={(e) => patch({ title: e.target.value })}
            onKeyDown={(e) => e.key === "Enter" && submit()}
            placeholder={t("Titel")}
            maxLength={500}
            className="min-w-0 flex-1 bg-transparent text-body font-medium text-label outline-none placeholder:text-label-4"
          />
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-separator px-3 py-1.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <Clock size={13} weight="bold" className="shrink-0 text-label-3" />
            {draft.allDay ? (
              <span className="text-footnote text-label-2">{t("Ganztägig")}</span>
            ) : (
              <>
                <TimePicker value={draft.startTime} h12={h12} onChange={onStartChange} />
                <span className="text-caption text-label-3">-</span>
                <TimePicker value={draft.endTime} h12={h12} onChange={(next) => patch({ endTime: next })} />
              </>
            )}
          </div>
          <label className="flex shrink-0 items-center gap-1.5 text-caption text-label-2">
            <span>{t("Ganztägig")}</span>
            <Switch label={t("Ganztägig")} checked={draft.allDay} onChange={(allDay) => patch({ allDay })} />
          </label>
        </div>

        <div className="flex items-center gap-2 border-t border-separator px-3 py-1.5">
          <MapPin size={13} weight="bold" className="shrink-0 text-label-3" />
          <input
            type="text"
            value={draft.location}
            onChange={(e) => patch({ location: e.target.value })}
            onKeyDown={(e) => e.key === "Enter" && submit()}
            placeholder={t("Ort (optional)")}
            maxLength={500}
            className="min-w-0 flex-1 bg-transparent text-footnote text-label outline-none placeholder:text-label-4"
          />
        </div>

        <div className="flex items-start gap-2 border-t border-separator px-3 py-1.5">
          <TextAlignLeft size={13} weight="bold" className="mt-0.5 shrink-0 text-label-3" />
          <textarea
            rows={2}
            value={draft.note}
            onChange={(e) => patch({ note: e.target.value })}
            placeholder={t("Notiz (optional)")}
            maxLength={4000}
            className="min-w-0 flex-1 resize-none bg-transparent text-footnote text-label outline-none placeholder:text-label-4 [scrollbar-width:none]"
          />
        </div>
      </div>

      {!isEdit && p.hasRemoteOrBar ? (
        <p className="shrink-0 px-0.5 text-caption text-label-3">{t("Neue Termine bleiben lokal in Crest")}</p>
      ) : isEdit ? (
        <div className="flex shrink-0 items-center gap-1.5 px-0.5 text-caption text-label-3">
          <span className="size-1.5 shrink-0 rounded-full" style={{ background: LOCAL_CALENDAR_COLOR }} />
          <span className="truncate">{t("Lokal (Crest)")}</span>
        </div>
      ) : null}

      {err && (
        <p className="shrink-0 px-0.5 text-caption text-orange">
          {t(err === "failed" ? "Speichern fehlgeschlagen" : (calendarError[err] ?? "Speichern fehlgeschlagen"))}
        </p>
      )}

      <div className="mt-auto flex shrink-0 items-center justify-between gap-2 pt-0.5">
        <div>
          {isEdit && (
            <button
              type="button"
              disabled={saving}
              onClick={onRemove}
              className={`pressable flex items-center gap-1 rounded-full px-2 py-1 text-caption font-medium text-red disabled:opacity-40 ${
                confirmDelete ? "bg-red/15" : "hover:bg-fill-1"
              }`}
            >
              <Trash size={12} weight="bold" />
              {confirmDelete ? t("Bestätigen") : t("Entfernen")}
            </button>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <Button onClick={p.onDone} disabled={saving}>{t("Abbrechen")}</Button>
          <Button primary disabled={!valid || saving} onClick={submit}>
            {saving ? t("Speichern …") : isEdit ? t("Speichern") : t("Erstellen")}
          </Button>
        </div>
      </div>
    </div>
  );
}

const HOURS_24 = Array.from({ length: 24 }, (_, i) => i);
const HOURS_12 = [12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const MINUTES = Array.from({ length: 60 }, (_, i) => i);

/** Compact hour + minute popover picker styled like Crest's Select and bounded inside the notch. */
function TimePicker({ value, h12, onChange }: { value: string; h12: boolean; onChange: (v: string) => void }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number; up: boolean; maxHeight: number; zoom: number } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const { hour, minute } = parseTimeParts(value);
  const pm = hour >= 12;
  const hour12 = hour % 12 || 12;
  const pad = (n: number) => String(n).padStart(2, "0");

  const panelW = h12 ? 150 : 108;
  const wantedH = 168;
  const gap = 4;
  const edge = 8;

  const measure = () => {
    const trigger = ref.current?.getBoundingClientRect();
    if (!trigger) return;
    const bounds = ref.current?.closest("[data-notch-hit]")?.getBoundingClientRect();
    const minY = (bounds?.top ?? 0) + edge;
    const maxY = Math.min(bounds?.bottom ?? window.innerHeight, window.innerHeight) - edge;
    const below = maxY - trigger.bottom - gap;
    const above = trigger.top - minY - gap;
    const up = below < wantedH && above > below;
    const room = up ? above : below;
    const z = (ref.current as { currentCSSZoom?: number } | null)?.currentCSSZoom ?? 1;
    const w = panelW * z;
    setPos({
      left: Math.max(edge, Math.min(trigger.left, window.innerWidth - edge - w)) / z,
      up,
      zoom: z,
      maxHeight: Math.max(96, Math.min(wantedH, room)) / z,
      ...(up ? { bottom: (window.innerHeight - trigger.top + gap) / z } : { top: (trigger.bottom + gap) / z }),
    });
  };

  useLayoutEffect(() => {
    if (open) measure();
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    if (!open || !pos || !menu.current) return;
    for (const el of menu.current.querySelectorAll<HTMLElement>("[data-selected='true']")) {
      el.scrollIntoView({ block: "center" });
    }
  }, [open, pos]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!ref.current?.contains(target) && !menu.current?.contains(target)) setOpen(false);
    };
    // Capture phase so Escape closes only the time menu before EventForm or the notch sees it.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" || e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    const onScroll = (e: Event) => !menu.current?.contains(e.target as Node) && setOpen(false);
    const close = () => setOpen(false);
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open]);

  const setHour24 = (h: number) => onChange(joinTimeParts(h, minute));
  const setHour12 = (h12v: number) => {
    const h24 = (h12v % 12) + (pm ? 12 : 0);
    onChange(joinTimeParts(h24, minute));
  };
  const setPeriod = (nextPm: boolean) => {
    const h24 = (hour % 12) + (nextPm ? 12 : 0);
    onChange(joinTimeParts(h24, minute));
  };
  const setMin = (m: number) => onChange(joinTimeParts(hour, m));

  const style = design.use();
  const reduced = useReducedMotion() === true;
  const colItem = (active: boolean) =>
    `flex h-6 w-full shrink-0 items-center justify-center rounded-[5px] text-footnote tabular transition-colors ${
      active ? "bg-secondary-container font-semibold text-on-secondary-container" : "text-label-2 hover:bg-fill-2 hover:text-label"
    }`;

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="pressable pressable-fill flex h-6 items-center gap-1 rounded-[6px] bg-fill-2 px-2 text-footnote tabular text-label material:rounded-full"
      >
        <span>{formatTimeSlot(value, h12)}</span>
        <CaretUpDown size={10} weight="bold" className="shrink-0 text-label-3" />
      </button>
      {createPortal(
        <AnimatePresence>
          {open && pos && (
            <motion.div
              ref={menu}
              data-notch-menu
              className={`${MENU_PANEL_CLASS} !overflow-hidden`}
              style={{
                left: pos.left,
                width: panelW,
                top: pos.top,
                bottom: pos.bottom,
                height: pos.maxHeight,
                zoom: pos.zoom !== 1 ? pos.zoom : undefined,
                transformOrigin: pos.up ? "50% 100%" : "50% 0",
              }}
              initial={{
                opacity: 0,
                transform: `scale(${style === "material" && !reduced ? 0.85 : 0.96}) translateY(${pos.up ? 2 : -2}px)`,
              }}
              animate={{ opacity: 1, transform: "scale(1) translateY(0px)", transition: popover.enter }}
              exit={{ opacity: 0, transform: "scale(0.98)", transition: popover.exit }}
            >
              <div className="flex h-full items-stretch gap-1">
                <div className="flex flex-1 flex-col gap-0.5 overflow-y-auto [scrollbar-width:none]">
                  {(h12 ? HOURS_12 : HOURS_24).map((h) => {
                    const active = h12 ? h === hour12 : h === hour;
                    return (
                      <button
                        key={h}
                        type="button"
                        data-selected={active ? "true" : undefined}
                        onClick={() => (h12 ? setHour12(h) : setHour24(h))}
                        className={colItem(active)}
                      >
                        {pad(h)}
                      </button>
                    );
                  })}
                </div>
                <div className="my-1 w-px shrink-0 bg-separator" />
                <div className="flex flex-1 flex-col gap-0.5 overflow-y-auto [scrollbar-width:none]">
                  {MINUTES.map((m) => {
                    const active = m === minute;
                    return (
                      <button
                        key={m}
                        type="button"
                        data-selected={active ? "true" : undefined}
                        onClick={() => setMin(m)}
                        className={colItem(active)}
                      >
                        {pad(m)}
                      </button>
                    );
                  })}
                </div>
                {h12 && (
                  <>
                    <div className="my-1 w-px shrink-0 bg-separator" />
                    <div className="flex w-9 shrink-0 flex-col justify-center gap-1">
                      <button type="button" onClick={() => setPeriod(false)} className={colItem(!pm)}>AM</button>
                      <button type="button" onClick={() => setPeriod(true)} className={colItem(pm)}>PM</button>
                    </div>
                  </>
                )}
              </div>
            </motion.div>
          )}
        </AnimatePresence>,
        document.body,
      )}
    </div>
  );
}

/*
 *   ‹  November 2026  ›
 *   M  T  W  T  F  S  S
 *   26 27 28 29 30 31  1
 *    2  3  4 ...           a dot per calendar with events that day
 */
function Month(p: { events: CalendarEvent[]; colors: Map<string, string>; now: number; picked: number; onPick: (day: number) => void }) {
  const today = startOfDay(p.now);
  // From the previous month to two ahead: the span calendar.rs fetches.
  const [shift, setShift] = useState(0);
  const anchor = new Date(today);
  anchor.setDate(1);
  anchor.setMonth(anchor.getMonth() + shift);
  const title = anchor.toLocaleDateString(locale(), { month: "long", year: "numeric" });
  const cells = monthGrid(p.events, anchor.getTime(), firstWeekday(locale()));
  const step = (by: number) => setShift((s) => Math.min(2, Math.max(-1, s + by)));
  const arrow = "pressable rounded-full p-1 text-label-3 hover:text-label-2 disabled:opacity-30";
  return (
    <div className="flex w-[212px] shrink-0 flex-col">
      <div className="flex items-center justify-between pb-1">
        <button className={arrow} aria-label={t("Zurück")} disabled={shift <= -1} onClick={() => step(-1)}>
          <CaretLeft size={12} weight="bold" className="rtl:-scale-x-100" />
        </button>
        <button
          className="pressable text-footnote font-semibold text-label"
          title={t("Heute")}
          onClick={() => {
            setShift(0);
            p.onPick(today);
          }}
        >
          {title.charAt(0).toLocaleUpperCase(locale()) + title.slice(1)}
        </button>
        <button className={arrow} aria-label={t("Weiter")} disabled={shift >= 2} onClick={() => step(1)}>
          <CaretRight size={12} weight="bold" className="rtl:-scale-x-100" />
        </button>
      </div>
      <div className="grid grid-cols-7 text-center text-caption text-label-4">
        {cells.slice(0, 7).map((c) => (
          <span key={c.day} className="pb-0.5">
            {new Date(c.day).toLocaleDateString(locale(), { weekday: "narrow" })}
          </span>
        ))}
      </div>
      <div className="grid grid-cols-7">
        {cells.map((c) => {
          const isToday = c.day === today;
          const isPicked = c.day === p.picked;
          const dotColors = [...new Set(eventsOn(p.events, c.day).map((e) => e.color || p.colors.get(e.calendar) || "var(--color-link)"))];
          return (
            <button
              key={c.day}
              onClick={() => p.onPick(c.day)}
              aria-label={new Date(c.day).toLocaleDateString(locale(), { weekday: "long", day: "numeric", month: "long" })}
              aria-pressed={isPicked}
              className={`pressable flex h-[26px] flex-col items-center justify-center rounded-[8px] ${isPicked ? "bg-secondary-container" : "hover:bg-fill-1"}`}
            >
              <span
                className={`tabular flex size-[17px] items-center justify-center rounded-full text-caption leading-none ${
                  isToday ? "bg-primary font-semibold text-on-primary" : c.inMonth ? "text-label" : "text-label-4"
                }`}
              >
                {new Date(c.day).getDate()}
              </span>
              <span className="flex h-[5px] items-center gap-[2px]">
                {dotColors.slice(0, 3).map((bg) => (
                  <span key={bg} className="size-[4px] rounded-full" style={{ background: bg, opacity: c.inMonth ? 1 : 0.4 }} />
                ))}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
