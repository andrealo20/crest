import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { fileDropHint, onFileDropRejected, postFiles } from "../../platform/drop";
import { AnimatePresence, animate, motion, useMotionValue } from "motion/react";
import { fade, springs } from "../../design/motion";
import { viewMetrics } from "../../notch/viewZoom";
import {
  Camera, CaretDown, ChatCircle, Clock, File, FileDoc, FilePdf, FileXls, Folder, Globe, Headphones, ImageSquare,
  MusicNote, NotePencil, Plus, TerminalWindow, VideoCamera, EnvelopeSimple, Calculator, CalendarBlank, type Icon as Glyph,
} from "../../ui/iconset";
import { requestDesktopWidgetAction as send } from "./bridge";
import { t } from "../../i18n";
import { folderIconSize, folderItems, type WidgetOptions } from "./store";
import { usePageWheel } from "./usePageWheel";
import { useWidgetExpansion } from "./useWidgetExpansion";
import type { Panel } from "./WidgetControls";
import "./folder.css";

interface Entry {
  name: string;
  path: string;
  icon: string | null;
  modified: number;
  created: number;
  missing: boolean;
  directory: boolean;
  pixels?: number;
}
interface Drag {
  id: number;
  path: string;
  originPage: number;
  x: number;
  y: number;
  active: boolean;
  hold: number;
  anchor: DOMRect;
  box: DOMRect;
  frame: DOMRect;
}
const EMPTY: string[] = [];

function openError(error: unknown) {
  const code = error instanceof Error ? error.message : String(error);
  switch (code) {
    case "missing":
    case "Datei nicht mehr vorhanden":
      return t("Datei nicht mehr vorhanden");
    case "lookup-timeout":
      return t("Öffnen dauert zu lange, bitte erneut versuchen");
    case "timeout":
    case "widget-action-timeout":
      return t("Zeitüberschreitung");
    case "launch-busy":
      return t("Gerade in Benutzung, gleich erneut versuchen");
    default:
      return t("Originaldatei prüfen");
  }
}

function Icon({ entry }: { entry?: Entry }) {
  const Glyph = entry?.directory ? Folder : File;
  return entry?.icon ? <img src={entry.icon} draggable={false} alt="" /> : <Glyph size="100%" weight="duotone" />;
}

// Both the gallery and the desktop use the same grid. Labelled short cards
// reserve one line below each icon even at the largest size setting.
function gridFor(options: WidgetOptions, expanded = false) {
  const size = options.collapsed ? "s" : options.size;
  const columns = expanded ? Math.max(2, Math.min(4, Math.floor((innerWidth - 36) / 82))) : size === "s" ? 2 : 4;
  const rows = expanded ? Math.max(1, Math.min(4, Math.round((innerHeight - 92) / 90))) : size === "l" ? 4 : 2;
  const pixels = expanded ? 48 : folderIconSize(options).pixels;
  const style = {
    "--folder-columns": columns, "--folder-rows": rows, "--folder-icon": pixels + "px",
  } as CSSProperties;
  return { size, columns, rows, capacity: rows * columns, style };
}

function folderPage(options: WidgetOptions, expanded: boolean, total: number, page: number) {
  const { size, columns, rows, capacity, style } = gridFor(options, expanded);
  const compact = options.collapsed && !expanded;
  const showNames = expanded || options.showNames;
  // Only the desktop grid reserves a stack. The expanded grid uses every slot.
  const overflow = !expanded && total > capacity;
  const pages = Math.max(1, Math.ceil((total + Number(overflow)) / capacity));
  const current = Math.min(pages - 1, page);
  const startOf = (index: number) => Math.max(0, index * capacity - Number(overflow));
  const from = startOf(current);
  const stack = overflow && current === 0;
  const slots = stack ? capacity - 1 : capacity;
  return { size, expanded, style, columns, rows, capacity, compact, showNames, pages, current, startOf, from, stack, slots };
}

