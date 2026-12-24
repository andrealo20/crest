import { test } from "node:test";
import assert from "node:assert/strict";
import { referencedImageIds, richLineStart, richToHtml, richToText, stripFormatting } from "./richHtml.ts";

test("richToHtml renders inline and block Markdown safely and escapes raw HTML", () => {
  const text = [
    "# Main",
    "### Sprint plan",
    "###### Footnote",
    "Normal **bold** *italic* __under__ ~~old~~ `code` [Crest](https://example.com)",
    "> Keep <script> literal",
    "---",
    "- Bullet **item**",
    "1. First",
    "- [x] Done",
  ].join("\n");

  const html = richToHtml(text);
  assert.ok(html.includes("<h1>Main</h1>"), html);
  assert.ok(html.includes("<h3>Sprint plan</h3>"), html);
  assert.ok(html.includes("<h6>Footnote</h6>"), html);
  assert.ok(html.includes("<strong>bold</strong>"), html);
  assert.ok(html.includes("<em>italic</em>"), html);
  assert.ok(html.includes("<u>under</u>"), html);
  assert.ok(html.includes("<s>old</s>"), html);
  assert.ok(html.includes("<code>code</code>"), html);
  assert.ok(html.includes('<a href="https://example.com" data-note-href="https://example.com">Crest</a>'), html);
  assert.ok(html.includes("<blockquote>Keep &lt;script&gt; literal</blockquote>"), html);
  assert.ok(html.includes('<hr data-note-hr="1" />'), html);
  assert.ok(html.includes("<ul><li>Bullet <strong>item</strong></li></ul>"), html);
  assert.ok(html.includes("<ol><li>First</li></ol>"), html);
  assert.ok(html.includes('<ul data-check><li data-done>Done</li></ul>'), html);

  assert.equal(richToText(html), text);
});

test("inline code protects Markdown symbols inside backticks", () => {
  const html = richToHtml("Use `**not bold**` and **bold**");
  assert.equal(html, "<div>Use <code>**not bold**</code> and <strong>bold</strong></div>");
  assert.equal(richToText(html), "Use `**not bold**` and **bold**");
});

test("empty or br-only inline formatting tags after Tab/Enter in lists emit no stray asterisks", () => {
  assert.equal(richToText("<div>Hello <strong></strong>world</div>"), "Hello world");
  assert.equal(richToText("<div><b>Bold</b> and <i>Italic</i></div>"), "**Bold** and *Italic*");
  // Regression for nested checklist item carrying an empty italic <br> after Enter + Tab.
  assert.equal(
    richToText('<ul data-check><li><i>as</i></li><ul data-check><li><i><br></i></li></ul></ul>'),
    "- [ ] *as*\n  - [ ] ",
  );
  // Trailing <br> inside an italic span stays outside the closing `*`.
  assert.equal(richToText('<ul data-check><li><i>as<br></i></li></ul>'), "- [ ] *as*");
  assert.equal(richToText("<div><b>   <br>  </b></div>"), "   \n  ");
});

test("fenced code blocks and local note-img images round-trip cleanly", () => {
  const imgData = "data:image/png;base64,AAAA";
  const text = ["```", "const x = 1;", "```", "![photo](note-img:p1)"].join("\n");
  const html = richToHtml(text, { p1: imgData });
  assert.ok(html.includes('<pre data-code-block="1">const x = 1;</pre>'), html);
  assert.ok(html.includes('data-note-img="note-img:p1"'), html);
  assert.ok(html.includes('data-note-img-replace="1"') && html.includes('data-note-img-del="1"'), html);
  assert.ok(html.includes(`src="${imgData}"`), html);
  assert.equal(richToText(html), text);
  assert.deepEqual([...referencedImageIds(text)], ["p1"]);

  // Unknown note-img id stays literal text instead of emitting a broken <img>.
  const missing = richToHtml("![photo](note-img:gone)", {});
  assert.ok(!missing.includes("<img"), missing);
});

test("richLineStart matches list, heading, and quote prefixes", () => {
  assert.equal(richLineStart("-"), "insertUnorderedList");
  assert.equal(richLineStart("1."), "insertOrderedList");
  assert.equal(richLineStart("[]"), "check");
  assert.equal(richLineStart(">"), "quote");
  assert.equal(richLineStart("#"), "heading1");
  assert.equal(richLineStart("##"), "heading2");
  assert.equal(richLineStart("###"), "heading3");
  assert.equal(richLineStart("####"), "heading4");
  assert.equal(richLineStart("#####"), "heading5");
  assert.equal(richLineStart("######"), "heading6");
  assert.equal(richLineStart("hello"), null);
});

test("stripFormatting removes block, link, image, and inline markers for clean previews and word counts", () => {
  assert.equal(stripFormatting("### **Launch** *plan*"), "Launch plan");
  assert.equal(stripFormatting("> __Important__ ~~old~~ `cmd` [site](https://a.b)"), "Important old cmd site");
  assert.equal(stripFormatting("- [ ] **Buy** milk"), "Buy milk");
  assert.equal(stripFormatting("![cover](note-img:p1)"), "cover");
  assert.equal(stripFormatting("![](note-img:p1)"), "");
});
