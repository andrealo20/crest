// Data model of the notes tool: individual notes with titles, local images, Markdown preview preference, migration, and bar preview. Pure.

import { noteLine } from "./line.ts";
import { referencedImageIds, stripFormatting } from "./richHtml.ts";

export const TITLE_LIMIT = 160;
export const BODY_LIMIT = 1_000_000;
export const MAX_IMAGE_DATA_LEN = 450_000;
export const MAX_NOTE_IMAGES = 16;

export interface NoteItem {
  id: string;
  title: string;
  body: string;
  images?: Record<string, string>;
  createdAt: number;
  updatedAt: number;
}

export interface NotesState {
  notes: NoteItem[];
  active: string | null;
  preview?: boolean;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Single-line title without line breaks, clamped to TITLE_LIMIT. */
export function cleanTitle(raw: string): string {
  return raw.replace(/[\r\n]+/g, " ").slice(0, TITLE_LIMIT);
}

/** Body text clamped to BODY_LIMIT. */
export function cleanBody(raw: string): string {
  return raw.slice(0, BODY_LIMIT);
}

/** Keeps only valid data:image/* entries that are actually referenced in `body`. */
export function pruneImages(raw: unknown, body: string): Record<string, string> | undefined {
  if (!isObj(raw)) return undefined;
  const refs = referencedImageIds(body);
  if (!refs.size) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const id of refs) {
    if (count >= MAX_NOTE_IMAGES) break;
    const val = raw[id];
    if (typeof val === "string" && val.startsWith("data:image/") && val.length <= MAX_IMAGE_DATA_LEN) {
      out[id] = val;
      count++;
    }
  }
  return count > 0 ? out : undefined;
}

function sanitizeNote(raw: unknown, i: number, now: number): NoteItem | null {
  if (!isObj(raw)) return null;
  const title = typeof raw.title === "string" ? cleanTitle(raw.title) : "";
  const body = typeof raw.body === "string" ? cleanBody(raw.body) : "";
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id : `n${now}-${i}`;
  const createdAt = num(raw.createdAt) ?? now - i;
  const updatedAt = num(raw.updatedAt) ?? createdAt;
  const images = pruneImages(raw.images, body);
  return images ? { id, title, body, images, createdAt, updatedAt } : { id, title, body, createdAt, updatedAt };
}

/**
 * Turns whatever is saved into a valid NotesState. `saved` is `notch:notes` (null on first start after upgrade);
 * `legacy` is the old single note string (`notch:note`), migrated once when it has text.
 */
export function migrateNotes(saved: unknown, legacy: unknown, now: number): NotesState {
  if (isObj(saved) && Array.isArray(saved.notes)) {
    const seen = new Set<string>();
    const notes: NoteItem[] = [];
    for (let i = 0; i < saved.notes.length; i++) {
      const item = sanitizeNote(saved.notes[i], i, now);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      notes.push(item);
    }
    const ordered = sortNotes(notes);
    const active = typeof saved.active === "string" && seen.has(saved.active) ? saved.active : (ordered[0]?.id ?? null);
    const preview = saved.preview === false ? false : true;
    return { notes, active, preview };
  }
  if (typeof legacy === "string" && legacy.trim().length > 0) {
    const item: NoteItem = { id: "legacy", title: "", body: cleanBody(legacy), createdAt: now, updatedAt: now };
    return { notes: [item], active: item.id, preview: true };
  }
  return { notes: [], active: null, preview: true };
}

/** Most recently edited first, with newest created as tie-breaker. */
export function sortNotes(notes: NoteItem[]): NoteItem[] {
  return [...notes].sort((a, b) => (b.updatedAt !== a.updatedAt ? b.updatedAt - a.updatedAt : b.createdAt - a.createdAt));
}

/** Whether a note has neither title nor body text. */
export function isEmptyNote(item: Pick<NoteItem, "title" | "body">): boolean {
  return !item.title.trim() && !item.body.trim();
}

