import { lazy, Suspense, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { AnimatePresence, motion } from "motion/react";
import { artwork, content, fade, springs } from "../../design/motion";
import { locale, t } from "../../i18n";
import { formatTemp, formatTime } from "../../lib/format";
import { useMinuteTick } from "../../notch/row/parts/Clock";
import { livePosition, playedShare, type NowPlaying } from "../../platform/media/types";
import { filePreview, wallpapers, type CalendarEvent } from "../../platform/services";
import { settings } from "../../settings/store";
import {
  ArrowDown, ArrowUp, CaretLeft, CaretRight, Moon, Sun, CloudSun,
  Cpu, ImageSquare, MusicNote, NotePencil, Pause, Play, SkipBack, SkipForward, type Icon,
} from "../../ui/iconset";
import { MonthCalendar } from "../../ui/MonthCalendar";
import { agenda, dayLabel, startOfDay } from "../calendar/model";
import { useCalendarData } from "../calendar/store";
import { withReminders } from "../calendar/withReminders";
import { clocks } from "../clocks/store";
import { cityName, formatClock, isDay, isZone, localZone, wallTime } from "../clocks/zones";
import { notes, widgetNote } from "../notes/store";
import { remainingBodyLimit } from "../notes/model";
import { useLyricLine } from "../now-playing/lyrics";
import { playbackTime } from "../now-playing/playback";
import { compactRate } from "../system/format";
import { niceMax } from "../system/hero";
import { system, type SystemState } from "../system/store";
import { Trend } from "../system/SystemView";
import { barDisks, lowSpace, usedShare } from "../taskbar/disks";
import { SAMPLE_TRACK, sampleFeed, sampleNote, sampleTodo } from "../taskbar/sampleFeed";
import { useSecondTick } from "../timer/store";
import type { Task } from "../todos/model";
import { todos } from "../todos/store";
import { COLLECTION } from "../wallpapers/collection";
import { baseName } from "../wallpapers/model";
import { THUMBS } from "../wallpapers/thumbs";
import { describe, useDesktopForecast, type Forecast } from "../weather/store";
import { forecastHours, Hours, Now, Week } from "../weather/WeatherView";
import { desktopWidgetDisks, desktopWidgetMedia, requestDesktopWidgetAction } from "./bridge";
import { usePageWheel } from "./usePageWheel";
import { useWidgetOptions, type WidgetId, type WidgetOptions } from "./store";
import "./cards.css";

type CardId = Exclude<WidgetId, "ssh" | "folder">;
const DesktopReminders = lazy(() => import("./DesktopReminders"));
interface CardProps {
  options: WidgetOptions;
  instance: string;
  paused: boolean;
}

function openTool(tool: string) {
  void requestDesktopWidgetAction({ kind: "openTool", tool }).catch(() => {});
}

function IconButton({ label, icon: Glyph, onClick, disabled = false, className = "" }: {
  label: string; icon: Icon; onClick: () => void; disabled?: boolean; className?: string;
}) {
  return (
    <button type="button" className={`pressable desktop-card__button ${className}`} title={label} aria-label={label} onClick={onClick} disabled={disabled}>
      <Glyph size={16} weight="bold" />
    </button>
  );
}

function Heading({ label, icon, tool, actionLabel = label, children, compact = false }: {
  label: string; icon: Icon; tool: string; actionLabel?: string; children?: ReactNode; compact?: boolean;
}) {
  if (compact) {
    return (
      <header className="desktop-card__heading desktop-card__heading--compact">
        <button type="button" className="pressable desktop-card__heading-text" title={label} dir="auto"
          aria-label={actionLabel} onClick={() => openTool(tool)}>{label}</button>
      </header>
    );
  }
  return (
    <header className="desktop-card__heading">
      <IconButton label={actionLabel} icon={icon} onClick={() => openTool(tool)} />
      <span className="desktop-card__heading-text" dir="auto" title={label}>{label}</span>
      {children}
    </header>
  );
}

function EmptyCard({ children }: { children: ReactNode }) {
  return <p className="desktop-card__empty">{children}</p>;
}

function FlipPair({ digit }: { digit: number }) {
  const text = String(digit).padStart(2, "0");
  // The outgoing top swings away before the incoming bottom lands on the hinge.
  return (
    <span className="desktop-clock__leaf" aria-hidden="true">
      <AnimatePresence initial={false}>
        <motion.b className="top" key={digit} exit={{ rotateX: -90 }} transition={{ duration: .14, ease: "easeIn" }}>{text}</motion.b>
      </AnimatePresence>
      <AnimatePresence initial={false}>
        <motion.b className="bottom" key={digit} initial={{ rotateX: 90 }} animate={{ rotateX: 0 }}
          transition={{ delay: .13, duration: .17, ease: "easeOut" }}>{text}</motion.b>
      </AnimatePresence>
    </span>
  );
}

function ClockCard({ options, paused }: CardProps) {
  const ticking = options.clockStyle === "analog" && !paused;
  const second = useSecondTick(ticking);
  const minute = useMinuteTick(!ticking && !paused);
  return <ClockFace options={options} now={ticking ? second : minute} zones={clocks.use()} />;
}

function ClockFace({ options: { title, clockStyle, size, zone }, now, zones }: {
  options: WidgetOptions; now: number; zones: string[];
}) {
  const home = useMemo(() => isZone(zone) ? zone : localZone(), [zone]);
  const language = locale();
  const h12 = settings.use().units.clock === "12";
  const when = new Date(wallTime(now, home));
  const hours = when.getUTCHours();
  const minutes = when.getUTCMinutes() + when.getUTCSeconds() / 60;
  const dateFormat = useMemo(() => new Intl.DateTimeFormat(language, {
    weekday: "short", month: "short", day: "numeric", timeZone: home,
  }), [language, home]);
  const clockFormat = useMemo(() => new Intl.DateTimeFormat(language, {
    hour: h12 ? "numeric" : "2-digit", minute: "2-digit", hourCycle: h12 ? "h12" : "h23", timeZone: home,
  }), [language, h12, home]);
  const parts = clockFormat.formatToParts(now);
  const period = parts.find((part) => part.type === "dayPeriod")?.value;
  const digits = parts.filter((part) => part.type !== "dayPeriod").map((part) => part.value).join("").trim();
  const other = size === "m" ? zones.filter((z) => z !== home).slice(0, 4) : [];
  const label = title || (zone ? cityName(home) : "");
  return (
    <div className="desktop-clock" data-style={clockStyle}>
      <div className="desktop-clock__main">
        {clockStyle === "analog" ? (
          <div className="desktop-clock__dial">
            {Array.from({ length: 12 }, (_, i) => <i key={i} className="desktop-clock__tick" style={{ rotate: `${i * 30}deg` }} />)}
            <i className="desktop-clock__hand desktop-clock__hand--hour" style={{ rotate: `${(hours + minutes / 60) * 30}deg` }} />
            <i className="desktop-clock__hand" style={{ rotate: `${minutes * 6}deg` }} />
            <i className="desktop-clock__hand desktop-clock__hand--second" style={{ rotate: `${when.getUTCSeconds() * 6}deg` }} />
            {label && <span>{label}</span>}
            <button type="button" onClick={() => openTool("clocks")} aria-label={clockFormat.format(now)} title={label || dateFormat.format(now)} />
          </div>
        ) : (
          <>
            {(label || period) && <span className="desktop-clock__zone">{[label, period].filter(Boolean).join(" · ")}</span>}
            {clockStyle === "flip" ? (
              <div className="desktop-clock__flip" aria-label={clockFormat.format(now)} dir="ltr">
                <FlipPair digit={h12 ? hours % 12 || 12 : hours} />
                <FlipPair digit={when.getUTCMinutes()} />
              </div>
            ) : <strong className="desktop-clock__time">{digits}</strong>}
            <button className="pressable desktop-card__sub" onClick={() => openTool("clocks")}
              aria-label={t("Uhren")}>{dateFormat.format(now)}</button>
          </>
        )}
      </div>
      {other.length > 0 && <div className="desktop-clock__zones">
        {other.map((z) => {
          const daytime = isDay(now, z);
          const Glyph = daytime ? Sun : Moon;
          return <button key={z} type="button" className="pressable" onClick={() => openTool("clocks")}>
            <Glyph size={13} weight="fill" color={daytime ? "var(--color-orange)" : "var(--color-link)"} />
            <span title={cityName(z)}>{cityName(z)}</span><b>{formatClock(wallTime(now, z), language, h12)}</b>
          </button>;
        })}
      </div>}
    </div>
  );
}

function CalendarCard({ options, paused }: CardProps) {
  const data = useCalendarData();
  const { tasks } = todos.use();
  const { events, colors } = useMemo(() => withReminders(data, tasks), [data, tasks]);
  return <CalendarFace options={options} now={useMinuteTick(!paused)} events={events} colors={colors} />;
}

type AgendaItem = Pick<CalendarEvent, "id" | "title" | "start" | "end" | "allDay" | "calendar" | "color"> & { task?: Task };

function CalendarFace({ options: { size, title }, now, events, colors }: {
  options: WidgetOptions; now: number; events: AgendaItem[]; colors: ReadonlyMap<string, string>;
}) {
  const today = startOfDay(now);
  const [picked, setPicked] = useState<number | null>(null);
  const [page, setPage] = useState(0);
  const large = size === "l";
  const from = large ? picked ?? today : today;
  const language = locale();
  const fullDate = new Intl.DateTimeFormat(language, { dateStyle: "full" });
  const shortDate = new Intl.DateTimeFormat(language, { month: "short", day: "numeric" });
  const upcoming = large ? agenda(events, from, 1)[0].events
    : events.filter((e) => e.task ? e.start >= today : e.end > now || e.start >= now)
      .sort((a, b) => Number(!!a.task?.done) - Number(!!b.task?.done) || a.start - b.start)
      .slice(0, size === "m" ? 3 : 1);
  const index = Math.min(page, Math.max(0, upcoming.length - 1));
  const step = (by: number) => {
    if (upcoming.length > 1) setPage((index + by + upcoming.length) % upcoming.length);
  };
  const wheel = usePageWheel(step);
  const pick = (day: number) => {
    setPage(0);
    setPicked(day === today ? null : day);
  };
  const row = (event: AgendaItem) => {
    const date = large ? "" : dayLabel(startOfDay(event.start), now, { today: "", tomorrow: t("Morgen") }, (d) => shortDate.format(d));
    const time = event.allDay ? t("Ganztägig") : formatTime(event.start);
    return (
      <button type="button" key={event.id} className="pressable pressable-wide desktop-calendar__event"
        onClick={() => openTool(event.task ? "todos" : "calendar")} data-done={event.task?.done || undefined}
        style={{ borderInlineStartColor: event.color || colors.get(event.calendar) || "var(--color-link)" }}
        title={`${fullDate.format(event.start)} · ${time} · ${event.title}`}>
        <span dir="auto">{event.title || t("(Ohne Titel)")}</span><time>{date} {time}</time>
      </button>
    );
  };
  const empty = <span className="desktop-card__sub">{t("Keine Termine")}</span>;
  if (!large) {
    const weekday = new Date(today).toLocaleDateString(language, { weekday: "short" });
    return (
      <div className="desktop-calendar">
        <button className="desktop-calendar__date pressable" type="button" onClick={() => openTool("calendar")}
          aria-label={fullDate.format(today)} title={fullDate.format(today)}>
          <span>{title || weekday}</span>
          <strong>{new Date(today).getDate()}</strong>
          <small>{shortDate.format(today)}</small>
        </button>
        <div className="desktop-calendar__events">{upcoming.length ? upcoming.map(row) : empty}</div>
      </div>
    );
  }
  return (
    <div className="desktop-calendar">
      <MonthCalendar now={now} picked={from} onPick={pick} events={events} colors={colors} desktopTitle={title} />
      <div className="desktop-calendar__day" onWheel={wheel}>
        <AnimatePresence initial={false}>
          <motion.div key={from + ":" + (upcoming[index]?.id ?? "")} className="desktop-calendar__agenda"
            initial={{ opacity: 0, y: 3 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, transition: content.exit }}
            transition={{ ...springs.glide, opacity: content.enter }}>
            <span className="desktop-card__sub">
              {shortDate.format(from)}
            </span>
            {upcoming.length ? row(upcoming[index]) : empty}
          </motion.div>
        </AnimatePresence>
        {upcoming.length > 1 && <button className="pressable" type="button" aria-label={t("Weiter")} onClick={() => step(1)}>
          {index + 1} / {upcoming.length} <CaretRight size={11} weight="bold" className="rtl:-scale-x-100" />
        </button>}
      </div>
    </div>
  );
}

// Use the same hourly values and weekly ranges as Crest's weather panel. The
// desktop has room for a trend line aligned to the eight hourly columns.
export function WeatherBody({ forecast, city, auto = false, size = "l" }: { forecast: Forecast; city: string; auto?: boolean; size?: "m" | "l" }) {
  const hours = forecastHours(forecast);
  if (size === "m") {
    const { current, daily } = forecast;
    const { icon: Condition, text } = describe(current.code, current.day);
    const sky = !current.day ? "night" : current.code > 48 ? "rain" : current.code >= 3 ? "cloudy" : "clear";
    return (
      <div className="desktop-weather desktop-weather--medium" data-sky={sky}>
        <div className="desktop-weather__summary">
          <button type="button" className="pressable" onClick={() => openTool("weather")} aria-label={t("Wetter")}>
            <Condition size={29} weight="fill" />
          </button>
          <strong>{formatTemp(current.temp)}</strong>
          <div>
            <b dir="auto" title={city}>{city}</b>
            <div className="desktop-card__sub" title={text}>{text}{daily[0] && ` · ${formatTemp(daily[0].min)}…${formatTemp(daily[0].max)}`}</div>
          </div>
        </div>
        {hours.length ? <Hours hours={hours} /> : <WeatherDays daily={daily} />}
      </div>
    );
  }
  const low = Math.min(...hours.map((hour) => hour.temp));
  const span = Math.max(...hours.map((hour) => hour.temp)) - low;
  const points = hours.map(({ temp }, i) => ({ x: (i + .5) * 300 / hours.length, y: span ? 21 - 17 * (temp - low) / span : 12 }));
  return (
    <div className="desktop-weather__detail">
      <Now name={city} data={forecast} auto={auto} glass onChangePlace={() => void requestDesktopWidgetAction({ kind: "settings" }).catch(console.error)} />
      <div className="desktop-weather__outlook">
        <Hours hours={hours} />
        {points.length > 1 && <svg className="desktop-weather__curve" aria-hidden="true" viewBox="0 0 300 25" preserveAspectRatio="none">
          <polyline points={points.map(({ x, y }) => `${x},${y}`).join(" ")} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
          {points.map(({ x, y }) => <circle key={x} cx={x} cy={y} r="2.4" fill="currentColor" />)}
        </svg>}
        <Week data={forecast} />
      </div>
    </div>
  );
}

function WeatherDays({ daily }: { daily: Forecast["daily"] }) {
  const dayName = new Intl.DateTimeFormat(locale(), { weekday: "short" });
  return (
    <div className="desktop-weather__days">
      {daily.slice(1, 4).map(({ date, code, max, min }) => {
        const { icon: DayIcon, text } = describe(code);
        return (
          <div key={date} title={text}>
            <b>{dayName.format(new Date(`${date}T12:00:00`))}</b><DayIcon size={15} weight="fill" />
            <span>{formatTemp(max)} <small>{formatTemp(min)}</small></span>
          </div>
        );
      })}
    </div>
  );
}

function WeatherCard({ options: { size, title, weather } }: CardProps) {
  const main = settings.use().weather;
  const place = weather ?? main;
  const forecast = useDesktopForecast(weather);
  const heading = <Heading compact={size === "s"} label={title || place?.name || t("Wetter")} actionLabel={t("Wetter")} icon={CloudSun} tool="weather" />;
  if (!forecast || forecast === "error") {
    return (
      <>
        {heading}
        <EmptyCard>{!place ? t("Lege zuerst deinen Ort unter Wetter fest") : forecast === "error" ? t("Abruf fehlgeschlagen") : t("Wird geladen …")}</EmptyCard>
      </>
    );
  }
  if (size !== "s") return <WeatherBody forecast={forecast} size={size} city={[place?.name, title].filter(Boolean).join(" · ")} auto={!weather && !!main?.auto} />;
  const { current, daily } = forecast;
  const { icon: Condition, text } = describe(current.code, current.day);
  const sky = !current.day ? "night" : current.code > 48 ? "rain" : current.code >= 3 ? "cloudy" : "clear";
  return (
    <div className="desktop-weather" data-sky={sky}>
      {heading}
      <div className="desktop-weather__current">
        <strong>{formatTemp(current.temp)}</strong>
        <Condition size={30} weight="fill" />
      </div>
      <div>
        <div className="desktop-card__sub" title={text}>{text}</div>
        {daily[0] && <span className="desktop-card__sub">{formatTemp(daily[0].max)} / {formatTemp(daily[0].min)}</span>}
      </div>
    </div>
  );
}

function Playback({ track, paused }: { track: NowPlaying; paused: boolean }) {
  useSecondTick(!paused && track.isPlaying && track.duration > 0);
  const [scrub, setScrub] = useState<number | null>(null);
  const held = useRef(false);
  const progress = playedShare(track);
  if (progress == null) return null;
  const { duration, canSeek, appId, title } = track;
  const pos = scrub ?? livePosition(track);
  const elapsed = playbackTime(pos, duration);
  const seek = (position: number) => {
    void requestDesktopWidgetAction({ kind: "seek", position, appId, title }).catch(() => {});
  };
  const cancel = () => {
    held.current = false;
    setScrub(null);
  };
  return (
    <div className="desktop-music__timeline tabular" dir="ltr">
      <span>{elapsed}</span>
      <div className="desktop-music__seek" data-seekable={canSeek || undefined} data-held={scrub !== null || undefined}>
        <div aria-hidden="true"><div style={{ transform: `translateX(${((scrub === null ? progress : scrub / duration) - 1) * 100}%)` }} /></div>
        <input type="range" min="0" max={duration} step="0.1" value={pos} disabled={!canSeek}
          title={elapsed} aria-label={t("Fortschrittsbalken")} aria-valuetext={elapsed}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            held.current = true;
          }}
          onChange={(e) => {
            if (held.current) setScrub(e.currentTarget.valueAsNumber);
            else seek(e.currentTarget.valueAsNumber);
          }}
          onPointerUp={(e) => {
            if (held.current) seek(e.currentTarget.valueAsNumber);
            cancel();
          }}
          onPointerCancel={cancel} onLostPointerCapture={cancel} />
      </div>
      <span>{playbackTime(duration, duration)}</span>
    </div>
  );
}

