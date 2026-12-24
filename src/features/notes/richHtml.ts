// WYSIWYG rich-text <-> plain-text Markdown conversion for the Notes editor.
// Notes stay readable plain text (with headings, **bold**, *italic*, __underline__, ~~strike~~, `code`, fenced code blocks,
// links, > quotes, --- rules, lists, checklists, and local note-img references), with zero raw HTML stored. Pure.

import { unmarked } from "./listHtml.ts";

type ListKind = "ul" | "ol" | "check";

const ITEM = /^( *)(?:- \[( |x)\] |(-) |(\d{1,9})\. )(.*)$/;
const HEADING = /^(#{1,6}) (.*)$/;
const QUOTE = /^> (.*)$/;
const HR = /^(?:---|\*\*\*)$/;
const IMG_LINE = /^!\[([^\]]*)\]\((note-img:[a-zA-Z0-9_-]+|data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+)\)$/;

const escape = (text: string) => text.replace(/[&<>]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : "&gt;"));
const escapeAttr = (text: string) => escape(text).replace(/"/g, "&quot;");
const unescapeHtml = (text: string) =>
  text.replace(/&(amp|lt|gt|quot|nbsp);/g, (_, c: string) => CHARACTERS[c]);

/** Formats inline Markdown inside already HTML-escaped text. Inline code and links are protected first so markers inside stay literal. */
function inlineToHtml(escaped: string): string {
  const tokens: string[] = [];
  const stash = (html: string) => {
    const idx = tokens.length;
    tokens.push(html);
    return `\uE000${idx}\uE001`;
  };
  let s = escaped.replace(/`([^`\n]+)`/g, (_, code: string) => stash(`<code>${code}</code>`));
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label: string, url: string) =>
    stash(`<a href="${escapeAttr(url)}" data-note-href="${escapeAttr(url)}">${label}</a>`),
  );
  s = s
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_\n]+)__/g, "<u>$1</u>")
    .replace(/~~([^~\n]+)~~/g, "<s>$1</s>")
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  return s.replace(/\uE000(\d+)\uE001/g, (_, i: string) => tokens[Number(i)]);
}

/** Resolves `note-img:<id>` against `images` or accepts inline `data:image/...` URLs; rejects anything else. */
function resolveImageSrc(ref: string, images?: Record<string, string>): string | null {
  if (ref.startsWith("note-img:")) {
    const src = images?.[ref.slice("note-img:".length)];
    return typeof src === "string" && src.startsWith("data:image/") ? src : null;
  }
  return ref.startsWith("data:image/") ? ref : null;
}

/**
 * Turns a note's plain Markdown text into safe WYSIWYG HTML for contentEditable.
 * Every tag emitted is generated here; literal `<` in user text stays escaped.
 */
export function richToHtml(text: string, images?: Record<string, string>): string {
  const open: ListKind[] = [];
  let out = "";
  const close = (depth: number) => {
    while (open.length > depth) out += open.pop() === "ol" ? "</ol>" : "</ul>";
  };

  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Fenced code block: ``` ... ```
    if (line.trim().startsWith("```")) {
      close(0);
      const codeLines: string[] = [];
      let j = i + 1;
      while (j < lines.length && !lines[j].trim().startsWith("```")) {
        codeLines.push(lines[j]);
        j++;
      }
      if (j < lines.length) {
        out += `<pre data-code-block="1">${escape(codeLines.join("\n")) || "<br>"}</pre>`;
        i = j;
        continue;
      }
    }

    const item = ITEM.exec(line);
    if (item) {
      const [, indent, tick, bullet, number, rest] = item;
      const kind: ListKind = tick !== undefined ? "check" : bullet ? "ul" : "ol";
      const depth = Math.floor(indent.length / 2) + 1;
      close(depth);
      if (open.length === depth && open[depth - 1] !== kind) close(depth - 1);
      while (open.length < depth) {
        open.push(kind);
        out += kind === "check" ? "<ul data-check>" : kind === "ul" ? "<ul>" : number === "1" || open.length < depth ? "<ol>" : `<ol start="${Number(number)}">`;
      }
      out += `<li${tick === "x" ? " data-done" : ""}>${inlineToHtml(escape(rest)) || "<br>"}</li>`;
      continue;
    }

    close(0);

    const img = IMG_LINE.exec(line.trim());
    if (img) {
      const [, alt, ref] = img;
      const src = resolveImageSrc(ref, images);
      if (src) {
        out += `<figure class="note-img-wrap" contenteditable="false" data-note-img="${escapeAttr(ref)}" data-note-alt="${escapeAttr(alt)}"><img src="${escapeAttr(src)}" alt="${escapeAttr(alt)}" /><span class="note-img-actions"><button type="button" class="note-img-btn" data-note-img-replace="1" aria-label="replace"><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 6.5A5.5 5.5 0 0 0 3.7 4.2L2.5 5.5"/><path d="M2.5 2.5v3h3"/><path d="M2.5 9.5a5.5 5.5 0 0 0 9.8 2.3l1.2-1.3"/><path d="M13.5 13.5v-3h-3"/></svg></button><button type="button" class="note-img-btn note-img-del" data-note-img-del="1" aria-label="remove"><svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg></button></span></figure>`;
        continue;
      }
    }

    if (HR.test(line.trim())) {
      out += `<hr data-note-hr="1" />`;
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      const level = heading[1].length;
      out += `<h${level}>${inlineToHtml(escape(heading[2])) || "<br>"}</h${level}>`;
      continue;
    }

    const quote = QUOTE.exec(line);
    if (quote) {
      out += `<blockquote>${inlineToHtml(escape(quote[1])) || "<br>"}</blockquote>`;
      continue;
    }

    out += `<div>${inlineToHtml(escape(line)) || "<br>"}</div>`;
  }
  close(0);
  return out;
}

