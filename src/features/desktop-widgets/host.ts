// The notch is the sole writer for actions from desktop windows. Keep taskbar,
// launcher and editing dependencies out of the individual widget entry point.
import { invoke } from "@tauri-apps/api/core";
import { shareStores, type Shared } from "../../lib/bridge";
import { listening, tauriTransport } from "../../lib/tauriTransport";
import { media, livePosition } from "../../platform/media";
import { isLinux, isMac, isNative, settingsWindow } from "../../platform/native";
import { calendar } from "../calendar/store";
import { notes, widgetNote, widgetNoteId } from "../notes/store";
import { openNote, upsertNote } from "../notes/model";
import { system } from "../system/store";
import { barFeed } from "../taskbar/barStores";
import { dueTasks, todoActions, todos } from "../todos/store";
import type { WidgetAction } from "./bridge";
import {
  PLACE_WIDGETS, activeIds, desktopPrefs, desktopWidgets, folderItems, kindOf, optionsFor, type PlacementRequest,
  patchWidget, saveWidgetPosition, setWidgetEnabled, sleepingWidgets, widgetIdOf, widgetOptions, widgetPositions, widgetSizes,
  type WidgetId,
} from "./store";


interface Work { from: string; request: string; action: WidgetAction }
const ACTION = "desktop-widget://action";
const hello = (id: string) => `desktop-widget://hello-${id}`;

const mediaSnapshot: Shared = {
  get() {
    const np = media.get();
    // The WebViews have separate performance clocks, so share the current playback position.
    return np && { ...np, position: livePosition(np) };
  },
  set() {},
  subscribe: (listen) => media.subscribe(listen),
};

const diskSnapshot: Shared = {
  get: () => barFeed.get().disks,
  set() {},
  subscribe(listen) {
    let previous = barFeed.get().disks;
    return barFeed.subscribe(() => {
      const disks = barFeed.get().disks;
      if (previous === disks) return;
      previous = disks;
      listen();
    });
  },
};

const shared: Partial<Record<WidgetId, Record<string, Shared>>> = {
  calendar: { calendar },
  reminders: { dueTasks },
  music: { media: mediaSnapshot },
  system: { system, disks: diskSnapshot },
};

function collect(id: string, paths: string[]) {
  const incoming = new Map(paths.map((path) => [path.toLowerCase(), path]));
  const all = { ...folderItems.get() };
  for (const [key, items] of Object.entries(all)) {
    if (key !== id) all[key] = items.filter((path) => !incoming.has(path.toLowerCase()));
  }
  const current = all[id] ?? [];
  for (const path of current) incoming.delete(path.toLowerCase());
  all[id] = [...current, ...incoming.values()];
  folderItems.set(all);
}

function releaseItem(id: string, path: string) {
  folderItems.set((all) => ({ ...all, [id]: all[id].filter((item) => item !== path) }));
}

