import { useMemo } from "react";
import { AnimatePresence, motion } from "motion/react";
import { locale, t } from "../../i18n";
import { useMinuteTick } from "../../notch/row/parts/Clock";
import { settings } from "../../settings/store";
import { Moon, Sun } from "../../ui/iconset";
import { clocks } from "../clocks/store";
import { cityName, formatClock, isDay, isZone, localZone, wallTime } from "../clocks/zones";
import { useSecondTick } from "../timer/store";
import { requestDesktopWidgetAction } from "./bridge";
import { useWidgetOptions, type WidgetId, type WidgetOptions } from "./store";
import "./cards.css";

interface CardProps {
  options: WidgetOptions;
  instance: string;
  paused: boolean;
}

function openTool(tool: string) {
  void requestDesktopWidgetAction({ kind: "openTool", tool }).catch(() => {});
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

export function CardSample({ options }: { options: WidgetOptions }) {
  return <ClockFace options={options} now={Date.now()} zones={["Asia/Tokyo", "Europe/London", "America/New_York"]} />;
}

const cards = { clock: ClockCard };

export function DesktopWidgetCard({ id, instance, paused = false }: { id: WidgetId; instance: string; paused?: boolean }) {
  const options = useWidgetOptions(instance);
  const Card = cards[id];
  return (
    <div className="desktop-card" data-desktop-card={id} data-size={options.size} data-paused={paused || undefined}>
      <Card options={options} instance={instance} paused={paused} />
    </div>
  );
}