function MusicCard({ options, paused }: CardProps) {
  const track = desktopWidgetMedia.use();
  const lyric = useLyricLine(paused ? null : track, options.lyrics);
  return <MusicFace title={options.title} track={track} lyric={lyric} paused={paused} />;
}

function MusicFace({ title, track, lyric, paused }: {
  title: string; track: NowPlaying | null; lyric: string | null; paused: boolean;
}) {
  const action = (action: "previous" | "toggle" | "next") => {
    void requestDesktopWidgetAction({ kind: "media", action }).catch(() => {});
  };
  const accent = track?.accent;
  const style = accent && /^#[\da-f]{6}$/i.test(accent) ? { "--desktop-song-accent": accent } as CSSProperties : undefined;
  const key = track && `${track.appId}:${track.title}`;
  return (
    <div className="desktop-music" style={style}>
      <div className="desktop-music__body">
        <button type="button" className="desktop-music__art pressable pressable-wide" aria-label={title || t("Wiedergabe")} onClick={() => openTool("media")}>
          <AnimatePresence initial={false}>
            {track?.artwork ? (
              <motion.img key={key} initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={artwork.enter}
                exit={{ opacity: 0, transition: artwork.exit }} src={track.artwork} alt="" draggable={false} />
            ) : <MusicNote size={33} weight="fill" />}
          </AnimatePresence>
          {title && <span>{title}</span>}
        </button>
        <div className="desktop-music__content">
          <strong dir="auto" title={track?.title}>{track?.title || t("Gerade läuft nichts")}</strong>
          {track?.artist && <span className="desktop-card__sub" dir="auto" title={track.artist}>{track.artist}</span>}
          {lyric && <motion.div className="desktop-music__lyric" dir="auto" key={lyric} initial={{ opacity: 0, y: 3 }}
            animate={{ opacity: 1, y: 0 }} transition={{ ...springs.snappy, opacity: fade }} title={lyric}>{lyric}</motion.div>}
          <div className="desktop-music__controls">
            {track ? <>
              <IconButton icon={SkipBack} label={t("Vorheriger Titel")} onClick={() => action("previous")} />
              <IconButton className="desktop-music__play" icon={track.isPlaying ? Pause : Play} label={t(track.isPlaying ? "Pause" : "Abspielen")}
                onClick={() => action("toggle")} />
              <IconButton icon={SkipForward} label={t("Nächster Titel")} onClick={() => action("next")} />
            </> : <IconButton className="desktop-music__play" icon={Play} label={t("Wiedergabe")} onClick={() => openTool("media")} />}
          </div>
        </div>
      </div>
      {track && <Playback key={key} track={track} paused={paused} />}
    </div>
  );
}