const CHARACTERS: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', nbsp: "\u00A0" };
const BLOCKS = new Set(["div", "p", "ul", "ol", "li", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote"]);

const INLINE_MARK: Record<string, string> = {
  strong: "**",
  b: "**",
  em: "*",
  i: "*",
  u: "__",
  s: "~~",
  strike: "~~",
  del: "~~",
  code: "`",
};

function attrOf(attrs: string, name: string): string {
  const m = new RegExp(`\\s${name}="([^"]*)"`, "i").exec(attrs);
  return m ? unescapeHtml(m[1]) : "";
}

/**
 * Turns contentEditable HTML back into readable plain-text Markdown.
 * Drops empty/whitespace-only inline tags (preventing stray `*` after Tab/Enter in italic lists).
 */
export function richToText(html: string): string {
  const lists: { next: number | null; check: boolean }[] = [];
  const marks: { tag: string; mark: string; startLen: number }[] = [];
  let out = "";
  let inFigure = 0;
  let inPre = false;
  let preStart = 0;
  let linkHref: string | null = null;
  let linkStart = 0;

  const line = () => {
    if (out && !out.endsWith("\n")) out += "\n";
  };

  for (const [, close, rawTag, rest, text] of html.matchAll(/<(\/?)([a-z][a-z0-9]*)\b([^>]*)>|([^<]+)/gi)) {
    const name = rawTag?.toLowerCase();

    if (inFigure > 0) {
      if (name === "figure") {
        if (close) inFigure--;
        else inFigure++;
      }
      continue;
    }

    if (text !== undefined) {
      out += unescapeHtml(text.replace(/\u200B/g, ""));
      continue;
    }

    if (name === "figure" && !close) {
      const ref = attrOf(rest, "data-note-img");
      const alt = attrOf(rest, "data-note-alt").replace(/[\[\]\r\n]/g, "");
      if (ref) {
        line();
        out += `![${alt}](${ref})\n`;
      }
      inFigure = 1;
      continue;
    }

    if (name === "hr") {
      line();
      out += "---\n";
      continue;
    }

    if (name === "pre") {
      if (!close) {
        line();
        inPre = true;
        preStart = out.length;
      } else if (inPre) {
        inPre = false;
        const code = out.slice(preStart).replace(/\n$/, "");
        out = `${out.slice(0, preStart)}\`\`\`\n${code}\n\`\`\`\n`;
      }
      continue;
    }

    if (name === "br") {
      out += "\n";
      continue;
    }

    if (name === "a") {
      if (!close) {
        const href = attrOf(rest, "data-note-href") || attrOf(rest, "href");
        if (href && /^https?:\/\//i.test(href)) {
          linkHref = href;
          linkStart = out.length;
        }
      } else if (linkHref !== null) {
        const label = out.slice(linkStart).trim();
        const href = linkHref;
        linkHref = null;
        if (label) {
          out = `${out.slice(0, linkStart)}[${label}](${href})`;
        }
      }
      continue;
    }

    if (!inPre) {
      const mark = INLINE_MARK[name];
      if (mark) {
        if (!close) {
          marks.push({ tag: name, mark, startLen: out.length });
          out += mark;
        } else {
          for (let idx = marks.length - 1; idx >= 0; idx--) {
            if (marks[idx].tag === name) {
              const opened = marks.splice(idx, 1)[0];
              const inner = out.slice(opened.startLen + opened.mark.length);
              if (!inner.trim()) {
                // Empty or newline-only formatting span (e.g. `<li><i><br></i></li>`): emit no stray markers.
                out = out.slice(0, opened.startLen) + inner;
              } else {
                const lead = inner.match(/^\n+/)?.[0] ?? "";
                const trail = inner.match(/\n+$/)?.[0] ?? "";
                const mid = inner.slice(lead.length, inner.length - trail.length);
                if (!mid.trim()) {
                  out = out.slice(0, opened.startLen) + inner;
                } else {
                  out = out.slice(0, opened.startLen) + lead + opened.mark + mid + opened.mark + trail;
                }
              }
              break;
            }
          }
        }
        continue;
      }
    }

    if (BLOCKS.has(name)) {
      line();
      if (name === "ul" || name === "ol") {
        if (close) lists.pop();
        else lists.push({ next: name === "ol" ? Number(/\sstart="?(\d{1,9})/.exec(rest)?.[1] ?? 1) : null, check: /\sdata-check\b/.test(rest) });
      } else if (name === "li" && !close) {
        const list = lists.at(-1);
        const marker = list?.next != null ? `${list.next++}. ` : list?.check ? (/\sdata-done\b/.test(rest) ? "- [x] " : "- [ ] ") : "- ";
        out += "  ".repeat(Math.max(lists.length - 1, 0)) + marker;
      } else if (name === "h1" && !close) {
        out += "# ";
      } else if (name === "h2" && !close) {
        out += "## ";
      } else if (name === "h3" && !close) {
        out += "### ";
      } else if (name === "h4" && !close) {
        out += "#### ";
      } else if (name === "h5" && !close) {
        out += "##### ";
      } else if (name === "h6" && !close) {
        out += "###### ";
      } else if (name === "blockquote" && !close) {
        out += "> ";
      }
    }
  }

  // Drop any unclosed inline markers left at the tail.
  while (marks.length) {
    const opened = marks.pop()!;
    const inner = out.slice(opened.startLen + opened.mark.length);
    out = out.slice(0, opened.startLen) + inner;
  }

  return out.replace(/\n$/, "");
}

const RICH_STARTS = new Map<string, string>([
  ["-", "insertUnorderedList"],
  ["1.", "insertOrderedList"],
  ["[]", "check"],
  ["[ ]", "check"],
  [">", "quote"],
  ["#", "heading1"],
  ["##", "heading2"],
  ["###", "heading3"],
  ["####", "heading4"],
  ["#####", "heading5"],
  ["######", "heading6"],
]);

/** Block command triggered by typing a space after a line prefix: `-`, `1.`, `[]`, `>`, `#` to `######`. */
export function richLineStart(before: string): string | null {
  return RICH_STARTS.get(before) ?? null;
}

/** Extracts every referenced `note-img:<id>` image ID present in `body`. */
export function referencedImageIds(body: string): Set<string> {
  const ids = new Set<string>();
  for (const m of body.matchAll(/!\[[^\]]*\]\(note-img:([a-zA-Z0-9_-]+)\)/g)) {
    ids.add(m[1]);
  }
  return ids;
}

/** Strips list, heading, quote, image, link, and inline Markdown markers for previews and word counts. */
export function stripFormatting(text: string): string {
  return unmarked(text)
    .replace(/^```.*$/gm, "")
    .replace(/^(?:---|\*\*\*)$/gm, "")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]\n]+)\]\(https?:\/\/[^\s)]+\)/g, "$1")
    .replace(/^(?:#{1,6}|>) /gm, "")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/~~([^~\n]+)~~/g, "$1")
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1$2");
}
