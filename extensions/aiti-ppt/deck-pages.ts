/**
 * deck-pages.ts - byte-level page operations for a `.ppt.html` deck.
 *
 * All writes stream the untouched byte ranges and splice only the affected
 * slide span(s), then atomically replace the file via rename. Callers re-index
 * the deck afterwards; narration blocks are synced by the API layer.
 */
import { closeSync, openSync, readFileSync, readSync, renameSync, statSync, writeSync } from "node:fs";
import { readDeckRange } from "./deck-index.ts";
import type { DeckManifest } from "./deck-index.ts";

export const BLANK_SLIDE_HTML = `<section class="slide" data-pptx-notes="">
  <h2 style="font-size:64px;line-height:1.2;margin:0 0 24px;">新的一页</h2>
  <p style="font-size:36px;line-height:1.6;margin:0 0 20px;">在这里输入本页内容，双击文字可直接编辑。</p>
</section>`;

/** Copy bytes [start, end) from srcFd into dstFd. */
function copyBytes(srcFd: number, dstFd: number, start: number, end: number): void {
  if (end <= start) return;
  const chunk = Buffer.allocUnsafe(1 << 20);
  let off = start;
  while (off < end) {
    const n = readSync(srcFd, chunk, 0, Math.min(chunk.length, end - off), off);
    if (n <= 0) break;
    let w = 0;
    while (w < n) w += writeSync(dstFd, chunk, w, n - w);
    off += n;
  }
}

function writeAll(fd: number, buf: Buffer, offset: number): void {
  let w = 0;
  while (w < buf.length) w += writeSync(fd, buf, w, buf.length - w);
  void offset;
}

/** Replace one byte range of the file with `replacement` using an atomic rename. */
function spliceFile(file: string, start: number, end: number, replacement: string): void {
  const total = statSync(file).size;
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const src = openSync(file, "r");
  const dst = openSync(tmp, "w");
  try {
    copyBytes(src, dst, 0, start);
    const b = Buffer.from(replacement, "utf8");
    if (b.length) writeAll(dst, b, 0);
    copyBytes(src, dst, end, total);
  } finally {
    closeSync(src);
    closeSync(dst);
  }
  renameSync(tmp, file);
}

/** Insert a slide right after `afterIndex` (or at the start when -1). Returns the inserted byte offset. */
export function insertDeckSlide(file: string, manifest: DeckManifest, afterIndex: number, slideHtml: string): number {
  const html = String(slideHtml || "").trim();
  if (!html) throw new Error("slide html is required");
  let at: number;
  if (afterIndex < 0) {
    at = manifest.slides.length ? manifest.slides[0].start : manifest.prefixEnd;
  } else {
    const sp = manifest.slides[afterIndex];
    if (!sp) throw new Error("slide index out of range");
    at = sp.end;
  }
  spliceFile(file, at, at, `\n${html}\n`);
  return at;
}

/** Delete one slide's byte span. Caller must enforce the minimum-one-slide rule. */
export function deleteDeckSlide(file: string, manifest: DeckManifest, index: number): void {
  const sp = manifest.slides[index];
  if (!sp) throw new Error("slide index out of range");
  spliceFile(file, sp.start, sp.end, "");
}

/** Return the closing `>` index of the opening tag that starts at `html[start]`. */
function findTagEnd(html: string, start: number): number {
  let quote: string | null = null;
  for (let i = start + 1; i < html.length; i++) {
    const c = html[i];
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === ">") return i;
  }
  return -1;
}

/** Set or remove `data-pptx-hidden="1"` on the root tag of a slide HTML fragment. */
export function setSlideHiddenAttr(slideHtml: string, hidden: boolean): string {
  const lead = slideHtml.search(/</);
  if (lead < 0) return slideHtml;
  const tagEnd = findTagEnd(slideHtml, lead);
  if (tagEnd < 0) return slideHtml;
  const openTag = slideHtml.slice(lead, tagEnd + 1);
  const attrRe = /\sdata-pptx-hidden(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/i;
  let nextTag: string;
  if (hidden) {
    if (attrRe.test(openTag)) nextTag = openTag.replace(attrRe, ' data-pptx-hidden="1"');
    else {
      const selfClose = /\/\s*>$/.test(openTag);
      nextTag = selfClose
        ? openTag.replace(/\/\s*>$/, ' data-pptx-hidden="1" />')
        : openTag.replace(/>$/, ' data-pptx-hidden="1">');
    }
  } else {
    nextTag = openTag.replace(attrRe, "");
  }
  return slideHtml.slice(0, lead) + nextTag + slideHtml.slice(tagEnd + 1);
}

/** Toggle the hidden marker of one slide in place (atomic). */
export function setDeckSlideHidden(file: string, manifest: DeckManifest, index: number, hidden: boolean): boolean {
  const sp = manifest.slides[index];
  if (!sp) throw new Error("slide index out of range");
  const raw = readDeckRange(file, sp.start, sp.end).toString("utf8");
  const next = setSlideHiddenAttr(raw, hidden);
  if (next === raw) return false;
  spliceFile(file, sp.start, sp.end, next);
  return true;
}

/** Read a slide's raw HTML (with `var(--ppt-img-N)` references intact). */
export function readSlideRaw(file: string, manifest: DeckManifest, index: number): string {
  const sp = manifest.slides[index];
  if (!sp) throw new Error("slide index out of range");
  return readDeckRange(file, sp.start, sp.end).toString("utf8");
}

/** Pure narration update after inserting a new page after `index`. */
export function narrationAfterInsert(narration: any, index: number, copy: boolean): any {
  if (!narration || !Array.isArray(narration.slides)) return narration;
  const slides = narration.slides.slice();
  const src = slides[index];
  const at = Math.max(0, Math.min(slides.length, index + 1));
  if (copy) {
    const clone = src && typeof src === "object" ? JSON.parse(JSON.stringify(src)) : { text: "", durationMs: 0 };
    slides.splice(at, 0, clone);
  } else {
    slides.splice(at, 0, { text: "", durationMs: 0 });
  }
  return { ...narration, slides };
}

/** Pure narration update after deleting page `index`. */
export function narrationAfterDelete(narration: any, index: number): any {
  if (!narration || !Array.isArray(narration.slides)) return narration;
  if (index < 0 || index >= narration.slides.length) return narration;
  const slides = narration.slides.slice();
  slides.splice(index, 1);
  return { ...narration, slides };
}

void readFileSync;
