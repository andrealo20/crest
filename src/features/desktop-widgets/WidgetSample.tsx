import { type CSSProperties } from "react";
import { AnimatePresence, motion } from "motion/react";
import { fade } from "../../design/motion";
import { viewMetrics } from "../../notch/viewZoom";
import { plusPanelRim } from "../taskbar/glassPlus";
import { CardSample } from "./cards";
import { desktopPrefs, type WidgetId, type WidgetOptions } from "./store";
import "./samples.css";

type Sample = { kind: WidgetId; options: WidgetOptions };
/** Render the cards at desktop resolution. Inert keeps buttons in a real card out of the tab order. */
export function WidgetSample({ kind, options, large }: Sample & { large?: boolean }) {
  const size = options.size;
  const scale = large ? { s: 0.9, m: 0.9, l: 0.68 } : { s: 0.6, m: 0.46, l: 0.3 };
  const { highlight } = desktopPrefs.use();
  const { dpr } = viewMetrics.use();
  const rim = plusPanelRim(highlight, 1 / (dpr * scale[size]));
  return (
    <div aria-hidden="true" className={`dw-preview relative grid place-items-center overflow-hidden rounded-[10px] material:rounded-[16px] ${large ? "h-60" : "h-28 pointer-events-none"}`}>
      <AnimatePresence initial={false}>
        <motion.div key={size} inert data-size={size} className="dw-preview-card absolute overflow-hidden"
          style={{ width: size === "s" ? 148 : 324, height: size === "l" ? 324 : 148,
            transform: `scale(${scale[size]})`, "--dw-rim": rim?.boxShadow ?? "none" } as CSSProperties}
          initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={fade}>
          <div className="desktop-card" data-size={size} data-desktop-card={kind}>
            <CardSample options={options} />
          </div>
        </motion.div>
      </AnimatePresence>
    </div>
  );
}