function Gauge({ label, value, color }: { label: string; value: number | null; color: string }) {
  const valid = value !== null && Number.isFinite(value);
  const percent = valid ? Math.max(0, Math.min(100, value)) : 0;
  return (
    <div className="desktop-system__gauge" style={{ "--desktop-gauge-fill": `${percent}%`, "--desktop-gauge-color": color } as CSSProperties}>
      <div className="desktop-system__ring"><b>{valid ? `${Math.round(percent)}%` : "—"}</b></div>
      <span>{label}</span>
    </div>
  );
}

function SystemCard({ options, paused }: CardProps) {
  const { stats, net, battery, tick, history } = system.use();
  const drive = barDisks(desktopWidgetDisks.use(), "system")[0];
  return <SystemFace options={options} paused={paused} tick={tick} net={net} history={history}
    cpu={stats?.cpu ?? null} ram={stats?.memTotal ? 100 * stats.memUsed / stats.memTotal : null}
    gpu={stats?.gpu ?? null} battery={battery?.percent ?? null}
    drive={drive ? { letter: drive.letter, low: lowSpace(drive), percent: drive.total ? 100 * usedShare(drive) : null } : null} />;
}

function SystemFace({ options: { title, metrics, size }, paused, cpu, ram, gpu, battery, drive, net, tick, history }: {
  options: WidgetOptions; paused: boolean; cpu: number | null; ram: number | null; gpu: number | null;
  battery: number | null; drive: { letter: string; low: boolean; percent: number | null } | null;
  net: SystemState["net"]; tick: SystemState["tick"]; history: Pick<SystemState["history"], "cpu" | "mem" | "gpu" | "down" | "up">;
}) {
  const network = metrics.includes("network");
  const selected = [
    { id: "cpu", label: "CPU", value: cpu, color: "var(--color-green)", samples: history.cpu },
    { id: "ram", label: "RAM", value: ram, color: "var(--color-link)", samples: history.mem },
    { id: "gpu", label: "GPU", value: gpu, color: "var(--desktop-gpu)", samples: history.gpu },
    { id: "disk", label: drive?.letter ?? t("Datenträger"), value: drive?.percent ?? null,
      color: drive?.low ? "var(--color-red)" : "var(--color-orange)" },
    { id: "battery", label: t("Akku"), value: battery, color: battery != null && battery <= 20 ? "var(--color-red)" : "var(--color-green)" },
  ].filter((gauge) => metrics.includes(gauge.id));
  const available = selected.filter(({ value }) => value !== null);
  const gauges = available.length ? available : selected;
  const chart = size === "l" && !paused;
  return (
    <>
      <Heading label={title || t("Hardware")} icon={Cpu} tool="system" />
      {gauges.length > 0 && <div className="desktop-system__gauges">
        {gauges.map((gauge) => <Gauge key={gauge.id} {...gauge} />)}
      </div>}
      {chart && gauges.map(({ id, label, samples, color }) => samples?.some(Number.isFinite) && (
        <div key={id} className="desktop-system__trend">
          <b>{label}</b><Trend values={samples} max={100} color={color} tick={tick} area />
        </div>
      ))}
      {network && (chart || !gauges.length) && !paused && <div className="desktop-system__trend">
        <b>{t("Netzwerk")}</b>
        <Trend values={history.down} second={history.up} tick={tick} max={niceMax([...history.down, ...history.up])}
          color="var(--color-link)" secondColor="var(--color-green)" area />
      </div>}
      {network && <div className="desktop-system__net" aria-label={t("Netzwerk")}>
        <span><ArrowDown size={12} />{net ? compactRate(net.down) + "/s" : "—"}</span>
        <span><ArrowUp size={12} />{net ? compactRate(net.up) + "/s" : "—"}</span>
      </div>}
    </>
  );
}

