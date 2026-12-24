import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BODY_LIMIT,
  TITLE_LIMIT,
  activeNote,
  addNoteImage,
  createNote,
  isEmptyNote,
  migrateNotes,
  noteBarLine,
  notePreview,
  removeNote,
  sortNotes,
  updateNote,
  type NoteItem,
  type NotesState,
} from "./model.ts";

const item = (id: string, p: Partial<NoteItem> = {}): NoteItem => ({
  id,
  title: "",
  body: "",
  createdAt: 0,
  updatedAt: 0,
  ...p,
});

test("legacy single note migrates once when it has text; empty or missing stays empty", () => {
  const migrated = migrateNotes(null, "Buy milk\nBread", 5000);
  assert.equal(migrated.notes.length, 1);
  assert.equal(migrated.active, "legacy");
  assert.deepEqual(migrated.notes[0], {
    id: "legacy",
    title: "",
    body: "Buy milk\nBread",
    createdAt: 5000,
    updatedAt: 5000,
  });

  assert.deepEqual(migrateNotes(null, "   \n\t ", 5000), { notes: [], active: null, preview: true });
  assert.deepEqual(migrateNotes(null, null, 5000), { notes: [], active: null, preview: true });
  assert.deepEqual(migrateNotes(undefined, 123, 5000), { notes: [], active: null, preview: true });
});

test("saved state is sanitized, deduplicated, clamped, and recovers stale active id", () => {
  const saved = {
    active: "missing",
    notes: [
      { id: "a", title: "Line1\nLine2", body: "Hello", createdAt: 10, updatedAt: 20 },
      { id: "a", title: "Duplicate", body: "Ignored", createdAt: 30, updatedAt: 40 },
      { id: "b", title: "x".repeat(TITLE_LIMIT + 20), body: "World", createdAt: 5, updatedAt: 50 },
      "junk",
      null,
    ],
  };
  const state = migrateNotes(saved, "ignored legacy", 100);
  assert.equal(state.notes.length, 2);
  assert.equal(state.notes[0].title, "Line1 Line2");
  assert.equal(state.notes[1].title.length, TITLE_LIMIT);
  // Falls back to most recently updated note ("b", updatedAt 50).
  assert.equal(state.active, "b");
  assert.equal(activeNote(state)?.id, "b");

  const huge = migrateNotes(null, "a".repeat(BODY_LIMIT + 10), 1);
  assert.equal(huge.notes[0].body.length, BODY_LIMIT);
});

test("createNote prepends and selects new note, but reuses an already empty active note", () => {
  const s0: NotesState = { notes: [], active: null };
  const s1 = createNote(s0, "n1", 100);
  assert.equal(s1.notes.length, 1);
  assert.equal(s1.active, "n1");
  assert.equal(isEmptyNote(s1.notes[0]), true);

  // Calling createNote again while the active note is blank does not spawn a second blank note.
  const s2 = createNote(s1, "n2", 200);
  assert.equal(s2, s1);

  const s3 = updateNote(s2, "n1", { title: "Ideas" }, 250);
  const s4 = createNote(s3, "n2", 300);
  assert.equal(s4.notes.length, 2);
  assert.equal(s4.active, "n2");
  assert.deepEqual(sortNotes(s4.notes).map((n) => n.id), ["n2", "n1"]);
});

test("updateNote edits title and body, bumps updatedAt, strips title newlines, and skips no-ops", () => {
  const s0: NotesState = { notes: [item("a", { title: "Old", body: "Text", createdAt: 10, updatedAt: 10 })], active: "a" };
  const noop = updateNote(s0, "a", { title: "Old", body: "Text" }, 50);
  assert.equal(noop, s0);

  const missing = updateNote(s0, "nope", { title: "X" }, 50);
  assert.equal(missing, s0);

  const edited = updateNote(s0, "a", { title: "New\r\nTitle", body: "Updated" }, 99);
  assert.equal(edited.notes[0].title, "New Title");
  assert.equal(edited.notes[0].body, "Updated");
  assert.equal(edited.notes[0].updatedAt, 99);
  assert.equal(edited.notes[0].createdAt, 10);
});

test("removeNote deletes individual note and moves active to neighbor or null", () => {
  const s0: NotesState = {
    active: "mid",
    notes: [
      item("old", { createdAt: 1, updatedAt: 1 }),
      item("mid", { createdAt: 2, updatedAt: 2 }),
      item("top", { createdAt: 3, updatedAt: 3 }),
    ],
  };
  // Deleting an inactive note keeps current active.
  const s1 = removeNote(s0, "old");
  assert.equal(s1.active, "mid");
  assert.deepEqual(s1.notes.map((n) => n.id), ["mid", "top"]);

  // Deleting active note at the bottom of display order moves to previous ("top").
  const s2 = removeNote(s1, "mid");
  assert.equal(s2.active, "top");

  // Deleting the last note leaves active null.
  const s3 = removeNote(s2, "top");
  assert.deepEqual(s3, { notes: [], active: null });
});

test("notePreview strips list and inline markers and noteBarLine prefers active title over body", () => {
  assert.equal(notePreview(item("a", { body: "- [ ] **First** item\nSecond" })), "First item");
  assert.equal(notePreview(item("a", { body: "## Heading *here*" })), "Heading here");
  assert.equal(notePreview(item("a", { body: "1. Ordered step" })), "Ordered step");
  assert.equal(notePreview(item("a", { body: "   \n  " })), "");

  const withTitle: NotesState = {
    active: "a",
    notes: [item("a", { title: "Sprint plan", body: "- Task one", updatedAt: 10 })],
  };
  assert.equal(noteBarLine(withTitle), "Sprint plan");

  const untitled: NotesState = {
    active: "a",
    notes: [item("a", { title: "   ", body: "- [ ] Buy coffee\nOther", updatedAt: 10 })],
  };
  assert.equal(noteBarLine(untitled), "Buy coffee");

  assert.equal(noteBarLine({ notes: [], active: null }), "");
  assert.equal(noteBarLine("corrupt"), "");
});

test("addNoteImage stores local images and updateNote prunes unreferenced ones", () => {
  const s0: NotesState = { notes: [item("n1", { body: "Hi", createdAt: 1, updatedAt: 1 })], active: "n1", preview: true };
  const s1 = addNoteImage(s0, "n1", "img1", "data:image/webp;base64,AAAA", "Hi\n![pic](note-img:img1)", 20);
  assert.equal(s1.notes[0].images?.img1, "data:image/webp;base64,AAAA");
  assert.equal(s1.notes[0].body, "Hi\n![pic](note-img:img1)");

  // Removing the reference from body automatically prunes the stored image.
  const s2 = updateNote(s1, "n1", { body: "Hi" }, 30);
  assert.equal(s2.notes[0].images, undefined);

  // Non-image data URLs are ignored.
  const bad = addNoteImage(s0, "n1", "bad", "https://evil.example/x.png", "![x](note-img:bad)", 40);
  assert.equal(bad, s0);
});
