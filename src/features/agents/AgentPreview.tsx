import { invoke } from "@tauri-apps/api/core";
import { animate, AnimatePresence, motion, useIsPresent, useMotionValue, usePresence, useReducedMotion, useSpring, useTransform } from "motion/react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { content, springs } from "../../design/motion";
import { t } from "../../i18n";
import { across, uprightCss, type Edge } from "../../notch/edge";
import { noticeHover } from "../../notch/useNotchState";
import { viewZoom } from "../../notch/viewZoom";
import { isNative } from "../../platform/native";
import { BrandLogo } from "../../ui/brands";
import { MENU_ROW_CLASS } from "../../ui/menu";
import type { PreviewSession, SessionSignal } from "./activity";
import { openAgentFromBadge, useAgentActivityBadges, type ActivityBadge } from "./activity-store";
import { agentPreview, dismissAgentPreview, enterPreview, leaveAgent, type PreviewAnchor } from "./preview-hover";
import { agentLogo, AGENT_NAMES } from "./sessions";

const signals = {
  working: ["Arbeitet", "bg-green"], approval: ["Genehmigung nötig", "bg-orange"],
  input: ["Eingabe nötig", "bg-orange"], attention: ["Braucht dich", "bg-orange"],
  failed: ["Fehlgeschlagen", "bg-red"],
  stopped: ["Angehalten", "bg-label-3"], completed: ["Fertig", "bg-green"], idle: ["Leerlauf", "bg-label-3"],
} as const satisfies Record<SessionSignal, readonly [string, string]>;

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  const minutes = Math.floor(seconds / 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  return <span dir="ltr" className="tabular text-caption text-label-2">
    {minutes >= 60 && Math.floor(minutes / 60) + ":"}{pad(minutes % 60)}:{pad(seconds % 60)}
  </span>;
}

const JOIN = 6;
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max));

/** Work in the island's frame. The surface grows away from the edge, even on a vertical dock. */
function place(button: HTMLElement, edge: Edge, span: number, depth: number) {
  const zoom = viewZoom();
  const rect = button.getBoundingClientRect();
  const island = button.closest("[data-notch-shape]")?.getBoundingClientRect() ?? rect;
  const side = across(edge);
  const origin = (side ? island.top : island.left) / zoom;
  const length = (side ? island.height : island.width) / zoom;
  const centre = (side ? rect.top + rect.height / 2 : rect.left + rect.width / 2) / zoom - origin;
  const room = (side ? innerHeight : innerWidth) / zoom;
  // Keep the ends tucked inside a wide island. A narrow one can overhang on either side.
  const inset = Math.min(8, (length - span) / 2);
  const aligned = clamp(centre - span / 2, inset, length - inset - span);
  const start = clamp(aligned, -origin, room - origin - span);
  const margin = Math.min(length / 2, (side ? island.width : island.height) / (2 * zoom) + 8);
  const anchor = clamp(centre, margin, length - margin);
  // A floating capsule can be dragged down to the bottom of the screen.
  const above = edge === "top" && innerHeight - island.bottom < (depth + JOIN) * zoom && island.top > innerHeight - island.bottom;
  return { start, anchor, above };
}

/** Like the chat bubble's Bézier bridge, but the neck stays joined when the drop opens into a list.
 * Clip the fill and its contents as one surface. Always meet the island and the capsule tangentially. */
function dropClip(span: number, depth: number, anchor: number, phase: number) {
  if (phase <= 0) return "inset(100%)";
  // Start with a small bulge. Ease the width to rest before the spring's slight vertical overshoot.
  const p = Math.min(phase, 1);
  const spread = p * p * (3 - 2 * p);
  const margin = Math.min(40, span / 2);
  const root = clamp(anchor, margin, span - margin);
  const left = (root - 12) * (1 - spread);
  const right = span - (span - root - 12) * (1 - spread);
  const top = 1 + JOIN * p;
  const bottom = top + depth * phase;
  const room = Math.min(root - left, right - root);
  const r = Math.min(20, room * 0.55, (bottom - top) / 2);
  const shoulder = Math.min(28, room);
  const base = Math.min(24, room - r);
  const waist = base * 0.56;
  const mid = (top + 1) / 2;
  const bend = (top - 1) / 4;
  const arc = `A ${r} ${r} 0 0 1`;
  const path = [
    `M ${root - shoulder} 0 H ${root + shoulder} V 1`,
    `C ${root + waist} 1 ${root + waist} ${mid - bend} ${root + waist} ${mid} S ${root + waist} ${top} ${root + base} ${top}`,
    `H ${right - r} ${arc} ${right} ${top + r} V ${bottom - r} ${arc} ${right - r} ${bottom}`,
    `H ${left + r} ${arc} ${left} ${bottom - r} V ${top + r} ${arc} ${left + r} ${top}`,
    `H ${root - base} C ${root - waist} ${top} ${root - waist} ${mid + bend} ${root - waist} ${mid}`,
    `S ${root - waist} 1 ${root - shoulder} 1 Z`,
  ];
  return `path("${path.join(" ")}")`;
}

