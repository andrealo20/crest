import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { springs, fade } from "../../design/motion";
import { File, Folder, GearSix, X, type Icon } from "../../ui/iconset";
import { requestDesktopWidgetAction as send } from "./bridge";
import { t } from "../../i18n";
import { RemoveWidgetButton } from "./RemoveWidgetButton";

export type Panel = { path: string; open: (path: string) => void } | { pick: (folders: boolean) => void } | null;

export function WidgetControls({ folder, panel, show }: {
  folder: boolean; panel: Panel; show: (panel: Panel) => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const [closing, setClosing] = useState(false);
  const settings = t("Widget-Einstellungen");
  useEffect(() => {
    if (!panel) return;
    const close = () => show(null);
    const previous = document.activeElement;
    const buttons = () => Array.from(menu.current?.querySelectorAll<HTMLButtonElement>("[data-active] button") ?? []);
    const keyboard = (e: KeyboardEvent) => {
      if (e.key === "Enter" && e.repeat) {
        e.preventDefault();
        return;
      }
      if (e.key === "Escape") close();
      if (!["Tab", "ArrowDown", "ArrowUp"].includes(e.key)) return;
      const controls = buttons();
      if (!controls.length) return;
      e.preventDefault();
      const index = controls.findIndex((button) => button === document.activeElement);
      const step = e.shiftKey || e.key === "ArrowUp" ? -1 : 1;
      controls[(index + step + controls.length) % controls.length].focus({ preventScroll: true });
    };
    buttons()[0]?.focus({ preventScroll: true });
    window.addEventListener("blur", close);
    window.addEventListener("keydown", keyboard);
    return () => {
      window.removeEventListener("blur", close);
      window.removeEventListener("keydown", keyboard);
      if (previous instanceof HTMLElement && previous.isConnected && document.hasFocus()) previous.focus({ preventScroll: true });
    };
  }, [panel, show]);

  const run = (action: Parameters<typeof send>[0]) => {
    show(null);
    void send(action).catch(console.error);
  };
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
  function row(Glyph: Icon, text: string, click: () => void) {
    return (
      <button type="button" className="pressable dw-command" onClick={click}>
        <Glyph size={14} /><span>{text}</span>
      </button>
    );
  }
  const openSettings = () => run({ kind: "settings" });
  return <>
    <div className="dw-tools" data-no-drag hidden={!!panel}>
      <button className="pressable" onClick={openSettings} aria-label={settings}><GearSix size={15} weight="bold" /></button>
      <RemoveWidgetButton className="pressable" folder={folder} remove={remove}><X size={13} weight="bold" /></RemoveWidgetButton>
    </div>
    <div ref={menu} tabIndex={-1} className="dw-overlay" data-no-drag data-open={!!panel}
      onPointerDown={(e) => { if (e.target === e.currentTarget) show(null); }}>
      <AnimatePresence>
        {panel && <motion.div className="dw-popup" data-active key="popup"
          initial={{ opacity: 0, scale: 0.94 }} animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.96 }} transition={{ ...springs.pop, opacity: fade }}>
          {"pick" in panel ? <>
            {row(File, t("Dateien hinzufügen"), () => panel.pick(false))}
            {row(Folder, t("Ordner hinzufügen"), () => panel.pick(true))}
          </> : <>
            {row(Folder, t("Öffnen"), () => { show(null); panel.open(panel.path); })}
            {row(X, t("Aus Sammelordner entfernen"), () => run({ kind: "releaseItem", path: panel.path }))}
          </>}
        </motion.div>}
      </AnimatePresence>
    </div>
  </>;
}
