// The notch is the sole writer for actions from desktop windows. Keep taskbar,
// launcher and editing dependencies out of the individual widget entry point.
import { invoke } from "@tauri-apps/api/core";
import { listening, tauriTransport } from "../../lib/tauriTransport";
import { isLinux, isMac, isNative, settingsWindow } from "../../platform/native";
import type { WidgetAction } from "./bridge";
import {
  PLACE_WIDGETS, activeIds, desktopPrefs, desktopWidgets, kindOf, optionsFor, type PlacementRequest,
  patchWidget, saveWidgetPosition, setWidgetEnabled, widgetIdOf, widgetOptions, widgetPositions, widgetSizes,
} from "./store";


interface Work { from: string; request: string; action: WidgetAction }
const ACTION = "desktop-widget://action";
async function applyWidgetAction(action: WidgetAction, from: string) {
  const id = widgetIdOf(from);
  if (!id || !desktopWidgets.get()[id]) throw new Error("widget-closed");
  const opts = optionsFor(id);
  switch (action.kind) {
    case "settings":
      await settingsWindow.open("desktop-" + id);
      break;
    case "remove":
      setWidgetEnabled(id, false);
      break;
    case "resize":
      if (desktopPrefs.get().locked || opts.locked || !widgetSizes[kindOf(id)].includes(action.size)) return;
      patchWidget(id, { size: action.size });
      break;
    case "openTool":
      await settingsWindow.notchOpen(action.tool);
      break;
  }
}

export function startDesktopWidgets() {
  if (!isNative || isMac || isLinux) return;
  tauriTransport.listen("desktop-widget://moved", saveWidgetPosition);
  tauriTransport.listen(ACTION, (payload) => {
    const { from, request, action } = payload as Work;
    const respond = (error: string | null) => invoke("desktop_widget_reply", { to: from, request, error }).catch(console.error);
    // Let the preview close directly onto the committed footprint. A reply
    // before layout would briefly shrink an enlarged viewport to its old size.
    void applyWidgetAction(action, from)
      .then(() => action.kind === "resize" ? applied : undefined)
      .then(() => respond(null), (error) => respond(String(error)));
  });
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  let last = "";
  let applied = listening().then(() => {});
  const sync = (placement?: PlacementRequest) => {
    const ids = activeIds(desktopWidgets.get());
    const prefs = desktopPrefs.get();
    const cards = ids.map((id) => {
      const opts = optionsFor(id);
      return { id, size: opts.size, locked: opts.locked || prefs.locked };
    });
    const key = JSON.stringify([cards, prefs.snap, motion.matches]);
    if (last === key && !placement) return;
    last = key;
    const reducedMotion = motion.matches;
    applied = applied.then(async () => {
      await listening();
      const saved = widgetPositions.get();
      const widgets = cards.map((card) => {
        const pending = placement?.targets[card.id];
        return { ...card, position: pending === null ? undefined : saved[card.id], pending };
      });
      await invoke("desktop_widgets_apply", {
        widgets, snap: prefs.snap, restore: placement?.restore === true, reducedMotion,
      });
    }).catch((error) => {
      last = "";
      console.error("Desktop widgets:", error);
    });
  };
  tauriTransport.listen(PLACE_WIDGETS, (payload) => {
    const placement = payload as PlacementRequest;
    if (placement?.targets && typeof placement.targets === "object") sync(placement);
  });
  for (const store of [desktopWidgets, desktopPrefs, widgetOptions]) store.subscribe(sync);
  motion.addEventListener("change", () => sync());
  sync();
}