/** The selected note, falling back to the most recently updated note when `active` is stale, or null when empty. */
export function activeNote(state: NotesState): NoteItem | null {
  if (state.active !== null) {
    const found = state.notes.find((n) => n.id === state.active);
    if (found) return found;
  }
  return sortNotes(state.notes)[0] ?? null;
}

/**
 * Adds a new empty note and selects it. If the currently active note is already completely empty,
 * reuses it instead of piling up blank entries.
 */
export function createNote(state: NotesState, id: string, now: number): NotesState {
  const current = activeNote(state);
  if (current && isEmptyNote(current)) {
    return state.active === current.id ? state : { ...state, active: current.id };
  }
  const item: NoteItem = { id, title: "", body: "", createdAt: now, updatedAt: now };
  return { ...state, notes: [item, ...state.notes], active: id };
}

/** Updates a note's title and/or body, prunes unreferenced images, and bumps `updatedAt`. */
export function updateNote(state: NotesState, id: string, patch: { title?: string; body?: string }, now: number): NotesState {
  const idx = state.notes.findIndex((n) => n.id === id);
  if (idx === -1) return state;
  const prev = state.notes[idx];
  const title = patch.title !== undefined ? cleanTitle(patch.title) : prev.title;
  const body = patch.body !== undefined ? cleanBody(patch.body) : prev.body;
  if (title === prev.title && body === prev.body) return state;
  const images = patch.body !== undefined ? pruneImages(prev.images, body) : prev.images;
  const next: NoteItem = images
    ? { id: prev.id, title, body, images, createdAt: prev.createdAt, updatedAt: now }
    : { id: prev.id, title, body, createdAt: prev.createdAt, updatedAt: now };
  const notes = state.notes.slice();
  notes[idx] = next;
  return { ...state, notes };
}

/** Registers a local compressed data-URL image on `id` and updates `body` when provided. */
export function addNoteImage(state: NotesState, id: string, imgId: string, dataUrl: string, nextBody: string, now: number): NotesState {
  if (!dataUrl.startsWith("data:image/") || dataUrl.length > MAX_IMAGE_DATA_LEN) return state;
  const idx = state.notes.findIndex((n) => n.id === id);
  if (idx === -1) return state;
  const prev = state.notes[idx];
  const body = cleanBody(nextBody);
  const merged = { ...(prev.images ?? {}), [imgId]: dataUrl };
  const images = pruneImages(merged, body);
  const next: NoteItem = images
    ? { id: prev.id, title: prev.title, body, images, createdAt: prev.createdAt, updatedAt: now }
    : { id: prev.id, title: prev.title, body, createdAt: prev.createdAt, updatedAt: now };
  const notes = state.notes.slice();
  notes[idx] = next;
  return { ...state, notes };
}

/** Deletes a note and selects the neighboring note in display order (or null if none remain). */
export function removeNote(state: NotesState, id: string): NotesState {
  const ordered = sortNotes(state.notes);
  const pos = ordered.findIndex((n) => n.id === id);
  if (pos === -1) return state;
  const notes = state.notes.filter((n) => n.id !== id);
  if (state.active !== id) return { ...state, notes };
  const next = ordered[pos + 1] ?? ordered[pos - 1] ?? null;
  return { ...state, notes, active: next?.id ?? null };
}

/** First non-empty line of a note's body with formatting markers removed, for the sidebar preview. */
export function notePreview(item: Pick<NoteItem, "body">): string {
  return noteLine(stripFormatting(item.body));
}

/** One-line preview for the taskbar Note widget: active note's title if set, otherwise its first body line. */
export function noteBarLine(state: unknown): string {
  if (!isObj(state) || !Array.isArray(state.notes)) return "";
  const valid = migrateNotes(state, null, 0);
  const current = activeNote(valid);
  if (!current) return "";
  const title = noteLine(current.title);
  return title || notePreview(current);
}
