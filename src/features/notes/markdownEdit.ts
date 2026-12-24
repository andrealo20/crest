// Pure Markdown text edits used when the WYSIWYG preview is toggled off (raw Markdown textarea mode).

import { stripFormatting } from "./richHtml.ts";

export interface MarkdownEdit {
  from: number;
  to: number;
  insert: string;
  start: number;
  end: number;
}

const WRAP: Record<string, string> = {
  bold: "**",
  italic: "*",
  underline: "__",
  strikeThrough: "~~",
  code: "`",
};

const HEADING_PREFIX: Record<string, string> = {
  heading1: "# ",
  heading2: "## ",
  heading3: "### ",
  heading4: "#### ",
  heading5: "##### ",
  heading6: "###### ",
  heading: "## ",
};

const LINE_PREFIX: Record<string, string> = {
  insertUnorderedList: "- ",
  insertOrderedList: "1. ",
  check: "- [ ] ",
  quote: "> ",
};

/** Computes a range edit for a toolbar command inside a raw Markdown textarea. */
export function applyMarkdownCommand(text: string, selStart: number, selEnd: number, command: string): MarkdownEdit | null {
  const wrap = WRAP[command];
  if (wrap) {
    const selected = text.slice(selStart, selEnd);
    const len = wrap.length;
    // Unwrap if already wrapped right around the selection.
    if (selStart >= len && text.slice(selStart - len, selStart) === wrap && text.slice(selEnd, selEnd + len) === wrap) {
      return { from: selStart - len, to: selEnd + len, insert: selected, start: selStart - len, end: selEnd - len };
    }
    const insert = `${wrap}${selected}${wrap}`;
    return { from: selStart, to: selEnd, insert, start: selStart + len, end: selStart + len + selected.length };
  }

  if (command in HEADING_PREFIX || command === "paragraph") {
    const lineStart = text.lastIndexOf("\n", Math.max(0, selStart - 1)) + 1;
    const lineEndRaw = text.indexOf("\n", selEnd);
    const lineEnd = lineEndRaw === -1 ? text.length : lineEndRaw;
    const block = text.slice(lineStart, lineEnd);
    const lines = block.split("\n");
    const want = command === "paragraph" ? "" : HEADING_PREFIX[command];
    const allHave = want !== "" && lines.every((l) => l.startsWith(want));
    const next = lines
      .map((l) => {
        const stripped = l.replace(/^#{1,6} /, "");
        return allHave || !want ? stripped : `${want}${stripped}`;
      })
      .join("\n");
    const delta = next.length - block.length;
    return {
      from: lineStart,
      to: lineEnd,
      insert: next,
      start: Math.max(lineStart, selStart + (lines.length === 1 ? delta : 0)),
      end: Math.max(lineStart, selEnd + delta),
    };
  }

  const prefix = LINE_PREFIX[command];
  if (prefix) {
    const lineStart = text.lastIndexOf("\n", Math.max(0, selStart - 1)) + 1;
    const lineEndRaw = text.indexOf("\n", selEnd);
    const lineEnd = lineEndRaw === -1 ? text.length : lineEndRaw;
    const block = text.slice(lineStart, lineEnd);
    const lines = block.split("\n");
    const allHave = lines.every((l) => l.startsWith(prefix));
    const next = lines
      .map((l, idx) => {
        if (allHave) return l.slice(prefix.length);
        if (command === "insertOrderedList") return `${idx + 1}. ${l}`;
        return `${prefix}${l}`;
      })
      .join("\n");
    const delta = next.length - block.length;
    return {
      from: lineStart,
      to: lineEnd,
      insert: next,
      start: Math.max(lineStart, selStart + (lines.length === 1 ? delta : 0)),
      end: Math.max(lineStart, selEnd + delta),
    };
  }

  if (command === "clear") {
    if (selStart === selEnd) {
      const lineStart = text.lastIndexOf("\n", Math.max(0, selStart - 1)) + 1;
      const lineEndRaw = text.indexOf("\n", selStart);
      const lineEnd = lineEndRaw === -1 ? text.length : lineEndRaw;
      const line = text.slice(lineStart, lineEnd);
      const clean = stripFormatting(line);
      return { from: lineStart, to: lineEnd, insert: clean, start: lineStart + clean.length, end: lineStart + clean.length };
    }
    const clean = stripFormatting(text.slice(selStart, selEnd));
    return { from: selStart, to: selEnd, insert: clean, start: selStart, end: selStart + clean.length };
  }

  return null;
}

/** Indents or outdents selected lines (or inserts 2 spaces at caret) on Tab / Shift+Tab in raw Markdown mode. */
export function tabMarkdownEdit(text: string, selStart: number, selEnd: number, shift: boolean): MarkdownEdit {
  const indent = "  ";
  if (selStart === selEnd && !shift) {
    return { from: selStart, to: selEnd, insert: indent, start: selStart + indent.length, end: selStart + indent.length };
  }
  const lineStart = text.lastIndexOf("\n", Math.max(0, selStart - 1)) + 1;
  const lineEndRaw = text.indexOf("\n", selEnd);
  const lineEnd = lineEndRaw === -1 ? text.length : lineEndRaw;
  const block = text.slice(lineStart, lineEnd);
  const lines = block.split("\n");
  const next = lines
    .map((l) => (shift ? l.replace(/^ {1,2}|\t/, "") : `${indent}${l}`))
    .join("\n");
  const delta = next.length - block.length;
  return {
    from: lineStart,
    to: lineEnd,
    insert: next,
    start: Math.max(lineStart, selStart + (lines.length === 1 ? delta : 0)),
    end: Math.max(lineStart, selEnd + delta),
  };
}

/** Builds a range edit that inserts a Markdown image reference on its own line. */
export function insertMarkdownImage(text: string, selStart: number, selEnd: number, ref: string, alt: string): MarkdownEdit {
  const safeAlt = alt.replace(/[\[\]\r\n]/g, "").trim();
  const lead = selStart > 0 && text[selStart - 1] !== "\n" ? "\n" : "";
  const trail = selEnd < text.length && text[selEnd] !== "\n" ? "\n" : "";
  const insert = `${lead}![${safeAlt}](${ref})${trail}`;
  const pos = selStart + insert.length;
  return { from: selStart, to: selEnd, insert, start: pos, end: pos };
}