const samples: [Glyph, string, string][] = [
  [FileDoc, "#3978ed", "Dokumente"], [FileXls, "#129861", "Tabellen"], [ImageSquare, "#ec8d1b", "Fotos"], [MusicNote, "#e83b68", "Musik"],
  [ChatCircle, "#22bb68", "Chat"], [Globe, "#229fe5", "Web"], [TerminalWindow, "#323844", "Terminal"], [Folder, "#477be8", "Dateien"],
  [CalendarBlank, "#ff694f", "Kalender"], [Camera, "#66748f", "Kamera"], [NotePencil, "#e89a20", "Notizen"], [Headphones, "#8255e7", "Audio"],
  [Calculator, "#555858", "Rechner"], [VideoCamera, "#15ab94", "Video"], [FilePdf, "#de463d", "PDF"], [EnvelopeSimple, "#3293fb", "E-Mail"],
  [Clock, "#50546a", "Uhr"],
];

function SampleIcon({ index }: { index: number }) {
  const [Symbol, color] = samples[index];
  return <span className="dw-folder-sample" style={{ backgroundColor: color }}><Symbol weight="fill" size="65%" /></span>;
}

/** The sample never needs file paths or Windows Shell icons. */
export function FolderSample({ options }: { options: WidgetOptions }) {
  const { size, capacity, style } = gridFor(options);
  return (
    <div className="dw-folder" data-size={size} style={style}>
      {options.collapsed ? (
        <div className="dw-compact">{samples.slice(0, 9).map(([, , name], i) => <SampleIcon key={name} index={i} />)}</div>
      ) : (
        <div className="dw-files">
          {samples.slice(0, capacity - 1).map(([, , name], i) => (
            <div className="dw-file" key={name}>
              <span className="dw-icon"><SampleIcon index={i} /></span>
              {options.showNames && <small>{t(name)}</small>}
            </div>
          ))}
          <div className="dw-file">
            <span className="dw-icon dw-stack">
              {Array.from({ length: 4 }, (_, i) => <SampleIcon key={i} index={(capacity - 1 + i) % samples.length} />)}
            </span>
            {options.showNames && <small>{t("Mehr")}</small>}
          </div>
        </div>
      )}
      <footer><span className="dw-folder-title">{options.title || t("Büro")}</span></footer>
    </div>
  );
}

