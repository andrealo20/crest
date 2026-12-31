// The lowest reported battery in the closed island and the face of the taskbar's Bluetooth battery widget.

import type { ReactNode } from "react";
import { AnimatePresence, motion } from "motion/react";
import { fade } from "../../../design/motion";
import { btLow, type BtDevice } from "../../../features/taskbar/quickPages";
import { lowestPeripheralBattery, type PeripheralDevice } from "../../../features/peripherals/model";
import { usePeripherals } from "../../../features/peripherals/store";
import { t } from "../../../i18n";
import { measureTabularInPage } from "../measure";
import { btIcon } from "../status";
import { STATUS_ICON } from "../statusIcons";

/** What the label over the widget and a screen reader say: each device's name and battery. */
export const btSpoken = (list: BtDevice[]) => list.map((d) => t("{n} · {p} %", { n: d.name, p: d.battery ?? 0 })).join(", ");

const ICON = 16, GAP = 4;
/** Fixed: a battery going from 9 to 10 % moves nothing. */
export const btLowestWidth = () => ICON + GAP + measureTabularInPage("100%");

/** The lowest device's icon and battery, red at 20 % or less; another device becoming the lowest fades over it in the same cell. */
export function BtLowest({ device: d }: { device: BtDevice & { transport?: PeripheralDevice["transport"] } }) {
  const kind = btIcon(d.categories);
  const wired = d.transport === "usb" || d.transport === "receiver";
  const Icon = STATUS_ICON[kind === "bluetooth" && wired ? (d.categories.includes("Audio.Microphone") ? "microphone" : "plug") : kind];
  const p = d.battery;
  if (p === null) return null;
  return (
    <span className="grid shrink-0" style={{ width: btLowestWidth() }} role="img" aria-label={btSpoken([d])}>
      <AnimatePresence initial={false}>
        <motion.span
          key={d.id}
          className={`col-start-1 row-start-1 flex items-center ${btLow(p) ? "text-red" : "text-label"}`}
          style={{ gap: GAP }}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1, transition: fade }}
          exit={{ opacity: 0, transition: fade }}
          aria-hidden
        >
          <Icon size={ICON} weight="regular" className="shrink-0" />
          <span className="tabular text-left text-footnote font-medium" style={{ width: measureTabularInPage("100%") }}>
            {p}%
          </span>
        </motion.span>
      </AnimatePresence>
    </span>
  );
}

/** The lowest battery in the row or the column, its width and how it draws, while `on` (Windows only); null without a device that reports one. */
export function useBtPart(on: boolean): { width: number; draw: () => ReactNode } | null {
  const lowest = lowestPeripheralBattery(usePeripherals(on, false) ?? []);
  return lowest ? { width: btLowestWidth(), draw: () => <BtLowest device={lowest} /> } : null;
}