function NotesCard({ instance, options: { title, noteSize, noteColor } }: CardProps) {
  const [editing, setEditing] = useState(false);
  const state = notes.use();
  const attached = widgetNote(state, instance);
  const saved = attached?.body ?? "";
  const [draft, setDraft] = useState<{ value: string; expected: string } | null>(null);
  const [failed, setFailed] = useState(false);
  const busy = useRef(false);
  const dirty = !!draft && draft.value !== draft.expected;
  useEffect(() => {
    if (draft?.value === saved) {
      setDraft(null);
      setFailed(false);
    }
  }, [draft?.value, saved]);

  const save = (replace = false) => {
    if (!draft || !dirty || busy.current || (failed && !replace)) return;
    const edit = draft;
    const expected = replace ? saved : edit.expected;
    busy.current = true;
    setFailed(false);
    void requestDesktopWidgetAction({ kind: "note", value: edit.value, expected }).then(() => {
      setDraft((current) => current?.expected === edit.expected ? { ...current, expected: edit.value } : current);
    }, () => setFailed(true)).finally(() => { busy.current = false; });
  };

  // Commit after a pause in typing as well as on blur. A draft remains local if its source changed.
  useEffect(() => {
    if (!dirty || failed) return;
    const timer = window.setTimeout(save, 600);
    return () => window.clearTimeout(timer);
  }, [draft, failed]);

  return (
    <div className="desktop-notes" data-color={noteColor}>
      <Heading label={title || attached?.title || t("Notiz")} icon={NotePencil} tool="notes" />
      {editing ? <textarea autoFocus className="desktop-notes__input" style={{ fontSize: noteSize }} aria-label={title || attached?.title || t("Notiz")} placeholder={t("Schnelle Notiz …")} dir="auto" maxLength={Math.max(saved.length, remainingBodyLimit(state, attached?.id ?? null))}
        value={draft?.value ?? saved}
        onChange={(e) => {
          const value = e.currentTarget.value;
          setDraft((current) => ({ value, expected: current?.expected ?? saved }));
        }}
        onBlur={() => { setEditing(false); save(); }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            save();
          }
        }}
      /> : <NotePage text={draft?.value ?? saved} size={noteSize} onEdit={() => setEditing(true)} />}
      {failed && <footer className="desktop-notes__status">
        <span role="status">{t("Nicht gespeichert")}</span>
        <button className="pressable" type="button" onClick={() => save(true)}>{t("Speichern")}</button>
      </footer>}
    </div>
  );
}

