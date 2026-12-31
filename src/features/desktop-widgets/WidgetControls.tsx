import { useRef, useState } from "react";
import { GearSix, X } from "../../ui/iconset";
import { requestDesktopWidgetAction as send } from "./bridge";
import { t } from "../../i18n";

export function WidgetControls() {
  const menu = useRef<HTMLDivElement>(null);
  const [closing, setClosing] = useState(false);
  const remove = () => {
    if (closing) return;
    setClosing(true);
    const frame = menu.current?.closest(".desktop-widget-frame");
    const transition = matchMedia("(prefers-reduced-motion: reduce)").matches ? undefined :
      frame?.animate([{ opacity: 1, transform: "scale(1)" }, { opacity: 0, transform: "scale(.93)" }],
        { duration: 150, fill: "forwards", easing: "ease-in" });
    void Promise.resolve(transition?.finished).then(() => send({ kind: "remove" })).catch(() => {
      transition?.cancel();
      setClosing(false);
    });
  };
  return (
    <div ref={menu} className="dw-tools" data-no-drag>
      <button className="pressable" onClick={() => void send({ kind: "settings" }).catch(console.error)} aria-label={t("Widget-Einstellungen")}>
        <GearSix size={15} weight="bold" />
      </button>
      <button className="pressable" onClick={remove} aria-label={t("Widget entfernen")}><X size={13} weight="bold" /></button>
    </div>
  );
}