async function applyWidgetAction(action: WidgetAction, from: string) {
  const id = widgetIdOf(from);
  if (!id || !desktopWidgets.get()[id]) throw new Error("widget-closed");
  const opts = optionsFor(id);
  if ("project" in action && !todos.get().projects.some((project) => project.id === action.project)) {
    throw new Error("project-changed");
  }
  const task = "id" in action ? todos.get().tasks.find((task) => task.id === action.id) : undefined;
  if ("id" in action && !task) throw new Error("task-changed");
  switch (action.kind) {
    case "note": {
      const current = notes.get();
      if ((widgetNote(current, id)?.body ?? "") !== action.expected) throw new Error("note-changed");
      const edited = upsertNote(current, widgetNoteId(id), { body: action.value }, Date.now());
      if ((widgetNote(edited, id)?.body ?? "") !== action.value) throw new Error("note-limit");
      const next = current.active && edited.active !== current.active ? { ...edited, active: current.active } : edited;
      if (!notes.save(next)) throw new Error("save-failed");
      break;
    }
    case "moveTodo":
      todoActions.move(action.id, action.project);
      break;
    case "toggleTodo":
      if (task?.done !== action.done) todoActions.toggleDone(action.id);
      break;
    case "addTodo":
      todoActions.add(action.value.trim(), action.due, action.project, action.color, action.starred);
      break;
    case "renameTodo":
      todoActions.patch(action.id, { text: action.value.trim() });
      break;
    case "starTodo":
      todoActions.patch(action.id, { starred: action.starred });
      break;
    case "colorTodo":
      todoActions.patch(action.id, { color: action.color });
      break;
    case "scheduleTodo":
      todoActions.setDue(action.id, action.due);
      break;
    case "snoozeTodo":
      if (dueTasks.get().some((item) => item.id === action.id)) todoActions.snooze(action.id);
      break;
    case "removeTodo":
      todoActions.remove(action.id);
      break;
    case "clearDone":
      todoActions.clearDone(action.project);
      break;
    case "selectProject":
      todoActions.setActive(action.project);
      break;
    case "addProject":
      todoActions.addProject(action.value.trim());
      break;
    case "renameProject":
      todoActions.renameProject(action.project, action.value.trim());
      break;
    case "removeProject":
      todoActions.removeProject(action.project);
      break;
    case "media":
      media[action.action]();
      break;
    case "seek": {
      const track = media.get();
      if (!track?.canSeek || track.appId !== action.appId || track.title !== action.title) throw new Error("track-changed");
      media.seek(Math.min(track.duration, Math.max(0, action.position)));
      break;
    }
    case "settings":
      await settingsWindow.open("desktop-" + id);
      break;
    case "remove":
      setWidgetEnabled(id, false);
      break;
    case "resize":
      if (desktopPrefs.get().locked || opts.locked || opts.collapsed || !widgetSizes[kindOf(id)].includes(action.size)) return;
      patchWidget(id, { size: action.size });
      break;
    case "rename":
      patchWidget(id, { title: action.title.trim() });
      break;
    case "collect":
      collect(id, action.paths);
      break;
    case "reorder": {
      const current = folderItems.get()[id] ?? [];
      const wanted = new Set(action.paths);
      if (action.paths.length !== current.length || !current.every((path) => wanted.has(path))) throw new Error("folder-changed");
      folderItems.set((all) => ({ ...all, [id]: action.paths }));
      if (opts.sort !== "manual") patchWidget(id, { sort: "manual" });
      break;
    }
    case "openItem":
    case "releaseItem":
    case "dropItem": {
      const path = action.path;
      if (!folderItems.get()[id]?.includes(path)) throw new Error("folder-changed");
      if (action.kind === "openItem") {
        await invoke("desktop_folder_open", { path }).catch((error) => {
          if (error !== "launch-pending") throw error;
        });
      } else if (action.kind === "releaseItem") releaseItem(id, path);
      else {
        const target = await invoke<string | null>("desktop_folder_target");
        if (target === "desktop") releaseItem(id, path);
        else if (target && desktopWidgets.get()[target] && kindOf(target) === "folder") collect(target, [path]);
      }
      break;
    }
    case "openTool":
      if (action.tool === "notes") {
        const target = widgetNoteId(id);
        const next = openNote(notes.get(), target, Date.now());
        if (next.active !== target) throw new Error("note-limit");
        if (!notes.save(next)) throw new Error("save-failed");
      }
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
  const sharing = new Map<string, () => void>();
  tauriTransport.listen("desktop-widget://sleep", (payload) => {
    const [id, sleeping] = payload as [string, boolean];
    if (!desktopWidgets.get()[id] || sleepingWidgets.get().has(id) === sleeping) return;
    const next = new Set(sleepingWidgets.get());
    if (sleeping) next.add(id);
    else next.delete(id);
    sleepingWidgets.set(next);
  });
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  let last = "";
  let applied = listening().then(() => {});
  const sync = (placement?: PlacementRequest) => {
    const ids = activeIds(desktopWidgets.get());
    const asleep = sleepingWidgets.get();
    if (asleep.size && [...asleep].some((id) => !ids.includes(id))) {
      sleepingWidgets.set(new Set(ids.filter((id) => asleep.has(id))));
    }
    for (const [id, stop] of sharing) {
      if (!ids.includes(id)) {
        stop();
        sharing.delete(id);
      }
    }
    for (const id of ids) {
      const sources = shared[kindOf(id)];
      if (sources && !sharing.has(id)) {
        // shareStores sends a fresh snapshot on wake, including the shared chart clock.
        const when = { subscribe: sleepingWidgets.subscribe, get: () => !sleepingWidgets.get().has(id) };
        sharing.set(id, shareStores(tauriTransport, sources, { to: "desktop-widget-" + id, hello: hello(id), when }));
      }
    }
    const prefs = desktopPrefs.get();
    const cards = ids.map((id) => {
      const opts = optionsFor(id);
      return { id, size: opts.collapsed ? "s" : opts.size, locked: opts.locked || prefs.locked };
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
