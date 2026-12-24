import { createStore } from "../../lib/store";
import { activeNote, addNoteImage, createNote, migrateNotes, removeNote, updateNote, type NotesState } from "./model";

const KEY = "notch:notes";
/** The single note of Crest 1.5.0 and earlier. Read once to migrate, never written or deleted, so an older version still finds it. */
const LEGACY_KEY = "notch:note";

function readRaw(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

const hadState = readRaw(KEY) !== null;

/** All notes and the active id, saved as they are typed. Shared across windows by the Notes tool and the bar's Note preview. */
export const notes = createStore<NotesState>({ notes: [], active: null, preview: true }, { persist: "notes" });
notes.set((s) => migrateNotes(hadState ? s : null, hadState ? null : readRaw(LEGACY_KEY), Date.now()));

export const noteActions = {
  /** Creates a new note (or focuses the current empty note) and returns its id. */
  create(): string | null {
    const id = crypto.randomUUID();
    notes.set((s) => createNote(s, id, Date.now()));
    return activeNote(notes.get())?.id ?? null;
  },
  select(id: string) {
    notes.set((s) => (s.active === id || !s.notes.some((n) => n.id === id) ? s : { ...s, active: id }));
  },
  setTitle(id: string, title: string) {
    notes.set((s) => updateNote(s, id, { title }, Date.now()));
  },
  setBody(id: string, body: string) {
    notes.set((s) => updateNote(s, id, { body }, Date.now()));
  },
  addImage(id: string, imgId: string, dataUrl: string, nextBody: string) {
    notes.set((s) => addNoteImage(s, id, imgId, dataUrl, nextBody, Date.now()));
  },
  setPreview(preview: boolean) {
    notes.set((s) => ((s.preview !== false) === preview ? s : { ...s, preview }));
  },
  remove(id: string) {
    notes.set((s) => removeNote(s, id));
  },
};
