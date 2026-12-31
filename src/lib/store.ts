// First of everything that reads localStorage: the demo swaps it for memory before any store loads.
import "../dev/demoStorage";
// Then a restore from a backup, if one waits, so every store loads the restored data.
import "./restorePending";
import { makeStore, setAside as setAsideIn, type LocalStore, type Store } from "./storeCore";
import { windowKind } from "./windowKind";

export type { Store };

/** Keeps a saved value that cannot be used under `<key>.bad`, so a reset does not erase the only copy. */
export function setAside(key: string, raw: string | null) {
  if (windowKind === "desktop-widget") return;
  try {
    setAsideIn(localStorage, key, raw);
  } catch {
    // No storage at all: nothing more to do.
  }
}

/**
 * Minimal global store. With `persist` the state is mirrored to localStorage (in Tauri the WebView profile persists), and a write
 * another Crest window makes to the same key reaches this one too (storeCore.ts).
 */
export function createStore<T>(initial: T, options: { persist?: string } = {}): LocalStore<T> {
  const key = options.persist && `notch:${options.persist}`;
  if (!key) return makeStore(initial, null);
  let storage: Pick<Storage, "getItem" | "setItem">;
  try {
    storage = localStorage;
  } catch {
    // Let edits continue in memory, but report the failed write to editors.
    storage = { getItem: () => null, setItem: () => { throw new Error("storage-unavailable"); } };
  }
  // Desktop cards read the shared profile; edits go through the owning notch window.
  // Their local startup migrations must not write a possibly stale snapshot back.
  return makeStore(initial, {
    key, storage, target: typeof window === "undefined" ? undefined : window,
    readOnly: windowKind === "desktop-widget",
  });
}
