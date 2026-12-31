import { useMemo, type CSSProperties } from "react";
import { AnimatePresence, motion } from "motion/react";
import { fade } from "../../design/motion";
import { t } from "../../i18n";
import { viewMetrics } from "../../notch/viewZoom";
import { settings } from "../../settings/store";
import { CloudSun, ImageSquare, Sun } from "../../ui/iconset";
import { THUMBS } from "../wallpapers/thumbs";
import { sampleFeed } from "../taskbar/sampleFeed";
import { plusPanelRim } from "../taskbar/glassPlus";
import { CardSample, WeatherBody } from "./cards";
import { FolderSample } from "./Folder";
import { SshSample } from "./ssh";
import { desktopPrefs, type WidgetId, type WidgetOptions } from "./store";
import "./samples.css";

type Sample = { kind: WidgetId; options: WidgetOptions };
const snapshots = [
  THUMBS["andrei-castanha-qTZr2TEUNBo"], THUMBS["alexander-lunyov-Qx6dv2tcceU"], THUMBS["johny-goerend-Oz2ZQ2j8We8"],
];

/** Render the cards at desktop resolution. Inert keeps buttons in a real card out of the tab order. */
export function WidgetSample({ kind, options, large }: Sample & { large?: boolean }) {
  const size = kind === "folder" && options.collapsed ? "s" : options.size;
  const wide = kind === "weather" && size === "l";
  const scale = large ? { s: 0.9, m: 0.9, l: 0.68 } : { s: 0.6, m: 0.46, l: 0.3 };
  const { highlight } = desktopPrefs.use();
  const { dpr } = viewMetrics.use();
  const rim = plusPanelRim(highlight, 1 / (dpr * scale[size]));
  return (
    <div aria-hidden="true" className={`dw-preview relative grid place-items-center overflow-hidden rounded-[10px] material:rounded-[16px] ${large ? "h-60" : "h-28 pointer-events-none"}`}>
      <AnimatePresence initial={false}>
        <motion.div key={size} inert data-size={size} className="dw-preview-card absolute overflow-hidden"
          style={{ width: wide ? 500 : size === "s" ? 148 : 324, height: size === "l" ? 324 : 148,
            transform: `scale(${scale[size]})`, "--dw-rim": rim?.boxShadow ?? "none" } as CSSProperties}
          initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={fade}>
          {kind === "folder" ? <FolderSample options={options} />
            : kind === "ssh" ? <SshSample title={options.title} />
            : <div className="desktop-card" data-size={size} data-desktop-card={kind}>
              {kind === "weather" ? <WeatherPreview options={options} />
                : kind === "photos" ? <PhotoSample title={options.title} />
                : <CardSample kind={kind} options={options} />}
            </div>}
        </motion.div>
      </AnimatePresence>
    </div>
  );
}

function WeatherSample({ name, size }: { name: string; size: "m" | "l" }) {
  const forecast = useMemo(() => {
    const sample = sampleFeed(settings.get().closed.readings);
    // Align the example hours with the clock, so the live view's stale-hour filter
    // doesn't discard the preview in the evening.
    const now = new Date();
    now.setMinutes(0, 0, 0);
    const dateAt = (hours: number) => {
      const date = new Date(now.getTime() + hours * 3_600_000);
      return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString();
    };
    const days = sample.weatherDays!.daily;
    return {
      current: { ...sample.weather!, humidity: 68, windDir: 110, precip: 0 },
      daily: Array.from({ length: 7 }, (_, i) => ({ ...days[i % days.length], date: dateAt(24 * i).slice(0, 10) })),
      hourly: Array.from({ length: 8 }, (_, i) => ({
        ...sample.weatherHours[i % sample.weatherHours.length], time: dateAt(i).slice(0, 16), rain: 0,
      })),
    };
  }, []);
  return <WeatherBody forecast={forecast} city={name} size={size} />;
}

function WeatherPreview({ options }: { options: WidgetOptions }) {
  const name = options.title || options.weather?.name || t("Wetter");
  if (options.size !== "s") return <WeatherSample name={name} size={options.size} />;
  return (
    <div className="desktop-weather" data-sky="clear">
      <div className="desktop-card__heading"><CloudSun size={16} /><span className="truncate">{name}</span></div>
      <div className="desktop-weather__current"><strong>24°</strong><Sun size={30} weight="fill" /></div>
      <div className="desktop-card__sub">{t("Klar")} · 26° / 17°</div>
    </div>
  );
}

function PhotoSample({ title }: { title: string }) {
  return (
    <div className="dw-album">
      <div className="desktop-card__heading">
        <ImageSquare size={19} weight="duotone" /><span className="truncate">{title || t("Fotos")}</span>
      </div>
      <div className="dw-album-stack">
        {snapshots.map((photo) => <img key={photo} src={photo} alt="" draggable={false} />)}
      </div>
    </div>
  );
}