export function DesktopFolder({ id, options, show, editing, edit }: {
  id: string; options: WidgetOptions; show: (panel: Panel) => void;
  editing: boolean; edit: (editing: boolean) => void;
}) {
  const paths = folderItems.use()[id] ?? EMPTY;
  const [entries, setEntries] = useState(new Map<string, Entry>());
  const [metadata, setMetadata] = useState(new Map<string, Entry>());
  const [error, setError] = useState<boolean | string>(false);
  const [highlight, setHighlight] = useState(false);
  const [page, setPage] = useState(0);
  const { dpr } = viewMetrics.use();
  const [hovered, setHovered] = useState("");
  const suppressClick = useRef(false);
  const picking = useRef(false);
  const [floating, setFloating] = useState<{ path: string; entry?: Entry; landing?: boolean }>();
  const dragged = floating?.path;
  const [order, setOrder] = useState<string[]>();
  const drag = useRef<Drag | null>(null);
  const folder = useRef<HTMLDivElement>(null);
  const { expanded, closing, expand, close } = useWidgetExpansion(folder, setError);
  const edge = useRef({ direction: 0, timer: 0 });
  const settling = useRef(0);
  function cancelDrag() {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    window.clearTimeout(d.hold);
    window.clearTimeout(edge.current.timer);
    edge.current.direction = 0;
    setOrder(undefined);
    setFloating(undefined);
    setPage(d.originPage);
    if (folder.current?.hasPointerCapture(d.id)) folder.current.releasePointerCapture(d.id);
  }
  useEffect(() => {
    const dismiss = () => {
      if (picking.current) return;
      if (drag.current) cancelDrag();
      close();
      setPage(0);
      setHovered("");
    };
    const keyboard = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.target instanceof HTMLInputElement || folder.current?.closest("[inert]")) return;
      if (drag.current) cancelDrag();
      else dismiss();
    };
    window.addEventListener("blur", dismiss);
    window.addEventListener("keydown", keyboard);
    return () => {
      window.removeEventListener("keydown", keyboard);
      window.removeEventListener("blur", dismiss);
      window.clearTimeout(edge.current.timer);
      window.clearTimeout(drag.current?.hold);
      settling.current++;
    };
  }, [close]);
  const dx = useMotionValue(0), dy = useMotionValue(0);
  useEffect(() => {
    setPage(0);
    close();
    setHovered("");
  }, [options.collapsed, options.size, close]);
  const title = options.title || t("Sammelordner");
  const request = (action: Parameters<typeof send>[0]) => send(action).catch(() => setError(true));

  function openItem(path: string) {
    setError(false);
    void send({ kind: "openItem", path }).catch((reason) => setError(openError(reason)));
  }

  async function pickFiles(folders: boolean) {
    if (picking.current) return;
    picking.current = true;
    show(null);
    try {
      const paths = await invoke<string[]>("desktop_folder_pick", { folders });
      if (paths.length) await request({ kind: "collect", paths });
    } catch {
      setError(true);
    } finally {
      picking.current = false;
    }
  }

  useEffect(() => {
    if (!error) return;
    const timer = window.setTimeout(() => setError(false), 2300);
    return () => window.clearTimeout(timer);
  }, [error]);

  useEffect(() => {
    const stopRejected = onFileDropRejected(() => setError(fileDropHint()));
    const stop = getCurrentWebviewWindow().listen<string[]>("desktop-widget://drop", ({ payload }) => {
      void send({ kind: "collect", paths: payload }).catch(() => setError(true));
    });
    const over = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      setHighlight(true);
    };
    const leave = (e: DragEvent) => {
      if (!e.relatedTarget) setHighlight(false);
    };
    const drop = (e: DragEvent) => {
      e.preventDefault();
      setHighlight(false);
      if (!e.dataTransfer?.types.includes("Files")) return;
      const files = Array.from(e.dataTransfer.files);
      if (!postFiles("desktop-folder-drop", files)) setError(fileDropHint());
    };
    window.addEventListener("dragover", over);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragover", over);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
      stopRejected();
      void stop.then((off) => off()).catch(console.error);
    };
  }, []);

  const needsSort = options.sort !== "manual";
  useEffect(() => {
    if (!needsSort) {
      setMetadata(new Map());
      return;
    }
    let disposed = false;
    void invoke<Entry[]>("desktop_folder_icons", { paths, icons: false }).then((items) => {
      if (!disposed) setMetadata(new Map(items.map((entry) => [entry.path, entry])));
    }).catch(() => { if (!disposed) setError(true); });
    return () => { disposed = true; };
  }, [paths, needsSort]);

  const sorted = useMemo(() => {
    const { sort } = options;
    if (sort === "manual") return paths;
    return paths.slice().sort((a, b) => {
      const left = metadata.get(a), right = metadata.get(b);
      if (sort === "name") return (left?.name ?? a).localeCompare(right?.name ?? b, undefined, { numeric: true });
      return (right?.[sort] ?? 0) - (left?.[sort] ?? 0);
    });
  }, [metadata, options.sort, paths]);
  const expandedGrid = expanded && !closing;
  const grid = folderPage(options, expandedGrid, paths.length, page);
  const { columns, rows, capacity, compact, showNames, pages, current, startOf, from, stack, slots } = grid;
  const pixels = Math.min(192, Math.ceil(48 * dpr * 1.12 / 32) * 32);
  function openGrid() {
    if (drag.current || editing) return;
    setHovered("");
    setPage(0);
    void expand(paths.length);
  }
  const items = order ?? sorted;
  const visible = items.slice(from, from + slots);

  // Keep only the current page and its neighbours. Reuse icons on swaps and
  // load the visible page before prefetching the adjacent pages.
  useEffect(() => {
    let disposed = false;
    const end = from + slots + (stack ? 4 : 0);
    const pagePaths = compact ? sorted.slice(0, 9) : sorted.slice(from, end);
    const nearby = compact ? [] : [
      ...sorted.slice(end, from + 2 * capacity),
      ...sorted.slice(Math.max(0, from - capacity), from),
    ];
    const retained = new Map<string, Entry>();
    for (const path of [...pagePaths, ...nearby]) {
      const entry = entries.get(path);
      if (entry) retained.set(path, entry);
    }
    if (entries.size !== retained.size) setEntries(new Map(retained));
    async function load() {
      for (const batch of [pagePaths, nearby]) {
        const missing = batch.filter((path) => (retained.get(path)?.pixels ?? 0) < pixels);
        if (!missing.length) continue;
        const loaded = await invoke<Entry[]>("desktop_folder_icons", { paths: missing, icons: true, pixels });
        if (disposed) return;
        for (const entry of loaded) retained.set(entry.path, { ...entry, pixels });
        setEntries(new Map(retained));
      }
    }
    void load().catch(() => { if (!disposed) setError(true); });
    return () => { disposed = true; };
  }, [sorted, capacity, from, compact, pixels, slots, stack]);
  function placeAt(path: string, index: number) {
    const to = Math.min(paths.length - 1, index);
    if ((order ?? sorted)[to] === path) return;
    const next = sorted.filter((item) => item !== path);
    next.splice(to, 0, path);
    setOrder(next);
  }
  function pageBy(by: number) {
    window.clearTimeout(edge.current.timer);
    if (compact) return openGrid();
    if (pages < 2) return;
    setHovered("");
    const next = (current + by + pages) % pages;
    if (drag.current?.active) placeAt(drag.current.path, startOf(next));
    setPage(next);
  }

  const wheel = usePageWheel(pageBy);

  function start(e: PointerEvent<HTMLButtonElement>, path: string) {
    const grid = e.currentTarget.parentElement;
    if (e.button !== 0 || !grid || !folder.current || drag.current) return;
    const icon = e.currentTarget.querySelector("span");
    if (!icon) return;
    settling.current++;
    dx.stop();
    dy.stop();
    setFloating(undefined);
    // The icon scales on hover and press. Measure the unscaled button instead.
    const cell = e.currentTarget.getBoundingClientRect();
    const anchor = new DOMRect(cell.left + (cell.width - icon.offsetWidth) / 2,
      cell.top + icon.offsetTop, icon.offsetWidth, icon.offsetHeight);
    const pending: Drag = { id: e.pointerId, path, originPage: current, x: e.clientX, y: e.clientY, active: false,
      hold: 0, anchor, box: grid.getBoundingClientRect(), frame: folder.current.getBoundingClientRect() };
    drag.current = pending;
    e.currentTarget.setPointerCapture(e.pointerId);
    pending.hold = window.setTimeout(() => lift(pending), 240);
  }
  function lift(d: Drag) {
    if (d !== drag.current || d.active || !folder.current) return;
    window.clearTimeout(d.hold);
    // Capture on the stable container across pages, even when a button unmounts.
    folder.current.setPointerCapture(d.id);
    d.active = true;
    suppressClick.current = true;
    setHovered("");
    dx.set(d.anchor.left - d.frame.left);
    dy.set(d.anchor.top - d.frame.top);
    setFloating({ path: d.path, entry: entries.get(d.path) });
  }
  function turnAtEdge(direction: number) {
    if (edge.current.direction === direction) return;
    window.clearTimeout(edge.current.timer);
    edge.current.direction = direction;
    if (direction && pages > 1) {
      edge.current.timer = window.setTimeout(() => {
        if (drag.current?.active) pageBy(direction);
      }, 480);
    }
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || e.pointerId !== d.id || !(e.buttons & 1)) return;
    const x = e.clientX - d.x, y = e.clientY - d.y;
    if (!d.active && Math.hypot(x, y) < 5) return;
    // Swiping pages must not pick up a file. A long press still starts reordering.
    if (!d.active && e.pointerType === "touch" && pages > 1) {
      window.clearTimeout(d.hold);
      suppressClick.current = true;
      if (Math.abs(x) > Math.max(24, Math.abs(y))) {
        cancelDrag();
        pageBy(x < 0 ? 1 : -1);
      }
      return;
    }
    if (!d.active) lift(d);
    dx.set(d.anchor.left - d.frame.left + x);
    dy.set(d.anchor.top - d.frame.top + y);
    const outside = e.clientX < 0 || e.clientX >= innerWidth || e.clientY < 0 || e.clientY >= innerHeight;
    const near = e.clientX < 20 ? -1 : e.clientX > innerWidth - 20 ? 1 : 0;
    const col = Math.floor((e.clientX - d.box.left) / d.box.width * columns);
    const row = Math.floor((e.clientY - d.box.top) / d.box.height * rows);
    const overStack = stack && col === columns - 1 && row === rows - 1;
    turnAtEdge(outside ? 0 : overStack ? 1 : near);
    if (outside || near || overStack) return;
    if (col < 0 || col >= columns || row < 0 || row >= rows) return;
    placeAt(d.path, from + row * columns + col);
  }
  function finish(e: PointerEvent, cancelled = false) {
    const d = drag.current;
    if (!d || e.pointerId !== d.id) return;
    if (cancelled) return cancelDrag();
    drag.current = null;
    window.clearTimeout(d.hold);
    turnAtEdge(0);
    if (!d.active) return;
    const outside = e.clientX < 0 || e.clientY < 0 || e.clientX >= innerWidth || e.clientY >= innerHeight;
    if (outside) {
      setFloating(undefined);
      setOrder(undefined);
      void request({ kind: "dropItem", path: d.path });
      return;
    }
    const generation = ++settling.current;
    const index = visible.indexOf(d.path);
    if (index >= 0 && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setFloating((file) => file && { ...file, landing: true });
      const cellW = d.box.width / columns, cellH = d.box.height / rows;
      const targetX = d.box.left - d.frame.left + cellW * (index % columns + 0.5) - d.anchor.width / 2;
      const targetY = d.box.top - d.frame.top + cellH * (Math.floor(index / columns) + 0.5) - d.anchor.height / 2 - (expandedGrid ? 16 : showNames ? 8 : 0);
      void Promise.all([animate(dx, targetX, springs.snappy), animate(dy, targetY, springs.snappy)]).then(() => {
        if (settling.current === generation) setFloating(undefined);
      });
    } else setFloating(undefined);
    if (order) {
      void request({ kind: "reorder", paths: order }).finally(() => {
        setOrder((latest) => latest === order ? undefined : latest);
      });
    }
  }

  const more = t("Mehr");
  // Both layers share the same icon cache and ordering. Only the visible
  // page handles input, drag capture and pagination.
  function renderPage(view: ReturnType<typeof folderPage>) {
    const { expanded, size, style, compact, showNames, current, pages, from, slots, stack } = view;
    const interactive = view === grid;
    const visible = items.slice(from, from + slots);
    const label = interactive && hovered && !dragged && !showNames ? hovered : "";
    const expandLabel = t("Aufklappen");
    const addLabel = t("Dateien oder Ordner hinzufügen");
    const add = () => show({ pick: pickFiles });
    return (
      <div ref={interactive ? folder : undefined} inert={!interactive} className="dw-folder" style={style} data-size={size}
        data-expanded={expanded || undefined}
        data-highlight={highlight || undefined} data-sorting={!!dragged || undefined}
        onPointerDownCapture={() => { suppressClick.current = false; }}
        onPointerMove={move} onPointerUp={(e) => finish(e)}
        onPointerCancel={(e) => finish(e, true)}
        onLostPointerCapture={(e) => { if (e.target === e.currentTarget) finish(e, true); }}
        onWheel={wheel}
        onClick={(e) => {
          if (suppressClick.current || (e.target as Element).closest("button, input, .dw-resize")) return;
          if (!expanded && paths.length) return openGrid();
          close();
          setPage(0);
        }}>
        {expanded && <header className="dw-folder-heading">
          <button type="button" className="pressable" aria-label={addLabel} onClick={add}>
            <Plus size={18} weight="bold" />
          </button>
          <span dir="auto">{title}</span>
          <button type="button" className="pressable" aria-label={t("Einklappen")} onClick={() => { close(); setPage(0); }}>
            <CaretDown size={18} weight="bold" />
          </button>
        </header>}
        <AnimatePresence initial={false} mode="popLayout">
          {!paths.length ? (
            <motion.button key="empty" className="dw-folder-empty pressable" type="button"
              aria-label={addLabel}
              onClick={add} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={fade}>
              <Plus size={27} />
            </motion.button>
          ) : compact ? (
            <motion.button key="compact" className="dw-compact pressable" type="button"
              aria-label={expandLabel} onClick={openGrid}
              initial={{ scale: .9, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ opacity: 0, scale: .9 }}
              transition={{ ...springs.pop, opacity: fade }}>
              {sorted.slice(0, 9).map((path) => <Icon key={path} entry={entries.get(path)} />)}
            </motion.button>
          ) : (
            <motion.div key={current} className="dw-files"
              initial={{ scale: dragged ? 1 : .96, opacity: 0 }} animate={{ scale: 1, opacity: 1 }}
              exit={{ opacity: 0, scale: dragged ? 1 : .97, pointerEvents: "none" }}
              transition={{ ...springs.snappy, opacity: fade }}>
              {visible.map((path) => {
                const entry = entries.get(path) ?? (dragged === path ? floating?.entry : undefined);
                const name = entry?.name ?? path.split(/[\\/]/).pop() ?? path;
                return <motion.button type="button" className="dw-file" key={path} aria-label={name} title={showNames ? name : undefined}
                  data-missing={entry?.missing || undefined} data-dragged={dragged === path || undefined}
                  layout={dragged ? "position" : false} transition={springs.glide}
                  onMouseEnter={() => { if (!showNames && !drag.current) setHovered(name); }} onMouseLeave={() => setHovered("")}
                  onKeyDown={(e) => { if (e.key === "Enter" && e.repeat) e.preventDefault(); }}
                  onClick={(e) => {
                    if (e.detail === 0 || (e.detail === 1 && !suppressClick.current)) openItem(path);
                  }}
                  onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); setHovered(""); show({ path, open: openItem }); }}
                  onPointerDown={(e) => start(e, path)}>
                  <span className="dw-icon"><Icon entry={entry} /></span>
                  {showNames && <small dir="auto">{name}</small>}
                </motion.button>;
              })}
              {stack && <button type="button" className="dw-file" aria-label={more} aria-expanded={false} onClick={openGrid}>
                <span className="dw-icon dw-stack">
                  {items.slice(slots, slots + 4).map((path) => <Icon key={path} entry={entries.get(path)} />)}
                </span>
                {options.showNames && <small>{more}</small>}
              </button>}
            </motion.div>
          )}
        </AnimatePresence>
        <footer>
          {!!paths.length && !expanded && !editing && !label && !dragged && (
            <button type="button" className="dw-folder-add pressable" aria-label={addLabel} onClick={add}><Plus size={14} weight="bold" /></button>
          )}
          {interactive && editing ? <input autoFocus maxLength={64} defaultValue={options.title} placeholder={title}
            onFocus={(e) => e.currentTarget.select()} onBlur={(e) => {
              if (e.currentTarget.value !== options.title) void request({ kind: "rename", title: e.currentTarget.value });
              edit(false);
            }} onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur();
              if (e.key === "Escape") { e.currentTarget.value = options.title; e.currentTarget.blur(); }
            }} /> : expanded || current > 0 ? (
              <div className="dw-pages" hidden={pages < 2}>
                {Array.from({ length: Math.min(7, pages) }, (_, i) => {
                  const index = i + Math.max(0, Math.min(current - 3, pages - 7));
                  return <button key={index} type="button" aria-label={String(index + 1)} onClick={() => setPage(index)}
                    aria-current={index === current} />;
                })}
              </div>
            ) : (
              <button type="button" className="dw-folder-title" onClick={() => edit(true)} aria-label={title}>
                {title}
              </button>
            )}
          {label && <span className="dw-hover-label" dir="auto">{label}</span>}
        </footer>
        {interactive && dragged && <motion.span className="dw-moving-file" data-landing={floating?.landing || undefined} style={{ x: dx, y: dy }}>
          <span className="dw-icon"><Icon entry={entries.get(dragged) ?? floating?.entry} /></span>
        </motion.span>}
        {error && <div className="dw-message" role="status">{error === true ? t("Originaldatei prüfen") : error}</div>}
      </div>
    );
  }

  return <>
    {renderPage(expandedGrid ? folderPage(options, false, paths.length, 0) : grid)}
    {expanded && renderPage(expandedGrid ? grid : folderPage(options, true, paths.length, 0))}
  </>;
}
