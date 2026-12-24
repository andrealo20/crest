import { test } from "node:test";
import assert from "node:assert/strict";
import { applyMarkdownCommand, insertMarkdownImage, tabMarkdownEdit } from "./markdownEdit.ts";

const apply = (text: string, edit: ReturnType<typeof applyMarkdownCommand>) => {
  assert.ok(edit);
  return {
    text: text.slice(0, edit.from) + edit.insert + text.slice(edit.to),
    start: edit.start,
    end: edit.end,
  };
};

test("inline commands wrap and unwrap selections cleanly", () => {
  const r1 = apply("hello world", applyMarkdownCommand("hello world", 6, 11, "bold"));
  assert.equal(r1.text, "hello **world**");
  assert.equal(r1.text.slice(r1.start, r1.end), "world");

  // Running bold again unwraps it.
  const r2 = apply(r1.text, applyMarkdownCommand(r1.text, r1.start, r1.end, "bold"));
  assert.equal(r2.text, "hello world");

  // Empty selection inserts pair and places caret inside.
  const r3 = apply("hi ", applyMarkdownCommand("hi ", 3, 3, "code"));
  assert.equal(r3.text, "hi ``");
  assert.equal(r3.start, 4);
  assert.equal(r3.end, 4);
});

test("line prefix commands toggle heading, lists, checklist, quote, and clear formatting", () => {
  const r1 = apply("item", applyMarkdownCommand("item", 2, 2, "check"));
  assert.equal(r1.text, "- [ ] item");

  const r2 = apply(r1.text, applyMarkdownCommand(r1.text, 8, 8, "check"));
  assert.equal(r2.text, "item");

  const r3 = apply("a\nb", applyMarkdownCommand("a\nb", 0, 3, "insertOrderedList"));
  assert.equal(r3.text, "1. a\n2. b");

  const r4 = apply("### **Title**", applyMarkdownCommand("### **Title**", 0, 13, "clear"));
  assert.equal(r4.text, "Title");

  // Switching heading sizes replaces the previous prefix cleanly, and paragraph strips it.
  const h1 = apply("Title", applyMarkdownCommand("Title", 2, 2, "heading1"));
  assert.equal(h1.text, "# Title");
  const h2 = apply(h1.text, applyMarkdownCommand(h1.text, 4, 4, "heading2"));
  assert.equal(h2.text, "## Title");
  const h3 = apply(h2.text, applyMarkdownCommand(h2.text, 4, 4, "heading3"));
  assert.equal(h3.text, "### Title");
  const h6 = apply(h3.text, applyMarkdownCommand(h3.text, 5, 5, "heading6"));
  assert.equal(h6.text, "###### Title");
  const p = apply(h6.text, applyMarkdownCommand(h6.text, 8, 8, "paragraph"));
  assert.equal(p.text, "Title");
});

test("insertMarkdownImage places image reference cleanly on its own line", () => {
  const edit = insertMarkdownImage("hello", 5, 5, "note-img:abc", "pic[1]");
  assert.equal("hello".slice(0, edit.from) + edit.insert + "hello".slice(edit.to), "hello\n![pic1](note-img:abc)");
});

test("tabMarkdownEdit indents and outdents plain lines without leaving the field", () => {
  const r1 = apply("hello", tabMarkdownEdit("hello", 5, 5, false));
  assert.equal(r1.text, "hello  ");
  assert.equal(r1.start, 7);

  const r2 = apply("  hello", tabMarkdownEdit("  hello", 4, 4, true));
  assert.equal(r2.text, "hello");
  assert.equal(r2.start, 2);

  const r3 = apply("a\nb", tabMarkdownEdit("a\nb", 0, 3, false));
  assert.equal(r3.text, "  a\n  b");
});
