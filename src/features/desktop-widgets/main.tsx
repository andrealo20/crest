import { lazy, StrictMode, Suspense, useEffect, useRef, useState, type PointerEvent, type CSSProperties } from "react";
import { createRoot } from "react-dom/client";
import { animate, MotionConfig } from "motion/react";
import { springs } from "../../design/motion";
import { getCurrentWindow } from "@tauri-apps/api/window";
import "../../styles/global.css";
import { language, startLanguage } from "../../i18n";
import { isNative } from "../../platform/native";
import { settings } from "../../settings/store";
import { viewMetrics } from "../../notch/viewZoom";
import { plusPanelRim } from "../taskbar/glassPlus";
import { activeTheme, startThemes } from "../themes/store";
import { alignment, followDesktopWidget, requestDesktopWidgetAction, visibility } from "./bridge";
import { DesktopWidgetGlass } from "./DesktopWidgetGlass";
import { desktopPrefs, kindOf, useWidgetOptions, widgetIdOf } from "./store";
import { WidgetControls, type Panel } from "./WidgetControls";
import { WidgetResize } from "./WidgetResize";
import "./window.css";

const DesktopFolder = lazy(() => import("./Folder").then((m) => ({ default: m.DesktopFolder })));
const DesktopSshWidget = lazy(() => import("./ssh").then((m) => ({ default: m.DesktopSshWidget })));
const DesktopWidgetCard = lazy(() => import("./cards").then((m) => ({ default: m.DesktopWidgetCard })));

function WidgetWindow({ id }: { id: string }) {
  language.use();
  const prefs = desktopPrefs.use();
  const options = useWidgetOptions(id);
  const kind = kindOf(id);
  const state = visibility.use();
  const align = alignment.use();
  const [panel, show] = useState<Panel>(null);
  const [editing, edit] = useState(false);
  const content = useRef<HTMLDivElement>(null);
  const size = options.collapsed ? "s" : options.size;
  const previousSize = useRef(size);
  useEffect(() => {
    if (previousSize.current === size) return;
    previousSize.current = size;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    // DPI and native move notifications should not retrigger a visibility animation.
    const transition = animate(content.current!, { scale: [0.975, 1] }, springs.snappy);
    return () => transition.cancel();
  }, [size]);
  const locked = prefs.locked || options.locked;
  const theme = activeTheme.use();
  const dark = prefs.theme === "auto" ? theme.dark : prefs.theme === "dark";
  const paused = state.sleeping || (prefs.pauseFullscreen && state.fullscreen) || (prefs.eco && state.covered);
  const { dpr } = viewMetrics.use();
  const px = 1 / dpr;
  const style = {
    "--dw-opacity": prefs.opacity / 100, "--dw-blur": prefs.blur + "px",
    "--dw-px": px + "px", "--dw-rim": plusPanelRim(prefs.highlight, px)?.boxShadow ?? "none",
  } as CSSProperties;
  const origin = useRef<{ id: number; x: number; y: number } | null>(null);
  const start = (e: PointerEvent) => {
    if (locked || panel || e.button !== 0 || !(e.target instanceof Element) ||
        e.target.closest("button,input,textarea,select,a,[contenteditable],[data-no-drag]")) return;
    origin.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
  };
  const drag = (e: PointerEvent) => {
    const point = origin.current;
    if (!point || point.id !== e.pointerId || !(e.buttons & 1)) return;
    if (Math.hypot(e.clientX - point.x, e.clientY - point.y) < 4) return;
    origin.current = null;
    void getCurrentWindow().startDragging().catch(console.error);
  };
  const reset = () => { origin.current = null; };
  return (
    <MotionConfig reducedMotion="user">
      <div className="desktop-widget-frame" data-size={size} data-widget={kind}
        data-theme={dark ? "dark" : "light"} data-faded={prefs.fade && state.background && !align.dragging || undefined}
        data-dragging={align.dragging || undefined} data-x={align.x || undefined} data-y={align.y || undefined}
        data-paused={paused || undefined} style={style}
        onPointerDown={start} onPointerMove={drag} onPointerUp={reset} onPointerLeave={reset} onPointerCancel={reset}>
        <div className="desktop-widget-surface" data-size={size} data-glass-ink={dark ? "light" : "dark"}>
          <DesktopWidgetGlass prefs={prefs} dark={dark} paused={paused || state.covered}
            sleeping={state.sleeping} battery={state.battery} dragging={align.dragging} />
          <div className="dw-content" inert={!!panel} ref={content}>
            <Suspense fallback={null}>
              {kind === "folder" ? <DesktopFolder id={id} options={options} show={show} editing={editing} edit={edit} />
                : kind === "ssh"
                  ? <DesktopSshWidget instance={id} paused={paused} openSettings={() => void requestDesktopWidgetAction({ kind: "settings" }).catch(console.error)} />
                  : <DesktopWidgetCard id={kind} instance={id} paused={paused} />}
            </Suspense>
          </div>
          {!locked && !editing && !panel && !align.dragging && !options.collapsed && <WidgetResize kind={kind} size={size} />}
          <WidgetControls folder={kind === "folder"} panel={panel} show={show} />
        </div>
      </div>
    </MotionConfig>
  );
}

const id = isNative ? widgetIdOf(getCurrentWindow().label) : undefined;
if (id) {
  startThemes();
  followDesktopWidget(id);
  window.addEventListener("contextmenu", (e) => {
    if (!(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) e.preventDefault();
  });
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => e.preventDefault());
  window.addEventListener("keydown", (e) => {
    if (e.key === "F5" || e.key === "F7" || e.key === "F12" ||
        (e.ctrlKey && ["r", "p", "f", "j", "u", "s"].includes(e.key.toLowerCase()))) e.preventDefault();
  });

  void startLanguage(settings).then(() =>
    createRoot(document.getElementById("root")!).render(<StrictMode><WidgetWindow id={id} /></StrictMode>),
  );
}
