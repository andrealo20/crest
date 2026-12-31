import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { popover } from "../../design/motion";
import { t } from "../../i18n";
import "./removeWidget.css";

const CONFIRM_MS = 3000;

/** Ordinary widgets keep their settings. Dissolving a folder also discards its arrangement. */
export function RemoveWidgetButton({ folder, remove, className, children }: {
  folder: boolean; remove: () => void; className: string; children: ReactNode;
}) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const label = folder ? t("Sammelordner auflösen") : t("Widget entfernen");
  return <>
    <button type="button" className={className} aria-label={label}
      aria-haspopup={folder ? "dialog" : undefined} aria-expanded={folder ? !!anchor : undefined}
      onKeyDown={(e) => { if (e.repeat && e.key === "Enter") e.preventDefault(); }}
      onClick={(e) => {
        if (!folder) return remove();
        setAnchor(e.currentTarget.getBoundingClientRect());
      }}>
      {children}
    </button>
    <AnimatePresence>
      {anchor && <DissolvePrompt anchor={anchor} close={(confirmed) => {
        setAnchor(null);
        if (confirmed) remove();
      }} />}
    </AnimatePresence>
  </>;
}

function DissolvePrompt({ anchor, close }: { anchor: DOMRect; close: (confirmed: boolean) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const progress = useRef<HTMLDivElement>(null);
  const timer = useRef<number>(0);
  const deadline = useRef(0);
  const reduced = useReducedMotion();
  const width = Math.min(166, innerWidth - 26);
  const center = anchor.left + anchor.width / 2;
  const left = Math.max(13, Math.min(center - width / 2, innerWidth - width - 13));
  const above = anchor.top >= 108 || anchor.top > innerHeight - anchor.bottom;
  const style: CSSProperties & { "--tip": string } = {
    width, left, "--tip": Math.max(16, Math.min(width - 16, center - left)) + "px",
    ...(above ? { bottom: innerHeight - anchor.top + 8 } : { top: anchor.bottom + 8 }),
  };

  function finish(confirm = false) {
    if (deadline.current < 0) return;
    const accepted = confirm && (deadline.current === 0 || performance.now() < deadline.current);
    deadline.current = -1;
    window.clearTimeout(timer.current);
    close(accepted);
  }
  function startCountdown() {
    if (deadline.current !== 0 || !progress.current) return;
    deadline.current = performance.now() + CONFIRM_MS;
    progress.current.animate([{ transform: "scaleX(1)" }, { transform: "scaleX(0)" }],
      { duration: CONFIRM_MS, easing: "linear", fill: "forwards" });
    timer.current = window.setTimeout(() => finish(), CONFIRM_MS);
  }
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    const cancel = () => finish();
    window.addEventListener("blur", cancel);
    window.addEventListener("resize", cancel);
    return () => {
      window.clearTimeout(timer.current);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("resize", cancel);
      node.close();
    };
  }, []);
  return (
    <dialog ref={dialog} className="dw-confirm" data-no-drag aria-label={t("Ordner auflösen?")}
      onCancel={(e) => { e.preventDefault(); finish(); }}
      onKeyDown={(e) => {
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(); }
        if (e.repeat && e.key === "Enter") e.preventDefault();
      }}
      onPointerDown={(e) => { if (e.target === e.currentTarget) finish(); }}>
      <motion.div className="dw-confirm-bubble" style={style} data-above={above}
        initial={{ opacity: 0, scale: reduced ? 1 : .95 }}
        animate={{ opacity: 1, scale: 1, transition: popover.enter }}
        exit={{ opacity: 0, scale: reduced ? 1 : .97, transition: popover.exit }}
        onAnimationComplete={startCountdown}>
        <strong>{t("Ordner auflösen?")}</strong>
        <div className="dw-confirm-actions">
          <button type="button" className="pressable" autoFocus onClick={() => finish()}>{t("Nein")}</button>
          <button type="button" className="pressable" onClick={() => finish(true)}>{t("Ja")}</button>
        </div>
        <div className="dw-confirm-track" aria-hidden><div ref={progress} /></div>
      </motion.div>
    </dialog>
  );
}
