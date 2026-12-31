import { createStore } from "../../lib/store";
import { tauriTransport } from "../../lib/tauriTransport";
import { windowKind } from "../../lib/windowKind";
import { getCurrentWindow } from "@tauri-apps/api/window";

export const WIDGET_IDS = ["folder", "clock", "calendar", "weather", "music", "system", "notes", "photos", "reminders", "ssh"] as const;
export type WidgetId = (typeof WIDGET_IDS)[number];
export type Instance = string;
export type WidgetSize = "s" | "m" | "l";
type Enabled = Record<Instance, boolean>;

export interface WidgetPosition {
  monitor: string;
  x: number;
  y: number;
}

export interface WidgetOptions {
  size: WidgetSize;
  locked: boolean;
  title: string;
  clockStyle: "analog" | "digital" | "flip";
  zone: string;
  weather: { lat: number; lon: number; name: string } | null;
  lyrics: boolean;
  noteColor: "glass" | "yellow" | "blue" | "green" | "pink";
  noteSize: number;
  folder: string;
  interval: number;
  metrics: string[];
  iconSize: number;
  showNames: boolean;
  sort: "manual" | "name" | "modified" | "created";
  collapsed: boolean;
}

export interface DesktopPrefs {
  live: boolean;
  theme: "auto" | "light" | "dark";
  opacity: number;
  blur: number;
  highlight: number;
  fade: boolean;
  snap: boolean;
  locked: boolean;
  pauseFullscreen: boolean;
  eco: boolean;
}

const baseOptions: WidgetOptions = {
  size: "m", locked: false, title: "", clockStyle: "digital", zone: "", weather: null, lyrics: true,
  noteColor: "glass", noteSize: 14, folder: "", interval: 30,
  metrics: ["cpu", "ram", "gpu", "disk", "battery", "network"], iconSize: 38, showNames: false,
  sort: "manual", collapsed: false,
};
export const widgetSizes: Record<WidgetId, readonly WidgetSize[]> = {
  folder: ["s", "m", "l"], clock: ["s", "m"], calendar: ["s", "m", "l"], weather: ["s", "m", "l"],
  music: ["m"], system: ["m", "l"], notes: ["m", "l"], photos: ["m", "l"], reminders: ["m", "l"], ssh: ["m"],
};

export function widgetDimensions(kind: WidgetId, size: WidgetSize) {
  const width = size === "s" ? 160 : size === "l" && kind === "weather" ? 512 : 336;
  const height = size === "l" ? 336 : 160;
  return { width, height, label: `${width} × ${height}` };
}

export const desktopPrefs = createStore<DesktopPrefs>({
  live: true, theme: "auto", opacity: 46, blur: 8, highlight: 65, fade: false, snap: true,
  locked: false, pauseFullscreen: true, eco: true,
}, { persist: "desktop-preferences" });

// The first instance retains the original key, including its remembered position.
// Avoid copying the folder index, notes and saved layouts into unrelated WebViews.
const card = windowKind === "desktop-widget" && "__TAURI_INTERNALS__" in window
  ? widgetIdOf(getCurrentWindow().label) : undefined;
export function readsWidgetData(kind?: WidgetId) {
  return !card || kindOf(card) === kind;
}

function persistFor(persist: string, kind?: WidgetId) {
  return readsWidgetData(kind) ? { persist } : {};
}

export const desktopWidgets = createStore<Enabled>({}, { persist: "desktop-widgets" });
export const widgetPositions = createStore<Record<string, WidgetPosition>>({}, persistFor("desktop-widget-positions"));
export const widgetOptions = createStore<Record<string, WidgetOptions>>({}, { persist: "desktop-widget-options" });
export const folderItems = createStore<Record<string, string[]>>({}, persistFor("desktop-folder-items", "folder"));

export function kindOf(id: string): WidgetId {
  return id.split("-", 1)[0] as WidgetId;
}

function validId(id: string) {
  const kind = kindOf(id);
  return WIDGET_IDS.includes(kind) && (id === kind ||
    /^-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id.slice(kind.length)));
}

export function widgetIdOf(label: string): Instance | undefined {
  const id = label.slice("desktop-widget-".length);
  return label.startsWith("desktop-widget-") && validId(id) ? id : undefined;
}

export function activeIds(enabled: Enabled) {
  return Object.keys(enabled ?? {}).filter((id) => enabled[id] === true && validId(id));
}

/** Per-window visibility belongs to the current session, never to the saved layout. */
export const sleepingWidgets = createStore<ReadonlySet<string>>(new Set());

export function awakeIds(kind: WidgetId) {
  const sleeping = sleepingWidgets.get();
  return activeIds(desktopWidgets.get()).filter((id) => kindOf(id) === kind && !sleeping.has(id));
}

export function desktopMetrics() {
  return new Set(awakeIds("system").flatMap((id) => optionsFor(id).metrics));
}

