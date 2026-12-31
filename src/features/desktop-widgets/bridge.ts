import { invoke } from "@tauri-apps/api/core";
import { createStore } from "../../lib/store";
import { listening, tauriTransport } from "../../lib/tauriTransport";
import type { WidgetSize } from "./store";

export type WidgetAction =
  | { kind: "openTool"; tool: string }
  | { kind: "settings" | "remove" }
  | { kind: "resize"; size: WidgetSize };

interface Reply { request: string; error: string | null }
const RESULT = "desktop-widget://result";

const pending = new Map<string, (error: string | null) => void>();

export const visibility = createStore({ covered: false, sleeping: false, fullscreen: false, battery: false, background: false });
export const alignment = createStore({ dragging: false, x: false, y: false });

export function followDesktopWidget() {
  tauriTransport.listen(RESULT, (payload) => {
    const { request, error } = payload as Reply;
    pending.get(request)?.(error);
  });
  tauriTransport.listen("desktop-widget://visibility", (payload) => visibility.set(payload as ReturnType<typeof visibility.get>));
  tauriTransport.listen("desktop-widget://align", (payload) => alignment.set(payload as ReturnType<typeof alignment.get>));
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