function useGlide(value: number, reduced: boolean) {
  const spring = useSpring(value, springs.glide);
  useLayoutEffect(() => {
    if (reduced) spring.jump(value);
    else spring.set(value);
  }, [spring, value, reduced]);
  return spring;
}

function SessionMenu({ target, edge, badge, glass }: { target: PreviewAnchor; edge: Edge; badge: ActivityBadge; glass: boolean }) {
  const { source, button } = target;
  const sessions = badge.sessions;
  const multi = sessions.length > 1;
  const [present, safeToRemove] = usePresence();
  const reduced = !!useReducedMotion();
  const width = multi ? 252 : 222;
  const height = multi ? 38 + 32 * Math.min(5, sessions.length) : 40;
  const span = across(edge) ? height : width;
  const depth = across(edge) ? width : height;
  const [pos, setPos] = useState(() => place(button, edge, span, depth));
  const hit = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!present) return;
    const update = () => {
      if (!button.isConnected) return dismissAgentPreview();
      setPos(place(button, edge, span, depth));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(button.closest("[data-notch-shape]") ?? button);
    window.addEventListener("resize", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [button, edge, span, depth, present]);

  // The stationary target includes the neck. Crossing it while the drop grows must keep the island closed.
  useLayoutEffect(() => {
    const el = hit.current;
    if (!present || !isNative || !el) return;
    const { x, y, width: w, height: h } = el.getBoundingClientRect();
    void invoke("set_accessory_rect", { slot: 0, rect: { x, y, w, h } });
  }, [pos, present]);

  const phase = useMotionValue(reduced ? 1 : 0);
  const start = useGlide(pos.start, reduced);
  const anchor = useGlide(pos.anchor, reduced);
  const length = useGlide(span, reduced);
  const distance = useGlide(depth, reduced);
  const size = useTransform(distance, (d) => d + JOIN + 1);
  const clipPath = useTransform(() => dropClip(length.get(), distance.get(), anchor.get() - start.get(), phase.get()));
  const opacity = useTransform(phase, [0.85, 0.99], [0, 1]);
  const pointerEvents = useTransform(phase, (p) => p >= 0.85 ? "auto" as const : "none" as const);
  useLayoutEffect(() => {
    if (reduced) {
      phase.set(present ? 1 : 0);
      if (!present) safeToRemove();
      return;
    }
    const controls = animate(phase, present ? 1 : 0, {
      ...(present ? springs.open : springs.close),
      onComplete: () => { if (!present) safeToRemove(); },
    });
    return () => controls.stop();
  }, [present, reduced, phase, safeToRemove]);

  return (
    <div ref={hit} data-notch-menu data-agent-preview inert={!present} className="absolute"
      style={{
        left: pos.start, width: span, height: depth + JOIN, pointerEvents: present ? "auto" : "none",
        ...(pos.above ? { bottom: "100%", transform: "scaleY(-1)" } : { top: "100%" }),
      }}
      onPointerEnter={enterPreview} onPointerLeave={() => leaveAgent()}
      onPointerDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}>
      <motion.div className="absolute -top-px" style={{ left: -pos.start, x: start, width: length, height: size, clipPath }}>
        <div className="absolute inset-x-0 top-0 -bottom-3" style={{ background: glass ? "var(--glass-tint)" : "var(--notch-closed)" }} />
        <motion.div className="absolute inset-x-0 bottom-0" style={{ top: JOIN + 1, opacity, pointerEvents }}>
          <AnimatePresence initial={false}>
            <SessionRows key={source + (multi ? "-list" : "-pill")} source={source} badge={badge}
              edge={pos.above ? "bottom" : edge} width={width} height={height} />
          </AnimatePresence>
        </motion.div>
      </motion.div>
    </div>
  );
}

