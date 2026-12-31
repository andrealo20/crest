import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useRef } from "react";
import { liveAccepts, type LiveMeta } from "../../notch/glass/params";
import { onSessionState, onSharedBuffer } from "../../platform/native";
import type { DesktopPrefs } from "./store";
import { createDesktopGlassRenderer } from "./glassRenderer";
import { glassInkFor, sampleLive, sampleWallpaper, type GlassInk, type WallpaperSample } from "./surfaceInk";

interface Point { x: number; y: number }
interface MonitorRect extends Point { width: number; height: number }
interface Backdrop {
  key: string;
  image: string | null;
  monitor: MonitorRect;
  window: Point;
}

const REFRESH_MS = 4500;
const MONITOR_CHANGE_MS = 90;

function samePoint(a: Point, b: Point) {
  return a.x === b.x && a.y === b.y;
}

interface GlassProps {
  prefs: DesktopPrefs;
  dark: boolean;
  paused: boolean;
  sleeping: boolean;
  battery: boolean;
  dragging: boolean;
}

// Each card has one page. Finish a pending subscribe before a pause, mode
// switch or StrictMode remount can release or replace the same native card.
let liveRequests = Promise.resolve();
let generation = 0;

export function DesktopWidgetGlass({ dark, prefs, paused, sleeping, battery, dragging }: GlassProps) {
  const { live } = prefs;
  const hidden = prefs.opacity === 0 && prefs.blur === 0;
  const dormant = sleeping || hidden;
  const refreshInterval = !live && prefs.eco && battery ? 30000 : REFRESH_MS;
  const syncActivity = useRef<() => void>(() => {});
  const refreshWallpaper = useRef<(urgent?: boolean) => void>(() => {});
  const moveLive = useRef<() => void>(() => {});
  const moving = useRef(dragging);
  useEffect(() => {
    if (moving.current === dragging) return;
    moving.current = dragging;
    moveLive.current();
  }, [dragging]);
  const params = useRef({ dark, prefs, paused });
  useEffect(() => {
    params.current = { dark, prefs, paused };
    syncActivity.current();
  }, [dark, prefs, paused]);
  const shell = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const fallback = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Keep the last frame through brief occlusion. Sleeping detaches the canvas
    // so cleanup can release its context, and waking starts with a fresh one.
    if (dormant) return;
    const host = shell.current!, surface = canvas.current!, picture = fallback.current!;
    const widget = getCurrentWindow();
    const card = host.parentElement!;
    const forcedColors = matchMedia("(forced-colors: active)");
    let renderer = forcedColors.matches ? null : createDesktopGlassRenderer(surface, live);
    let backdrop: { key: string; image: HTMLImageElement; sample: WallpaperSample | null; monitor: MonitorRect } | null = null;
    let lightThemeInk: GlassInk = "dark";
    let position: Point | null = null;
    let liveFrame: LiveMeta | null = null;
    let liveSample: WallpaperSample | null = null;
    let active = false;
    let suspended = false;
    let subscription = 0;
    let settle = 0;
    let moveCount = 0;
    let frame = 0;
    let crossing = 0;
    let requesting = false;
    let requestAgain = false;
    let disposed = false;
    let fallbackKey = "";

    function inactive() {
      return disposed || params.current.paused || forcedColors.matches;
    }

    function draw() {
      frame = 0;
      if (inactive()) return;
      const { dark, prefs } = params.current;
      // Measure the layout, not the transform during a card's open/close spring.
      const box = { width: host.clientWidth, height: host.clientHeight, left: card.offsetLeft, top: card.offsetTop };
      if (box.width < 1 || box.height < 1) return;
      const pixelRatio = window.devicePixelRatio || 1;
      const area = live && liveFrame
        ? { x: liveFrame.x, y: liveFrame.y, width: liveFrame.w, height: liveFrame.h }
        : position && backdrop && { ...backdrop.monitor, x: backdrop.monitor.x - position.x, y: backdrop.monitor.y - position.y };
      if (!area) return;
      const wallpaper = {
        x: area.x / pixelRatio - box.left,
        y: area.y / pixelRatio - box.top,
        width: area.width / pixelRatio,
        height: area.height / pixelRatio,
      };
      const sample = live ? liveSample : backdrop?.sample;
      if (!dark && sample) lightThemeInk = glassInkFor(sample, wallpaper, box.width, box.height, lightThemeInk);
      const ink = dark ? "light" : lightThemeInk;
      if (card.dataset.glassInk !== ink) card.dataset.glassInk = ink;
      if (renderer) {
        try {
          renderer.draw({
            width: box.width, height: box.height, radius: parseFloat(getComputedStyle(card).borderTopLeftRadius),
            dark, lightInk: ink === "light", wallpaper, pixelRatio,
            blurPx: prefs.blur, opacity: prefs.opacity, highlight: prefs.highlight,
          });
          host.dataset.rendered = "true";
          return;
        } catch {
          stopRenderer();
        }
      }
      if (!backdrop) return;
      const { key, image } = backdrop;
      if (fallbackKey !== key) {
        picture.style.backgroundImage = `url("${image.src}")`;
        fallbackKey = key;
      }
      picture.style.backgroundPosition = `${wallpaper.x}px ${wallpaper.y}px`;
      picture.style.backgroundSize = `${wallpaper.width}px ${wallpaper.height}px`;
    }

    function schedule() {
      if (!frame && !inactive()) frame = window.requestAnimationFrame(draw);
    }

    async function refresh(urgent = false) {
      if (inactive()) return;
      if (requesting) {
        requestAgain ||= urgent;
        return;
      }
      requesting = true;
      const moves = moveCount;
      try {
        const next = await invoke<Backdrop>("desktop_widget_backdrop", { known: backdrop?.key ?? null });
        if (inactive()) return;
        if (!next.monitor.width || !next.monitor.height) return;
        let image = backdrop?.image;
        let sample = backdrop?.sample ?? null;
        const changed = next.key !== backdrop?.key;
        if (changed) {
          if (!next.image) return;
          const decoded = new Image();
          decoded.src = next.image;
          await decoded.decode();
          if (inactive()) return;
          image = decoded;
          try { sample = sampleWallpaper(decoded); }
          catch { sample = null; }
        }
        if (!image) return;
        if (changed) upload(image);
        backdrop = { key: next.key, image, sample, monitor: next.monitor };
        // A move event may have arrived while native wallpaper work was in progress.
        const moved = moves === moveCount && (!position || !samePoint(position, next.window));
        if (moved) position = next.window;
        if (changed || moved) schedule();
      } catch {
        // Keep the current frame until the next wallpaper read, or the themed glass surface on first load.
      } finally {
        requesting = false;
        if (requestAgain) {
          requestAgain = false;
          void refresh();
        }
      }
    }

    function checkMonitor() {
      if (inactive() || !position || !backdrop || crossing) return;
      const { x, y, width, height } = backdrop.monitor;
      const scale = window.devicePixelRatio || 1;
      const middleX = position.x + host.clientWidth * scale / 2;
      const middleY = position.y + host.clientHeight * scale / 2;
      if (middleX >= x && middleX < x + width && middleY >= y && middleY < y + height) return;
      crossing = window.setTimeout(() => {
        crossing = 0;
        void refresh(true);
      }, MONITOR_CHANGE_MS);
    }

    function subscribe(on: boolean) {
      active = on;
      const next = subscription = on ? ++generation : 0;
      liveRequests = liveRequests.then(async () => {
        if (next && (disposed || next !== subscription)) return;
        try {
          await invoke("desktop_widget_live", { generation: next });
        } catch (reason) {
          if (!next || disposed || next !== subscription) return;
          delete host.dataset.rendered;
          // Startup can precede the native window being shown. A screen wake
          // can also reach the page while the compositor is still settling.
          if (reason === "no-window" || reason === "asleep") relocate(550);
        }
      });
    }

    function sync() {
      const want = !!renderer && !inactive() && !suspended;
      if (want !== active) subscribe(want);
    }

    function relocate(delay = 85, discard = moving.current) {
      window.clearTimeout(settle);
      subscription = 0;
      liveFrame = null;
      // Keep the last composited canvas through an in-place resize. Discard
      // its subscription immediately so stale frames cannot repaint it.
      if (discard) delete host.dataset.rendered;
      if (moving.current || inactive()) return;
      settle = window.setTimeout(() => {
        if (!disposed && active) subscribe(true);
      }, delay);
    }

    function receive(meta: unknown, data: ArrayBuffer) {
      const dpr = window.devicePixelRatio;
      const state = { want: active, floor: subscription, last: liveFrame ?? { gen: 0, seq: 0 } };
      if (!renderer || !liveAccepts(state, meta, [innerWidth * dpr, innerHeight * dpr], data.byteLength)
          || meta.gen !== subscription || disposed) return;
      const pixels = new Uint8Array(data);
      // Some wallpaper hosts leave a transparent shell layer over another
      // window. Let the real background through instead of drawing black.
      liveSample = sampleLive(meta, pixels);
      if (!liveSample) {
        liveFrame = null;
        delete host.dataset.rendered;
        return;
      }
      try {
        renderer.setLive(meta, pixels);
        liveFrame = meta;
        schedule();
      } catch {
        stopRenderer();
      }
    }

    function stopRenderer() {
      renderer?.dispose();
      renderer = null;
      if (active) subscribe(false);
      liveFrame = null;
      delete host.dataset.rendered;
    }

    function upload(image: HTMLImageElement) {
      try {
        renderer?.setWallpaper(image);
      } catch {
        stopRenderer();
      }
    }

    function restoreRenderer() {
      stopRenderer();
      renderer = forcedColors.matches ? null : createDesktopGlassRenderer(surface, live);
      if (forcedColors.matches) delete card.dataset.glassInk;
      if (live) return sync();
      if (backdrop) upload(backdrop.image);
      schedule();
      void refresh(true);
    }

    function lost(event: Event) {
      event.preventDefault();
      stopRenderer();
      schedule();
    }

    const moved = widget.onMoved(({ payload }) => {
      if (disposed) return;
      if (live) return relocate();
      position = payload;
      moveCount++;
      schedule();
      checkMonitor();
    });
    const scaled = widget.onScaleChanged(() => {
      if (disposed) return;
      if (live) return relocate(0, true);
      schedule();
      void refresh(true);
    });
    // Capture follows the native viewport. The lens can change size inside
    // it first: crop the existing texture at the final desktop coordinates
    // before paint instead of stretching it until a fresh capture arrives.
    const viewportChanged = () => {
      if (live) relocate();
      else schedule();
    };
    window.addEventListener("resize", viewportChanged);
    const resize = new ResizeObserver(() => {
      if (live && !liveFrame) return;
      window.cancelAnimationFrame(frame);
      draw();
    });
    resize.observe(host);
    surface.addEventListener("webglcontextlost", lost);
    surface.addEventListener("webglcontextrestored", restoreRenderer);
    forcedColors.addEventListener("change", restoreRenderer);
    const buffers = live && onSharedBuffer(receive);
    const reset = live && listen("desktop-widget://glass-reset", () => relocate(250, true));
    const session = live && onSessionState(({ locked, remote, asleep }) => {
      suspended = locked || remote || asleep;
      if (suspended) {
        liveFrame = null;
        delete host.dataset.rendered;
      }
      sync();
    });
    syncActivity.current = () => {
      if (live) sync();
      if (!inactive()) return schedule();
      window.cancelAnimationFrame(frame);
      frame = 0;
      window.clearTimeout(settle);
      window.clearTimeout(crossing);
      crossing = 0;
    };
    if (live) {
      moveLive.current = () => relocate(0);
      sync();
    } else refreshWallpaper.current = refresh;

    return () => {
      disposed = true;
      if (buffers) buffers();
      if (session) session();
      if (reset) void reset.then((off) => off()).catch(() => {});
      syncActivity.current = () => {};
      refreshWallpaper.current = () => {};
      moveLive.current = () => {};
      if (active) subscribe(false);
      window.clearTimeout(settle);
      window.clearTimeout(crossing);
      window.cancelAnimationFrame(frame);
      window.removeEventListener("resize", viewportChanged);
      resize.disconnect();
      surface.removeEventListener("webglcontextlost", lost);
      surface.removeEventListener("webglcontextrestored", restoreRenderer);
      forcedColors.removeEventListener("change", restoreRenderer);
      renderer?.dispose();
      backdrop = null;
      delete host.dataset.rendered;
      picture.style.removeProperty("background-image");
      card.dataset.glassInk = params.current.dark ? "light" : "dark";
      void moved.then((off) => off()).catch(() => {});
      void scaled.then((off) => off()).catch(() => {});
    };
  }, [live, dormant]);

  useEffect(() => {
    if (live || dormant || paused) return;
    refreshWallpaper.current(true);
    const timer = window.setInterval(() => refreshWallpaper.current(), refreshInterval);
    return () => window.clearInterval(timer);
  }, [live, dormant, paused, refreshInterval]);

  return (
    <div ref={shell} className="desktop-widget-glass" data-live={live || undefined}
      hidden={hidden} aria-hidden="true">
      <div className="desktop-widget-glass__fallback">
        <div ref={fallback} className="desktop-widget-glass__wallpaper" />
      </div>
      {!dormant && <canvas ref={canvas} />}
    </div>
  );
}
