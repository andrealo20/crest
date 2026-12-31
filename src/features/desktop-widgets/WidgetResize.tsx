import { useCallback, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { motion, type TargetAndTransition } from "motion/react";
import { springs } from "../../design/motion";
import { requestDesktopWidgetAction as send } from "./bridge";
import { widgetDimensions, widgetSizes, type WidgetId, type WidgetSize } from "./store";
import { waitForViewport, type Geometry } from "./useWidgetExpansion";

// Give the guide one transparent viewport large enough for every supported
// size. Keep the actual glass and content at their original screen position.
function reservePreview(frame: HTMLElement, surface: HTMLElement) {
  const { screenX, screenY } = window;
  const offset = (x: number, y: number) => {
    frame.style.setProperty("--dw-home-x", x + "px");
    frame.style.setProperty("--dw-home-y", y + "px");
  };
  // The browser can deliver WM_SIZE before the native command's reply.
  const reposition = () => offset(screenX - window.screenX, screenY - window.screenY);
  frame.style.setProperty("--dw-home-width", surface.clientWidth + "px");
  frame.style.setProperty("--dw-home-height", surface.clientHeight + "px");
  frame.dataset.resizing = "";
  frame.dataset.noDrag = "";
  reposition();
  window.addEventListener("resize", reposition);
  const ready = invoke<Geometry>("desktop_widget_expand", { open: true, resize: true }).then(async (bounds) => {
    await waitForViewport(bounds[4], bounds[5]);
    offset(bounds[0] / devicePixelRatio, bounds[1] / devicePixelRatio);
    return true;
  }).catch(() => false);

  // Even a quick release or cancellation must run after the open command.
  return async (size?: WidgetSize) => {
    const expanded = await ready;
    try {
      try {
        if (size) await send({ kind: "resize", size });
      } finally {
        if (expanded) {
          const bounds = await invoke<Geometry>("desktop_widget_expand", { open: false, resize: true });
          await waitForViewport(bounds[2], bounds[3]);
        }
      }
    } finally {
      window.removeEventListener("resize", reposition);
      delete frame.dataset.resizing;
      delete frame.dataset.noDrag;
      for (const property of ["width", "height", "x", "y"]) frame.style.removeProperty("--dw-home-" + property);
    }
  };
}

interface Gesture {
  pointer: number;
  frame: HTMLElement;
  size: WidgetSize;
  x: number;
  y: number;
  screenLeft: number;
  screenTop: number;
  release: ReturnType<typeof reservePreview>;
}

export function WidgetResize({ kind, size }: { kind: WidgetId; size: WidgetSize }) {
  const active = useRef<Gesture | null>(null);
  const [preview, setPreview] = useState<WidgetSize>();
  const finish = useCallback((selected?: WidgetSize) => {
    const drag = active.current;
    if (!drag) return;
    active.current = null;
    setPreview(undefined);
    void drag.release(selected === drag.size ? undefined : selected).catch(console.error);
  }, []);

  useLayoutEffect(() => {
    const cancel = () => finish();
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") cancel(); };
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", key);
      cancel();
    };
  }, [finish]);

  const sizes = widgetSizes[kind];
  if (sizes.length < 2) return null;
  const next = preview && widgetDimensions(kind, preview);
  const frame = active.current?.frame;
  function target(drag: Gesture, e: PointerEvent) {
    const current = widgetDimensions(kind, drag.size);
    // Screen coordinates remain stable if the viewport shifted at the right
    // or bottom edge. When there is no room to pull out, allow pulling in.
    const dx = e.screenX - drag.x;
    const dy = e.screenY - drag.y;
    const left = drag.screenLeft - window.screenX;
    const top = drag.screenTop - window.screenY;
    const width = current.width + (drag.size === "s" && left > innerWidth - 248 ? Math.abs(dx) : dx);
    const height = current.height + (drag.size !== "l" && top > innerHeight - 248 ? Math.abs(dy) : dy);
    if (sizes.includes("l") && height >= 248) return "l";
    return sizes.includes("s") && width < 248 ? "s" : "m";
  }
  return <>
    {frame && next && createPortal(
      <div className="dw-resize-stage" aria-hidden="true">
        <motion.div className="dw-resize-guide" data-size={preview} initial={false} transition={springs.snappy}
          animate={{ "--guide-width": next.width - 12 + "px", "--guide-height": next.height - 12 + "px" } as TargetAndTransition}>
          <span className="dw-resize-label">{next.label}</span>
        </motion.div>
      </div>, frame)}
    <div className="dw-resize" data-no-drag data-axis={sizes.length === 3 ? "both" : sizes.includes("s") ? "x" : "y"}
      onPointerDown={(e) => {
        const surface = e.currentTarget.parentElement;
        const frame = surface?.parentElement;
        if (e.button !== 0 || !e.isPrimary || !surface || !frame || frame.hasAttribute("data-resizing")) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        active.current = {
          pointer: e.pointerId, frame, size, x: e.screenX, y: e.screenY,
          screenLeft: window.screenX, screenTop: window.screenY, release: reservePreview(frame, surface),
        };
        setPreview(size);
      }}
      onPointerMove={(e) => {
        const drag = active.current;
        if (drag?.pointer === e.pointerId) setPreview(target(drag, e));
      }}
      onPointerUp={(e) => {
        const drag = active.current;
        if (drag?.pointer === e.pointerId) finish(target(drag, e));
      }}
      onLostPointerCapture={(e) => { if (active.current?.pointer === e.pointerId) finish(); }}
      onPointerCancel={(e) => { if (active.current?.pointer === e.pointerId) finish(); }} />
  </>;
}