function SessionRows({ source, badge, edge, width, height }: {
  source: PreviewAnchor["source"]; badge: ActivityBadge; edge: Edge; width: number; height: number;
}) {
  const sessions = badge.sessions;
  const name = AGENT_NAMES[source];
  const present = useIsPresent();
  const openSession = (session?: PreviewSession) => {
    noticeHover.set(true);
    dismissAgentPreview();
    void openAgentFromBadge(source, session?.id);
  };
  const first = sessions[0];
  const [status, dot] = signals[first?.signal ?? "idle"];
  return (
    <motion.div className="absolute inset-0 flex items-center justify-center" inert={!present}
      initial={{ opacity: 0 }} animate={{ opacity: 1, transition: content.enter }} exit={{ opacity: 0, transition: content.exit }}>
      <div aria-label={name} role="group" className="shrink-0 p-1 text-label"
        style={{ width, height, transform: uprightCss(edge) }}>
        {sessions.length > 1 ? <>
          <div className="flex h-[30px] items-center gap-2 px-2.5 text-footnote font-medium text-label">
            <BrandLogo id={agentLogo(source)} size={15} />
            <span className="flex-1 truncate">{name}</span>
            <span className="text-caption text-label-2">{t("{n} Sitzungen", { n: sessions.length })}</span>
          </div>
          <div className="max-h-40 overflow-y-auto overscroll-contain [scrollbar-width:none]">
            {sessions.map((row, index) => {
              const [text, color] = signals[row.signal];
              return <button key={row.id} type="button"
                className={`${MENU_ROW_CLASS} gap-2 transition-colors focus-visible:bg-fill-2`}
                style={{ height: 32, borderRadius: 10 }} onClick={() => openSession(row)}>
                <span className={`size-1.5 shrink-0 rounded-full ${color}`} />
                <span dir="auto" className="min-w-0 flex-1 truncate text-label">{row.title || t("Sitzung") + " " + (index + 1)}</span>
                <span className="max-w-[45%] truncate text-caption text-label-2">{t(text)}</span>
              </button>;
            })}
          </div>
        </> : (
          <button type="button" onClick={() => openSession(first)} className={`${MENU_ROW_CLASS} gap-2 text-label`}
            style={{ height: 32, borderRadius: 18 }}>
            <BrandLogo id={agentLogo(source)} size={16} />
            <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
            <span className={`size-1.5 shrink-0 rounded-full ${dot}`} />
            <span className="truncate text-caption text-label-2">{t(status)}</span>
            {first?.signal === "working" && <Elapsed since={first.since} />}
          </button>
        )}
      </div>
    </motion.div>
  );
}

export function AgentPreview({ edge, enabled, glass }: { edge: Edge; enabled: boolean; glass: boolean }) {
  const target = agentPreview.use();
  const badges = useAgentActivityBadges();
  const badge = target && badges[target.source];
  const visible = !!(enabled && target && badge);
  useLayoutEffect(() => {
    if (!enabled || (target && !badge)) dismissAgentPreview();
  }, [enabled, target, badge]);
  useLayoutEffect(() => {
    if (!visible) return;
    const cancel = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismissAgentPreview();
    };
    const closeOutside = (e: PointerEvent) => {
      if (!(e.target instanceof Element && e.target.closest("[data-agent-preview],[data-agent-activity-badge]"))) dismissAgentPreview();
    };
    window.addEventListener("keydown", cancel);
    window.addEventListener("pointerdown", closeOutside);
    window.addEventListener("blur", dismissAgentPreview);
    return () => {
      window.removeEventListener("keydown", cancel);
      window.removeEventListener("pointerdown", closeOutside);
      window.removeEventListener("blur", dismissAgentPreview);
      if (isNative) void invoke("set_accessory_rect", { slot: 0, rect: null });
    };
  }, [visible]);
  // A notice or the main panel has taken the whole island, including the preview's anchor.
  if (!enabled) return null;
  return (
    <AnimatePresence>
      {target && badge && <SessionMenu target={target} edge={edge} badge={badge} glass={glass} />}
    </AnimatePresence>
  );
}
