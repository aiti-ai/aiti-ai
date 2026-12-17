/**
 * export-docx pure helpers: frontmatter, HTML normalization, image sniffing/resolution.
 *
 * Run: node --experimental-strip-types --test extensions/aiti-editor/client/src/export-docx.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const {
  splitFrontmatter, frontmatterToYamlFence, sniffImageType, resolveImageHref,
  normalizeHtmlForDocx, normalizeSvgSize, isSvgPayload, decodeEntities, planTableOfContents, fencedCodeRanges, extractLeadingTitle, normalizeCssColor, taskMarkersToSymbols,
} = await import("./export-docx.ts");

test("splitFrontmatter keeps metadata, body and the raw block", () => {
  const md = "---\ntitle: demo\ntags: [a, b]\n---\n# Heading\n\ntext";
  const r = splitFrontmatter(md);
  assert.equal(r.body, "# Heading\n\ntext");
  assert.equal(r.raw, "title: demo\ntags: [a, b]");
  assert.equal(r.meta.title, "demo");
  assert.equal(r.meta.tags, "a, b");
});

test("splitFrontmatter leaves documents without frontmatter untouched", () => {
  const plain = splitFrontmatter("# Heading\n\n---\n");
  assert.equal(plain.body, "# Heading\n\n---\n");
  assert.equal(plain.raw, null);
  // An unterminated block is a horizontal rule, not frontmatter.
  const open = splitFrontmatter("---\ntitle: demo\n");
  assert.equal(open.raw, null);
  assert.equal(open.body, "---\ntitle: demo\n");
});

test("splitFrontmatter handles CRLF input", () => {
  const r = splitFrontmatter("---\r\ntitle: demo\r\n---\r\nbody");
  assert.equal(r.body, "body");
  assert.equal(r.meta.title, "demo");
});

test("frontmatterToYamlFence outlasts backtick runs in the body", () => {
  const fence = frontmatterToYamlFence("title: demo\n```\nx\n```");
  assert.match(fence, /^`{4}yaml\n/);
  assert.match(fence, /\n`{4}$/);
  assert.equal(frontmatterToYamlFence("  "), "");
});

test("sniffImageType recognizes the Word-supported formats by magic bytes", () => {
  assert.equal(sniffImageType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])), "png");
  assert.equal(sniffImageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), "jpg");
  assert.equal(sniffImageType(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])), "gif");
  assert.equal(sniffImageType(new Uint8Array([0x42, 0x4d, 0x36])), "bmp");
  assert.equal(sniffImageType(new TextEncoder().encode("<svg xmlns=...>")), null);
  assert.equal(sniffImageType(new Uint8Array()), null);
});

test("isSvgPayload recognizes SVG text (with prolog) and rejects binary", () => {
  const enc = new TextEncoder();
  assert.equal(isSvgPayload(enc.encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), true);
  assert.equal(isSvgPayload(enc.encode('<?xml version="1.0"?>\n<!-- x -->\n<svg viewBox="0 0 1 1"/>')), true);
  assert.equal(isSvgPayload(enc.encode("not an image")), false);
  assert.equal(isSvgPayload(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), false);
});

test("resolveImageHref keeps absolute/data URLs and resolves relative ones", () => {
  assert.equal(resolveImageHref("https://x.test/a.png", null), "https://x.test/a.png");
  assert.equal(resolveImageHref("data:image/png;base64,AA==", null), "data:image/png;base64,AA==");
  assert.equal(resolveImageHref("img/a.png", "https://x.test/base/"), "https://x.test/base/img/a.png");
  assert.equal(resolveImageHref("/img/a.png", "https://x.test/base/"), "https://x.test/img/a.png");
  assert.equal(resolveImageHref("img/a.png", null), null); // no base -> skip, never guess
  assert.equal(resolveImageHref("  ", "https://x.test/"), null);
});

test("normalizeSvgSize fills missing dimensions from the viewBox and caps the side", () => {
  const a = normalizeSvgSize('<svg viewBox="0 0 120 40"></svg>');
  assert.equal(a.width, 120);
  assert.equal(a.height, 40);
  assert.match(a.svg, /width="120"/);
  assert.match(a.svg, /height="40"/);
  const b = normalizeSvgSize('<svg width="100%" height="100%" viewBox="0 0 4000 1000"></svg>');
  assert.equal(b.width, 2000);
  assert.equal(b.height, 500);
  // No explicit size: browsers use a 300px default width with the viewBox ratio.
  const c = normalizeSvgSize('<svg viewBox="0 0 120 60"></svg>', 2000, 300);
  assert.equal(c.width, 300);
  assert.equal(c.height, 150);
  // Nested shape width/height must not be mistaken for the root's.
  const d = normalizeSvgSize('<svg viewBox="0 0 160 80"><rect width="156" height="76"/></svg>', 2000, 300);
  assert.equal(d.width, 300);
  assert.equal(d.height, 150);
});

test("decodeEntities handles named and numeric entities", () => {
  assert.equal(decodeEntities("a &amp; b &lt;c&gt; &#65; &#x42; &nbsp;"), "a & b <c> A B  ");
});

test("normalizeHtmlForDocx converts inline formatting instead of leaking tags", () => {
  const out = normalizeHtmlForDocx('x <b>bold</b> <i>it</i> <s>del</s> <code>c</code><br>next');
  assert.match(out, /\*\*bold\*\*/);
  assert.match(out, /\*it\*/);
  assert.match(out, /~~del~~/);
  assert.match(out, /`c`/);
  assert.match(out, /\n/);
  assert.doesNotMatch(out, /<(b|i|s|code|br)>/);
});