function resolveOptions(id: Instance, saved?: Partial<WidgetOptions>): WidgetOptions {
  const kind = kindOf(id);
  const preferred = saved?.size ?? (kind === "clock" ? "s" : kind === "photos" ? "l" : "m");
  // Read legacy cards and layout presets through the same size rules as the gallery.
  const size = widgetSizes[kind]?.includes(preferred) ? preferred : "m";
  return { ...baseOptions, ...saved, size };
}

export function optionsFor(id: Instance, options = widgetOptions.get()): WidgetOptions {
  return resolveOptions(id, options?.[id]);
}

export function folderIconSize(options: WidgetOptions) {
  const limit = options.showNames && (options.collapsed || options.size !== "l") ? 36 : 44;
  return { limit, pixels: Math.min(options.iconSize, limit) };
}

export function useWidgetOptions(id: Instance) {
  return optionsFor(id, widgetOptions.use());
}

export function patchWidget(id: Instance, patch: Partial<WidgetOptions>) {
  widgetOptions.set((all) => ({ ...all, [id]: resolveOptions(id, { ...all[id], ...patch }) }));
}

export function patchDesktop(patch: Partial<DesktopPrefs>) {
  desktopPrefs.set((current) => ({ ...current, ...patch }));
}

function without<T>(all: Record<string, T>, id: string) {
  const result = { ...all };
  delete result[id];
  return result;
}

export function setWidgetEnabled(id: Instance, on: boolean) {
  if (!on && kindOf(id) === "folder") {
    desktopWidgets.set((all) => without(all, id));
    widgetOptions.set((all) => without(all, id));
    widgetPositions.set((all) => without(all, id));
    folderItems.set((all) => without(all, id));
    return;
  }
  desktopWidgets.set((cur) => ({ ...cur, [id]: on }));
}

export function addWidget(kind: WidgetId, opts: Partial<WidgetOptions> = {}) {
  const id = Object.hasOwn(desktopWidgets.get(), kind) ? kind + "-" + crypto.randomUUID() : kind;
  patchWidget(id, opts);
  setWidgetEnabled(id, true);
  return id;
}

export function saveWidgetPosition(payload: unknown) {
  if (!payload || typeof payload !== "object" || !("id" in payload) || !("position" in payload)) return;
  const { id } = payload;
  const pos = payload.position as Partial<WidgetPosition> | null;
  if (typeof id !== "string" || !validId(id) || !desktopWidgets.get()?.[id] ||
      !pos || typeof pos.monitor !== "string" || typeof pos.x !== "number" || typeof pos.y !== "number" ||
      !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return;
  const { monitor, x, y } = pos;
  const old = widgetPositions.get()?.[id];
  if (old?.monitor === monitor && old.x === x && old.y === y) return;
  widgetPositions.set((cur) => ({ ...cur, [id]: { monitor, x, y } }));
}

interface Layout {
  name: string;
  positions: Record<string, WidgetPosition>;
  cards: Record<string, Pick<WidgetOptions, "size" | "locked" | "collapsed">>;
}
export const layouts = createStore<Layout[]>([], persistFor("desktop-layouts"));
// A requested location is transient. Only desktop-widget://moved writes the
// coordinates that will be restored on the next launch.
export const PLACE_WIDGETS = "desktop-widget://place";
export type PlacementRequest = { targets: Record<string, WidgetPosition | null>; restore: boolean };

export function moveWidgetToMonitor(id: string, monitor: string) {
  const targets = { [id]: { monitor, x: 16, y: 16 } };
  tauriTransport.emit(PLACE_WIDGETS, { targets, restore: false }, "notch");
}

export function saveLayout(name: string) {
  name = name.trim();
  if (!name) return;
  const layout: Layout = { name, positions: {}, cards: {} };
  for (const id of activeIds(desktopWidgets.get())) {
    const { size, locked, collapsed } = optionsFor(id);
    layout.cards[id] = { size, locked, collapsed };
    const position = widgetPositions.get()[id];
    if (position) layout.positions[id] = position;
  }
  layouts.set((all) => [...all.filter((item) => item.name !== name), layout]);
}

export function applyLayout(name: string) {
  const layout = layouts.get().find((item) => item.name === name);
  if (!layout) return;
  const targets: PlacementRequest["targets"] = {};
  const options = { ...widgetOptions.get() };
  for (const id of activeIds(desktopWidgets.get())) {
    if (!layout.cards[id]) continue;
    targets[id] = layout.positions[id] ?? null;
    options[id] = resolveOptions(id, { ...options[id], ...layout.cards[id] });
  }
  widgetOptions.set(options);
  tauriTransport.emit(PLACE_WIDGETS, { targets, restore: true }, "notch");
}

export function deleteLayout(name: string) {
  layouts.set((all) => all.filter((item) => item.name !== name));
}