function NotePage({ text, size, onEdit }: { text: string; size: number; onEdit?: () => void }) {
  const line = text.indexOf("\n");
  return (
    <button type="button" className="desktop-notes__input" style={{ fontSize: size }} dir="auto" onClick={onEdit}>
      {text ? <>
        <strong>{line < 0 ? text : text.slice(0, line)}</strong>
        {line >= 0 && <span className="desktop-notes__body">{text.slice(line + 1)}</span>}
      </> : <span><NotePencil size={18} />{t("Zum Schreiben klicken")}</span>}
    </button>
  );
}

const BUILT_IN = COLLECTION.filter(({ id }) => THUMBS[id]);

function PhotosCard({ options, paused }: CardProps) {
  const { source, folder } = settings.use().wallpapers;
  const album = options.folder || (source === "folder" ? folder : null);
  return <PhotoSlides key={album ?? "crest"} folder={album} title={options.title || t("Fotos")} interval={options.interval} paused={paused} />;
}

function PhotoSlides({ folder, title, interval, paused }: { folder: string | null; title: string; interval: number; paused: boolean }) {
  const [paths, setPaths] = useState<string[] | null>(null);
  const [selected, select] = useState(0);
  const [preview, setPreview] = useState<{ path: string; url: string | null } | null>(null);
  useEffect(() => {
    if (folder === null || paused) return;
    let active = true;
    const read = () => {
      if (!folder) return setPaths([]);
      void wallpapers.list("folder", folder).then(
        (files) => { if (active) setPaths(files); },
        () => { if (active) setPaths([]); },
      );
    };
    read();
    const id = window.setInterval(read, 60_000);
    return () => { active = false; window.clearInterval(id); };
  }, [folder, paused]);

  const length = folder === null ? BUILT_IN.length : paths?.length ?? 0;
  const index = length ? selected % length : 0;
  const file = folder !== null ? paths?.[index] : undefined;
  const builtin = folder === null ? BUILT_IN[index] : undefined;
  const source = builtin ? "crest:" + builtin.id : file;
  const pending = useRef(Promise.resolve());
  useEffect(() => {
    if (!source || paused || source === preview?.path) return;
    let active = true;
    // Decode one photo at a time. Skip intermediate requests when scrubbing.
    pending.current = pending.current.then(async () => {
      if (!active) return;
      const url = await filePreview(source).catch(() => null) ?? (builtin ? THUMBS[builtin.id] : null);
      if (url && active) {
        const image = new Image();
        image.src = url;
        await image.decode().catch(() => {});
      }
      if (active) setPreview({ path: source, url });
    });
    return () => { active = false; };
  }, [source, paused, preview?.path]);
  useEffect(() => {
    if (length < 2 || interval <= 0 || paused) return;
    const id = window.setTimeout(() => select((n) => (n + 1) % length), interval * 1000);
    return () => window.clearTimeout(id);
  }, [index, length, interval, paused]);

  // Keep the previous photo in view while the next thumbnail is decoded.
  const url = source ? preview?.url : null;
  const alt = builtin?.author ?? (file ? baseName(file) : title);
  const step = (by: 1 | -1) => select((n) => (n % length + by + length) % length);
  return (
    <div className="desktop-photos" data-photo={!!url || undefined}>
      <AnimatePresence initial={false}>
        {url && <motion.img className="desktop-photos__image" key={preview?.path} src={url} alt={alt} draggable={false}
          initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={artwork.enter} exit={{ opacity: 0, transition: artwork.exit }} />}
      </AnimatePresence>
      <Heading label={title} icon={ImageSquare} tool="wallpapers" />
      {!url && <EmptyCard>{
        (!length && (folder === null || paths !== null)) ? t("Keine Bilder in diesem Ordner") :
          (file && preview?.path === file) ? t("Nichts gefunden") : t("Wird geladen …")
      }</EmptyCard>}
      {length > 1 && <footer className="desktop-photos__controls">
        <IconButton label={t("Zurück")} icon={CaretLeft} onClick={() => step(-1)} />
        <span aria-hidden="true">{index + 1} / {length}</span>
        <IconButton label={t("Weiter")} icon={CaretRight} onClick={() => step(1)} />
      </footer>}
    </div>
  );
}

