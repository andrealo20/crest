import { invoke } from "@tauri-apps/api/core";
import { animate, useMotionValue } from "motion/react";
import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { springs } from "../../design/motion";

// Physical offset and footprint of the original card within the temporary window.
export type Geometry = [number, number, number, number, number, number];

interface Expansion {
  surface: HTMLElement;
  content: HTMLElement;
  face: HTMLElement;
  inset: number;
  open: boolean;
  restoring: boolean;
  count?: number;
  origin?: Geometry;
  resize: () => void;
}

// A successful SetWindowPos can reach JS before WebView2 applies its bounds.
// Keep the current pose until the viewport catches up. A monitor or DPI change
// may produce a different size, so never hold the card indefinitely.
export function waitForViewport(width: number, height: number) {
  if (Math.abs(innerWidth * devicePixelRatio - width) <= 2 &&
      Math.abs(innerHeight * devicePixelRatio - height) <= 2) return;
  return new Promise<void>((resolve) => {
    const done = () => {
      window.clearTimeout(timeout);
      window.removeEventListener("resize", done);
      resolve();
    };
    const timeout = window.setTimeout(done, 250);
    window.addEventListener("resize", done);
  });
}

function pose(state: Expansion, progress: number, geometry: Geometry) {
  const [x, y, w, h, width, height] = geometry;
  const dpr = devicePixelRatio;
  const inset = state.inset * dpr;
  // Once the editor has faded away, finish the spring with the real compact
  // layout and lens. The native shrink only removes empty margins.
  const home = progress <= .2;
  const layout = home ? "home" : "detail";
  if (state.surface.dataset.morph !== layout) state.surface.dataset.morph = layout;
  if (progress === 0) {
    state.surface.style.setProperty("--dw-home-x", x / dpr + "px");
    state.surface.style.setProperty("--dw-home-y", y / dpr + "px");
  }
  const t = home ? -progress : 1 - progress;
  const sx = 1 - t * (width - w) / Math.max(1, (home ? w : width) - 2 * inset);
  const sy = 1 - t * (height - h) / Math.max(1, (home ? h : height) - 2 * inset);
  // Stretch only the shell. Both pages stay centred at their own layout size.
  state.surface.style.transform = `translate3d(${x * t / dpr}px,${y * t / dpr}px,0) scale(${sx},${sy})`;
  state.content.style.transform = `scale(${1 / sx},${1 / sy})`;
  const blend = Math.max(0, Math.min(1, (progress - .2) / .6));
  state.face.style.opacity = String(1 - blend);
  state.face.style.pointerEvents = blend > .5 ? "none" : "";
  const detail = state.face.nextElementSibling;
  if (detail instanceof HTMLElement) {
    detail.style.opacity = String(blend);
    detail.style.pointerEvents = blend < .5 ? "none" : "";
  }
}

function resetTransforms(state: Expansion) {
  state.surface.style.removeProperty("transform");
  state.content.style.removeProperty("transform");
}

function clear(state: Expansion) {
  window.removeEventListener("resize", state.resize);
  resetTransforms(state);
  delete state.surface.dataset.morph;
  delete state.surface.dataset.noDrag;
  for (const property of ["width", "height", "x", "y"]) {
    state.surface.style.removeProperty("--dw-home-" + property);
  }
  state.face.style.removeProperty("opacity");
  state.face.style.removeProperty("pointer-events");
}

/** One native resize per endpoint. Changing direction only retargets the
 * spring, even if blur or a second click arrives before the IPC reply. */
export function useWidgetExpansion(card: RefObject<HTMLDivElement | null>, setError: (error: boolean) => void) {
  const [phase, setPhase] = useState<"closed" | "open" | "closing">("closed");
  const active = useRef<Expansion | null>(null);
  const progress = useMotionValue(0);

  const close = useCallback(() => {
    const state = active.current;
    if (!state?.open) return;
    state.open = false;
    if (state.origin && !state.restoring) setPhase("closing");
  }, []);

  const expand = useCallback(async (count?: number) => {
    const current = active.current;
    if (current) {
      current.open = true;
      if (current.origin && !current.restoring) setPhase("open");
      return;
    }
    const face = card.current;
    const content = face?.closest<HTMLElement>(".dw-content");
    const surface = content?.closest<HTMLElement>(".desktop-widget-surface");
    if (!face || !content || !surface) return;
    const { screenX, screenY, innerWidth, innerHeight, devicePixelRatio: dpr } = window;
    const rows = count === undefined ? undefined : Math.min(4, Math.ceil(count / 4));
    const state: Expansion = {
      surface, content, face, inset: surface.offsetLeft, open: true, restoring: false, count,
      // WebView2 can deliver the resize before the command result. Keep the
      // original face in place for that frame, including at screen edges.
      resize() {
        if (state.restoring) resetTransforms(state);
        else if (!state.origin) pose(state, 0, [
          (screenX - window.screenX) * dpr, (screenY - window.screenY) * dpr,
          innerWidth * dpr, innerHeight * dpr, window.innerWidth * dpr, window.innerHeight * dpr,
        ]);
      },
    };
    active.current = state;
    progress.jump(0);
    surface.style.setProperty("--dw-home-width", surface.clientWidth + "px");
    surface.style.setProperty("--dw-home-height", surface.clientHeight + "px");
    surface.dataset.morph = "home";
    surface.dataset.noDrag = "";
    window.addEventListener("resize", state.resize);
    try {
      const origin = await invoke<Geometry>("desktop_widget_expand", { open: true, rows });
      await waitForViewport(origin[4], origin[5]);
      if (active.current !== state) return;
      state.origin = origin;
      setPhase(state.open ? "open" : "closing");
    } catch {
      if (active.current !== state) return;
      clear(state);
      active.current = null;
      setError(true);
    }
  }, [card, progress, setError]);

  useLayoutEffect(() => {
    const state = active.current;
    if (phase === "closed" || !state?.origin) return;
    const origin = state.origin;
    const opening = phase === "open";
    const target = opening ? 1 : 0;
    const draw = (value: number) => pose(state, value, origin);
    const finish = async () => {
      if (active.current !== state || state.open !== opening) return;
      if (opening) return resetTransforms(state);
      state.restoring = true;
      try {
        await invoke("desktop_widget_expand", { open: false });
        await waitForViewport(origin[2], origin[3]);
      } catch {
        if (active.current === state) setError(true);
      }
      if (active.current !== state) return;
      clear(state);
      active.current = null;
      setPhase("closed");
      if (state.open) void expand(state.count);
    };
    if (progress.get() === target || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      progress.jump(target);
      draw(target);
      void finish();
      return;
    }
    draw(progress.get());
    const spring = progress.get() > 0 && progress.get() < 1 ? springs.glide : target ? springs.morph : springs.close;
    const animation = animate(progress, target, {
      ...spring, restDelta: .001, onUpdate: draw, onComplete: () => void finish(),
    });
    return () => animation.stop();
  }, [phase, progress, expand, setError]);

  useLayoutEffect(() => () => {
    const state = active.current;
    if (!state) return;
    active.current = null;
    clear(state);
    if (!state.restoring) void invoke("desktop_widget_expand", { open: false }).catch(() => {});
  }, []);

  return { expanded: phase !== "closed", closing: phase === "closing", expand, close };
}
