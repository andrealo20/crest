import { invoke } from "@tauri-apps/api/core";
import { followStores, type Shared } from "../../lib/bridge";
import { createStore } from "../../lib/store";
import { listening, tauriTransport } from "../../lib/tauriTransport";
import type { NowPlaying } from "../../platform/media";
import { calendar } from "../calendar/store";
import { system } from "../system/store";
import { dueTasks } from "../todos/store";
import type { TaskColor } from "../todos/model";
import type { DiskDrive } from "../taskbar/disks";
import { kindOf, type WidgetId, type WidgetSize } from "./store";

export type WidgetAction =
  | { kind: "note"; expected: string; value: string }
  | { kind: "toggleTodo"; id: string; done: boolean }
  | { kind: "addTodo"; project: string; value: string; due: number | null; color: TaskColor | null; starred: boolean }
  | { kind: "renameTodo"; id: string; value: string }
  | { kind: "starTodo"; id: string; starred: boolean }
  | { kind: "colorTodo"; id: string; color: TaskColor | null }
  | { kind: "moveTodo"; id: string; project: string }
  | { kind: "scheduleTodo"; id: string; due: number | null }
  | { kind: "snoozeTodo" | "removeTodo"; id: string }
  | { kind: "clearDone" | "selectProject" | "removeProject"; project: string }
  | { kind: "addProject"; value: string }
  | { kind: "renameProject"; project: string; value: string }
  | { kind: "media"; action: "previous" | "toggle" | "next" }
  | { kind: "seek"; position: number; appId: string; title: string }
  | { kind: "openTool"; tool: string }
  | { kind: "settings" | "remove" }
  | { kind: "resize"; size: WidgetSize }
  | { kind: "rename"; title: string }
  | { kind: "collect"; paths: string[] }
  | { kind: "openItem" | "releaseItem" | "dropItem"; path: string }
  | { kind: "reorder"; paths: string[] };

interface Reply { request: string; error: string | null }
const RESULT = "desktop-widget://result";

export const desktopWidgetMedia = createStore<NowPlaying | null>(null);
export const desktopWidgetDisks = createStore<DiskDrive[]>([]);

const shared: Partial<Record<WidgetId, Record<string, Shared>>> = {
  calendar: { calendar },
  reminders: { dueTasks },
  music: { media: {
    ...desktopWidgetMedia,
    set(value) {
      const np = value as NowPlaying | null;
      desktopWidgetMedia.set(np && { ...np, updatedAt: performance.now() });
    },
  } },
  system: { system, disks: desktopWidgetDisks },
};

const pending = new Map<string, (error: string | null) => void>();

export const visibility = createStore({ covered: false, sleeping: false, fullscreen: false, battery: false, background: false });
export const alignment = createStore({ dragging: false, x: false, y: false });

export function followDesktopWidget(id: string) {
  tauriTransport.listen(RESULT, (payload) => {
    const { request, error } = payload as Reply;
    pending.get(request)?.(error);
  });
  tauriTransport.listen("desktop-widget://visibility", (payload) => visibility.set(payload as ReturnType<typeof visibility.get>));
  tauriTransport.listen("desktop-widget://align", (payload) => alignment.set(payload as ReturnType<typeof alignment.get>));
  const sources = shared[kindOf(id)];
  if (sources) followStores(tauriTransport, sources, () => {});
  void listening().then(() => invoke("desktop_widget_hello")).catch(console.error);
}

export async function requestDesktopWidgetAction(action: WidgetAction): Promise<void> {
  await listening();
  const request = crypto.randomUUID();
  return new Promise<void>((resolve, reject) => {
    const finish = (error: string | null) => {
      if (!pending.delete(request)) return;
      window.clearTimeout(timer);
      if (error) reject(new Error(error));
      else resolve();
    };
    const timer = window.setTimeout(() => finish("widget-action-timeout"), 8000);
    pending.set(request, finish);
    void invoke("desktop_widget_action", { request, action }).catch((error) => finish(String(error)));
  });
}