test("normalizeHtmlForDocx keeps link/image content and drops unknown tags", () => {
  const out = normalizeHtmlForDocx('<a href="https://x.test">x</a> <img src="a.png" alt="A"> <span style="color:red">red</span> <div>block</div>');
  assert.match(out, /\[x\]\(https:\/\/x\.test\)/);
  assert.match(out, /!\[A\]\(a\.png\)/);
  assert.match(out, /red/);
  assert.match(out, /block/);
  assert.doesNotMatch(out, /<a |<img |<span|<div>/);
});

test("normalizeHtmlForDocx converts simple HTML tables and lists", () => {
  const table = normalizeHtmlForDocx("<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>");
  assert.match(table, /\| A \| B \|/);
  assert.match(table, /\| --- \| --- \|/);
  assert.match(table, /\| 1 \| 2 \|/);
  const ul = normalizeHtmlForDocx("<ul><li>one</li><li>two</li></ul>");
  assert.match(ul, /- one/);
  assert.match(ul, /- two/);
  const ol = normalizeHtmlForDocx("<ol><li>one</li><li>two</li></ol>");
  assert.match(ol, /1\. one/);
  assert.match(ol, /2\. two/);
});

test("normalizeHtmlForDocx keeps markdown autolinks and existing markdown", () => {
  const out = normalizeHtmlForDocx("# T\n\n<https://x.test> and **md**");
  assert.match(out, /<https:\/\/x\.test>/);
  assert.match(out, /\*\*md\*\*/);
  assert.match(out, /^# T/);
});

test("extractLeadingTitle pulls a leading H1 out of the body", () => {
  const r = extractLeadingTitle("\n\n# Title\n\nbody\n\n## Section\n");
  assert.equal(r.title, "# Title");
  assert.equal(r.rest.includes("# Title"), false);
  assert.equal(r.rest.includes("## Section"), true);
  // Not a title: no leading H1 (content first, or the first heading is deeper).
  assert.equal(extractLeadingTitle("intro\n\n# Later").title, null);
  assert.equal(extractLeadingTitle("## Section").title, null);
});

test("fencedCodeRanges covers fenced blocks and skips inline code", () => {
  const md = "a\n```js\nx\n```\nb\n~~~\ny\n~~~\n`z`\n";
  const ranges = fencedCodeRanges(md);
  assert.equal(ranges.length, 2);
  assert.match(md.slice(ranges[0][0], ranges[0][1]), /x/);
  assert.match(md.slice(ranges[1][0], ranges[1][1]), /y/);
  assert.doesNotMatch(md.slice(ranges[0][0], ranges[1][1]), /`z`/);
});

test("planTableOfContents removes an explicit marker", () => {
  const p = planTableOfContents("# A\n\n[TOC]\n\ntext");
  assert.equal(p.toc, true);
  assert.equal(p.markdown.includes("[TOC]"), false);
});

test("planTableOfContents auto-enables for 2+ headings and not for 1", () => {
  assert.equal(planTableOfContents("# A\n\n## B\n\n### C").toc, true);
  assert.equal(planTableOfContents("# A\n\n## B").toc, true);
  assert.equal(planTableOfContents("# A").toc, false);
});

test("planTableOfContents pre-builds plain-text entries up to level 3", () => {
  const p = planTableOfContents("# **Bold** title\n\n## [Link](https://x.test) `code`\n\n### Sub\n\n#### Deep");
  assert.deepEqual(p.entries, [
    { title: "Bold title", level: 1 },
    { title: "Link code", level: 2 },
    { title: "Sub", level: 3 },
  ]);
});

test("planTableOfContents ignores markers and headings inside fences", () => {
  const md = "```md\n# not a heading\n[TOC]\n```\n\n# real";
  const p = planTableOfContents(md);
  assert.equal(p.headings, 1);
  assert.equal(p.toc, false);
  assert.match(p.markdown, /\[TOC\]/);
});

test("normalizeCssColor converts rgb/rgba to hex and keeps other values", () => {
  assert.deepEqual(normalizeCssColor("rgb(51, 51, 51)"), { value: "#333333", alpha: undefined });
  assert.deepEqual(normalizeCssColor("rgba(255, 0, 16, 0.5)"), { value: "#ff0010", alpha: "0.5" });
  assert.deepEqual(normalizeCssColor("#abcdef"), { value: "#abcdef" });
  assert.deepEqual(normalizeCssColor("none"), { value: "none" });
});

test("normalizeHtmlForDocx leaves fenced and inline code untouched", () => {
  const out = normalizeHtmlForDocx("```html\n<b>x</b>\n```\n\nuse `<i>y</i>`");
  assert.match(out, /<b>x<\/b>/);
  assert.match(out, /<i>y<\/i>/);
});

test("taskMarkersToSymbols keeps checkboxes as text and skips code", () => {
  assert.equal(taskMarkersToSymbols("- [x] done\n- [ ] todo"), "- ☑ done\n- ☐ todo");
  assert.equal(taskMarkersToSymbols("- [x] 1. numbered"), "- ☑ 1. numbered");
  assert.equal(taskMarkersToSymbols("```\n- [x] code\n```"), "```\n- [x] code\n```");
});
