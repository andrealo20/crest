import { locale, t } from "../../i18n";
import { btIcon } from "../../notch/row/status";
import { STATUS_ICON } from "../../notch/row/statusIcons";
import { BatteryGlyph } from "../../ui/glyphs";
import type { PeripheralDevice } from "../peripherals/store";
import { btLow } from "../taskbar/quickPages";

const HEADER = 30;
const PERIPHERAL_ROW = 30;

/** Loading and empty states also occupy one row. */
export const peripheralsHeight = (count: number) => HEADER + PERIPHERAL_ROW * Math.max(1, count);

export function PeripheralsCard({ devices }: { devices: readonly PeripheralDevice[] | null }) {
  const label = t("Peripheriestatus");
  const percent = new Intl.NumberFormat(locale(), { style: "percent" });
  return (
    <section aria-label={label} className="shrink-0 overflow-hidden rounded-[12px] bg-fill-1 material:rounded-[16px]">
      <h2 className="mx-3 flex items-center border-b border-separator text-footnote font-semibold text-label" style={{ height: HEADER }}>{label}</h2>
      {devices?.length ? (
        <ul className="divide-y divide-separator px-3">
          {devices.map((device) => {
            const receiverOnly = device.transport === "receiver" && !device.connected;
            const category = btIcon(device.categories);
            const mic = device.categories.some((category) => /microphone/i.test(category));
            const icon = receiverOnly ? "plug" : mic ? "microphone" : category === "bluetooth" && device.transport !== "bluetooth" ? "plug" : category;
            const Icon = STATUS_ICON[icon];
            const battery = receiverOnly ? null : device.battery;
            const low = battery !== null && btLow(battery);
            return (
              <li key={device.id} className="flex items-center gap-2" style={{ height: PERIPHERAL_ROW }}>
                <Icon size={15} weight="regular" className="shrink-0 text-label-2" aria-hidden />
                <span className="min-w-0 flex-1 truncate text-footnote text-label" title={device.name}>{device.name}</span>
                {battery !== null && (
                  <span title={t("Akkustand in Prozent")} className={`tabular flex shrink-0 items-center gap-1 text-caption font-medium ${low ? "text-red" : "text-label-2"}`}>
                    <BatteryGlyph percent={battery} charging={false} tint={null} size={12} />
                    {percent.format(battery / 100)}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="flex items-center px-3 text-footnote text-label-3" style={{ height: PERIPHERAL_ROW }}>
          {devices === null ? t("Wird geladen …") : t("Keine Peripheriegeräte erkannt")}
        </p>
      )}
    </section>
  );
}