function RemindersCard({ options, paused }: CardProps) {
  return <Suspense fallback={null}><DesktopReminders title={options.title} paused={paused} /></Suspense>;
}

// The gallery keeps the live layouts, with inert example content and no active sources.
export function CardSample({ kind, options }: {
  kind: Exclude<CardId, "weather" | "photos">; options: WidgetOptions;
}) {
  const now = Date.now();
  switch (kind) {
    case "clock":
      return <ClockFace options={options} now={now} zones={["Asia/Tokyo", "Europe/London", "America/New_York"]} />;
    case "calendar": {
      const events = [t("Besprechung"), sampleTodo().text, sampleNote()].map((title, i) => {
        const start = now + (i * 90 + 15) * 60_000;
        return { id: String(i), title, start, end: start + 1_800_000, allDay: false, calendar: String(i) };
      });
      return <CalendarFace options={options} now={now} events={events}
        colors={new Map(["#ff9f0a", "#419cff", "#30d158"].map((color, i) => [String(i), color]))} />;
    }
    case "music":
      return <MusicFace title={options.title} paused track={{ ...SAMPLE_TRACK, title: "Neon Harbour", accent: "#c44c9e", updatedAt: performance.now() }} lyric={null} />;
    case "system": {
      const feed = sampleFeed(settings.get().closed.readings);
      const cpu = feed.spark!.map(Number);
      const { down, up } = feed.netSpark!;
      const history = { cpu, mem: cpu.map((x) => 59 + x * .3), gpu: cpu.slice().reverse(), down: down.map(Number), up: up.map(Number) };
      return <SystemFace options={options} paused={false} tick={0} cpu={35} ram={67} gpu={43} battery={76} history={history}
        drive={{ letter: "C:", low: false, percent: 52 }} net={{ down: 2_400_000, up: 180_000 }} />;
    }
    case "notes":
      return <div className="desktop-notes" data-color={options.noteColor}>
        <Heading label={options.title || t("Notiz")} icon={NotePencil} tool="notes" />
        <NotePage text={sampleNote() + "\n" + sampleTodo().text} size={options.noteSize} />
      </div>;
    case "reminders": {
      const tasks = [t("Besprechung"), sampleTodo().text, sampleNote()].map((text, i) => ({
        id: String(i), projectId: "sample", text, done: false, starred: false, color: null, due: now + (i - .5) * 3_600_000,
        alertAt: null, createdAt: now, doneAt: null,
      }));
      return <Suspense fallback={null}><DesktopReminders title={options.title} sample={tasks} /></Suspense>;
    }
  }
}

const cards = {
  calendar: CalendarCard, reminders: RemindersCard,
  clock: ClockCard, weather: WeatherCard, music: MusicCard,
  system: SystemCard, notes: NotesCard, photos: PhotosCard,
};

export function DesktopWidgetCard({ id, instance, paused = false }: { id: CardId; instance: string; paused?: boolean }) {
  const options = useWidgetOptions(instance);
  const Card = cards[id];
  return (
    <div className="desktop-card" data-desktop-card={id} data-size={options.size} data-paused={paused || undefined}>
      <Card options={options} instance={instance} paused={paused} />
    </div>
  );
}
