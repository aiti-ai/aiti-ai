/**
 * deck-index.ts - streaming index of a single-file `.ppt.html` deck.
 *
 * Splits a deck into byte ranges (prefix / per-slide spans / suffix) without
 * reading the whole file into memory, and extracts:
 *  - `:root{--ppt-img-N:url("data:...")}` declarations from the importer's
 *    `<style id="ppt-deck-image-vars-...">` block into a sidecar file, so page
 *    chunks can inline only the images they actually reference;
 *  - per-slide `<ppt-narration>` elements (script text, timing, subtitle, audio source)
 *    and the `data-pptx-notes` per slide;
 *  - short per-slide text briefs (for narration drafts).
 *
 * Everything is cached under `cacheDir` keyed by path + mtime + size (the cache
 * is regenerable and safe to delete).
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";

export interface SlideNarration {
  source: "tts" | "record" | "upload";
  src?: string;
  duration?: number;
  audioDuration?: number;
  mime?: string;
  recorded?: string;
  subtitle?: string;
  text: string;
}
export interface SlideSpan { start: number; end: number; notes: string; text: string; hidden?: boolean; narration?: SlideNarration | null }
export interface VarDef { name: string; offset: number; len: number }
export interface VarSpan { start: number; end: number }

export const DECK_MARKER_PREFIX = "<!-- aiti-ppt-deck:";
export const DECK_MARKER_VERSION = 1;
export const DECK_AI_HINT_PREFIX = "<!-- aiti-ppt-deck-ai:";
export const DECK_AI_HINT_VERSION = 2;
export const DECK_AI_HINT_SPEC_URL = "https://aiti.pw/guide/ppt-html-spec.html";

/** Byte-0 marker line for `.ppt.html` files (P1b): an HTML comment, parsed as a comment by deck-index. */
export function deckMarkerLine(version = DECK_MARKER_VERSION): string {
  return `${DECK_MARKER_PREFIX}${version} -->`;
}

/** True when text starts with the deck marker (a UTF-8 BOM is tolerated). */
export function hasDeckMarker(text: string): boolean {
  const s = String(text ?? "").replace(/^\uFEFF/, "");
  return s.startsWith(DECK_MARKER_PREFIX);
}

/**
 * Prepend the marker at byte 0 (idempotent). A leading BOM is removed so the
 * marker really is offset 0; already-marked content (any version) is returned
 * unchanged. Legacy decks without the marker remain valid — callers only use
 * this on newly written/updated files.
 */
export function withDeckMarker(html: string, version = DECK_MARKER_VERSION): string {
  let s = String(html ?? "");
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  if (s.startsWith(DECK_MARKER_PREFIX)) return s;
  return `${deckMarkerLine(version)}\n${s}`;
}

/** Versioned AI authoring note placed after the doctype; full spec is on aiti.pw. */
export function deckAiHintBlock(version = DECK_AI_HINT_VERSION): string {
  return `${DECK_AI_HINT_PREFIX}${version}
  AI authoring note: this is a .ppt.html slide deck (aiti-ppt v1). Each slide is one .slide
  block, fixed 1920x1080 px (or the imported native size), position:relative; overflow:hidden.
  Use fixed-px layout, real text elements and data-pptx-notes="..." for speaker notes.
  Images: https (CORS), relative asset paths or data: URI. Narration: per-slide <ppt-narration>
  custom elements (script text + timing/subtitle + audio source).
  Elements (optional): ppt-background / ppt-header / ppt-footer / ppt-page-number / ppt-narration
  in slides (attributes are the config); run scripts/ppt-elements.mjs sync after manual edits.
  Keep this note and the byte-0 deck marker; leave the data-aiti-player block untouched.
  Full spec: ${DECK_AI_HINT_SPEC_URL}
-->`;
}

/** Normalize a deck header: byte-0 marker + one current AI hint right after the doctype. */
export function withDeckHeader(html: string, version = DECK_MARKER_VERSION): string {
  let s = String(html ?? "");
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  if (!s.startsWith(DECK_MARKER_PREFIX)) s = `${deckMarkerLine(version)}\n${s}`;
  s = s.replace(/<!-- aiti-ppt-deck-ai:[\s\S]*?-->[ \t]*\r?\n?/g, "");
  const hint = deckAiHintBlock();
  const doctype = /<!DOCTYPE\s+html[^>]*>/i.exec(s);
  // Fall back to the line after the byte-0 marker when the doctype is missing.
  const at = doctype ? doctype.index + doctype[0].length : s.indexOf("-->") + 3;
  const rest = s.slice(at).replace(/^\r?\n/, "");
  return `${s.slice(0, at)}\n${hint}${rest ? `\n${rest}` : ""}`;
}

export interface DeckManifest {
  path: string;
  bytes: number;
  mtimeMs: number;
  slideCount: number;
  prefixEnd: number;
  suffixStart: number;
  slides: SlideSpan[];
  varDefs: VarDef[];
  varSpans: VarSpan[];
  hasAudio: boolean;
  narrations: Array<SlideNarration | null>;
  indexMs: number;
  varsFile: string;
  hasVars: boolean;
  legacy?: boolean;
}

const RAW_TEXT_TAGS = new Set(["script", "style", "textarea", "title"]);
const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
/** Custom chrome elements whose text must not leak into narration/AI slide briefs. */
const CHROME_TEXT_TAGS = new Set(["ppt-background", "ppt-header", "ppt-footer", "ppt-page-number", "ppt-narration"]);

class ByteReader {
  fd: number;
  buf: Buffer = Buffer.alloc(0);
  pos = 0; // absolute offset of buf[0]
  eof = false;

  constructor(fd: number) { this.fd = fd; }

  readMore(): boolean {
    if (this.eof) return false;
    const chunk = Buffer.allocUnsafe(1 << 18);
    const n = readSync(this.fd, chunk, 0, chunk.length, null);
    if (n <= 0) { this.eof = true; return false; }
    const piece = chunk.subarray(0, n);
    this.buf = this.buf.length ? Buffer.concat([this.buf, piece]) : Buffer.from(piece);
    return true;
  }

  /** Ensure at least n bytes are buffered (unless EOF); returns true when satisfied. */
  ensure(n: number): boolean {
    while (this.buf.length < n && !this.eof) this.readMore();
    return this.buf.length >= n;
  }

  consume(n: number): Buffer {
    const out = this.buf.subarray(0, n);
    const copy = Buffer.from(out);
    this.buf = this.buf.subarray(n);
    this.pos += n;
    return copy;
  }

  /** Consume everything currently buffered. */
  consumeAll(): Buffer {
    return this.consume(this.buf.length);
  }
}

function parseAttrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  // tag is latin1 string of the raw tag bytes (attributes are ASCII/UTF-8 bytes)
  const re = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let m: RegExpExecArray | null;
  // skip tag name
  const first = tag.search(/\s/);
  if (first < 0) return out;
  re.lastIndex = first;
  while ((m = re.exec(tag))) {
    const key = m[1].toLowerCase();
    const raw = m[2] ?? m[3] ?? m[4] ?? "";
    out[key] = Buffer.from(raw, "latin1").toString("utf8");
  }
  return out;
}

function decodeEntities(s: string): string {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&").replace(/&nbsp;/g, " ");
}

function collapseText(s: string): string {
  return decodeEntities(s).replace(/\s+/g, " ").trim();
}

interface ScanResult {
  slides: SlideSpan[];
  prefixEnd: number;
  suffixStart: number;
  varDefs: VarDef[];
  varSpans: VarSpan[];
  hasAudio: boolean;
  hasVars: boolean;
}

function normalizeNarrationAttrs(attrs: Record<string, string>, text = ""): SlideNarration {
  const raw = String(attrs.source || "tts").trim().toLowerCase();
  const source: SlideNarration["source"] = raw === "record" || raw === "upload" ? raw : "tts";
  const out: SlideNarration = { source, text };
  const src = String(attrs.src || "").trim();
  if (src) out.src = src;
  const duration = /^\d+$/.test(String(attrs.duration || "").trim()) ? Number(attrs.duration) : 0;
  if (duration > 0) out.duration = duration;
  const audioDuration = /^\d+$/.test(String(attrs["audio-duration"] || "").trim()) ? Number(attrs["audio-duration"]) : 0;
  if (audioDuration > 0) out.audioDuration = audioDuration;
  if (attrs.mime) out.mime = String(attrs.mime).trim();
  if (attrs.recorded) out.recorded = String(attrs.recorded).trim();
  if (attrs.subtitle) out.subtitle = decodeEntities(attrs.subtitle);
  return out;
}

/** Parse our `<style id="ppt-deck-image-vars-...">` content and stream var values into varsFd. */
function extractVarDeclarations(content: string, varsFd: number, defs: VarDef[], baseOffset: number): void {
  let offset = baseOffset;
  const n = content.length;
  let i = 0;
  let pending = "";
  while (i < n) {
    const start = content.indexOf("--", i);
    if (start < 0) break;
    const colon = content.indexOf(":", start + 2);
    if (colon < 0) break;
    const name = content.slice(start + 2, colon).trim();
    if (!/^[A-Za-z0-9_-]+$/.test(name)) { i = start + 2; continue; }
    let j = colon + 1;
    while (j < n && /\s/.test(content[j])) j++;
    if (content.slice(j, j + 4) === "url(") {
      j += 4;
      while (j < n && /\s/.test(content[j])) j++;
      const q = content[j];
      if (q === '"' || q === "'") {
        const close = content.indexOf(q + ")", j + 1);
        if (close > j) {
          const value = content.slice(j, close + 2); // url("data:...")
          const bytes = Buffer.from(value, "latin1");
          writeSync(varsFd, bytes);
          defs.push({ name, offset, len: bytes.length });
          offset += bytes.length;
          i = close + 2;
          continue;
        }
      }
    }
    // unknown declaration: skip to next ';'
    const semi = content.indexOf(";", j);
    i = semi < 0 ? n : semi + 1;
  }
  void pending;
}

function scanDeckFile(file: string, varsFile: string): ScanResult {
  const fd = openSync(file, "r");
  const varsFd = openSync(varsFile, "w");
  const reader = new ByteReader(fd);
  const stack: string[] = [];
  let inSlide = false;
  let slideStart = 0;
  let slideDepth = -1;
  let slideTag = "";
  let slideNotes = "";
  let slideHidden = false;
  let slideText = "";
  let slideTextCapped = false;
  let slideNarration: SlideNarration | null = null;
  let slideNarrationRaw = "";
  let inNarration = false;
  let chromeTextDepth = 0;
  const slides: SlideSpan[] = [];
  const varDefs: VarDef[] = [];
  const varSpans: VarSpan[] = [];
  let hasAudio = false;
  let prefixEnd = -1;
  let hasVars = false;

  let pendingTagLen = 0;
  let foundClose = false;

  const appendText = (bytes: Buffer) => {
    if (!inSlide || !bytes.length) return;
    if (inNarration) {
      if (slideNarrationRaw.length < 8000) slideNarrationRaw += bytes.toString("latin1");
      return;
    }
    if (slideTextCapped || chromeTextDepth > 0) return;
    const remaining = 4096 - slideText.length;
    if (remaining <= 0) { slideTextCapped = true; return; }
    const slice = bytes.length > remaining ? bytes.subarray(0, remaining) : bytes;
    slideText += slice.toString("latin1");
    if (slideText.length >= 4096) slideTextCapped = true;
  };

  const startSlide = (tagName: string, attrs: Record<string, string>) => {
    inSlide = true;
    slideStart = reader.pos - (pendingTagLen); // set by caller before consume? handled via param below
    slideDepth = stack.length;
    slideTag = tagName;
    slideNotes = attrs["data-pptx-notes"] || "";
    slideHidden = attrs["data-pptx-hidden"] === "1";
    slideText = "";
    slideTextCapped = false;
    slideNarration = null;
    slideNarrationRaw = "";
    inNarration = false;
    chromeTextDepth = 0;
  };
  const endSlide = (endOffset: number) => {
    if (!inSlide) return;
    chromeTextDepth = 0;
    if (prefixEnd < 0) prefixEnd = slideStart;
    const decodedText = Buffer.from(slideText, "latin1").toString("utf8");
    if (inNarration && slideNarration) {
      const rawText = Buffer.from(slideNarrationRaw, "latin1").toString("utf8");
      slideNarration = { ...slideNarration, text: decodeEntities(rawText.replace(/<[^>]*>/g, "")).trim() };
    }
    if (slideNarration && slideNarration.src) hasAudio = true;
    slides.push({ start: slideStart, end: endOffset, notes: slideNotes, text: collapseText(decodedText).slice(0, 600), hidden: slideHidden, narration: slideNarration });
    inSlide = false;
    slideDepth = -1;
    slideTag = "";
  };

  /** Read the current tag starting at '<' in reader.buf; returns parsed tag string + kind. */
  const readTag = (): { kind: "start" | "end" | "comment" | "decl" | "text"; name: string; tag: string; attrs: Record<string, string>; selfClose: boolean } | null => {
    if (!reader.ensure(2)) return null;
    const b1 = reader.buf[1];
    if (b1 === 0x21) { // <!
      if (reader.ensure(4) && reader.buf[2] === 0x2d && reader.buf[3] === 0x2d) {
        // comment: find -->
        while (true) {
          const idx = reader.buf.indexOf("-->");
          if (idx >= 0) {
            reader.consume(idx + 3);
            return { kind: "comment", name: "", tag: "", attrs: {}, selfClose: false };
          }
          if (!reader.readMore()) { reader.consumeAll(); return null; }
        }
      }
      // doctype / declaration: find '>'
      while (true) {
        const idx = reader.buf.indexOf(">");
        if (idx >= 0) { reader.consume(idx + 1); return { kind: "decl", name: "", tag: "", attrs: {}, selfClose: false }; }
        if (!reader.readMore()) { reader.consumeAll(); return null; }
      }
    }
    const isEnd = b1 === 0x2f;
    // scan until '>' outside quotes
    let j = isEnd ? 2 : 1;
    let quote = 0;
    while (true) {
      if (j >= reader.buf.length) {
        if (!reader.readMore()) break;
      }
      const c = reader.buf[j];
      if (quote) { if (c === quote) quote = 0; j++; continue; }
      if (c === 0x22 || c === 0x27) { quote = c; j++; continue; }
      if (c === 0x3e) { j++; break; }
      j++;
    }
    const tagBuf = reader.consume(j);
    const tag = tagBuf.toString("latin1");
    const m = /^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9:-]*)/.exec(tag);
    if (!m) return { kind: "text", name: "", tag, attrs: {}, selfClose: false };
    const name = m[2].toLowerCase();
    const selfClose = /\/\s*>$/.test(tag) || VOID_TAGS.has(name);
    const attrs = parseAttrs(tag);
    return { kind: m[1] === "/" ? "end" : "start", name, tag, attrs, selfClose };
  };

  try {
    while (true) {
      if (!reader.buf.length && !reader.readMore()) break;
      const lt = reader.buf.indexOf("<");
      if (lt < 0) {
        appendText(reader.consumeAll());
        continue;
      }
      if (lt > 0) appendText(reader.consume(lt));
      const tagStartOffset = reader.pos;
      const tagInfo = readTag();
      if (!tagInfo) break;
      if (tagInfo.kind === "comment" || tagInfo.kind === "decl") continue;
      if (tagInfo.kind === "text") continue;
      const { kind, name, attrs, selfClose } = tagInfo;
      if (kind === "start") {
        if (CHROME_TEXT_TAGS.has(name) && !selfClose) chromeTextDepth++;
        if (inSlide && name === "ppt-narration" && !slideNarration) {
          slideNarration = normalizeNarrationAttrs(attrs, "");
          slideNarrationRaw = "";
          if (!selfClose) inNarration = true;
        }
        const cls = attrs["class"] || "";
        const isSlideClass = /(^|\s)slide(\s|$)/.test(cls);
        if (name === "body" || name === "html") {
          // remember close offsets later on end tag
        }
        if (isSlideClass && !inSlide) {
          pendingTagLen = reader.pos - tagStartOffset;
          startSlide(name, attrs);
        }
        if (!selfClose) stack.push(name);
        if (selfClose && inSlide && slideDepth === stack.length - 1) {
          // <div class="slide" /> (rare)
        }
        if (isSlideClass && selfClose && inSlide) endSlide(reader.pos);
        if (name === "script" || name === "style" || name === "textarea" || name === "title") {
          // raw text element: resolve until matching close tag
          const isVarStyle = name === "style" && /^ppt-deck-image-vars/i.test(attrs["id"] || "");
          const closeNeedle = `</${name}`;
          const contentChunks: Buffer[] = [];
          const keepChunk = (chunk: Buffer) => {
            if (isVarStyle && chunk.length) contentChunks.push(chunk);
          };
          while (true) {
            if (!reader.buf.length && !reader.readMore()) break;
            const lt = reader.buf.indexOf("<");
            if (lt < 0) {
              keepChunk(reader.consumeAll());
              if (!reader.readMore()) break;
              continue;
            }
            if (lt > 0) { keepChunk(reader.consume(lt)); continue; }
            // buffer starts with '<': compare a possible close tag (case-insensitive)
            reader.ensure(closeNeedle.length + 1);
            if (reader.buf.length >= closeNeedle.length &&
                reader.buf.subarray(0, closeNeedle.length).toString("latin1").toLowerCase() === closeNeedle) {
              reader.consume(closeNeedle.length);
              while (true) {
                const gt = reader.buf.indexOf(">");
                if (gt >= 0) { reader.consume(gt + 1); break; }
                if (!reader.readMore()) { reader.consumeAll(); break; }
              }
              break;
            }
            keepChunk(reader.consume(1));
          }
          if (isVarStyle) {
            hasVars = true;
            varSpans.push({ start: tagStartOffset, end: reader.pos });
            const text = Buffer.concat(contentChunks).toString("latin1");
            extractVarDeclarations(text, varsFd, varDefs, varDefs.length ? varDefs[varDefs.length - 1].offset + varDefs[varDefs.length - 1].len : 0);
          }
          // pop raw element from stack
          const idx = stack.lastIndexOf(name);
          if (idx >= 0) stack.length = idx;
          void contentChunks;
          continue;
        }
      } else if (kind === "end") {
        if (CHROME_TEXT_TAGS.has(name)) chromeTextDepth = Math.max(0, chromeTextDepth - 1);
        if (name === "ppt-narration" && inNarration) {
          inNarration = false;
          if (slideNarration) {
            const rawText = Buffer.from(slideNarrationRaw, "latin1").toString("utf8");
            slideNarration = { ...slideNarration, text: decodeEntities(rawText.replace(/<[^>]*>/g, "")).trim() };
          }
        }
        const idx = stack.lastIndexOf(name);
        if (idx >= 0) {
          const depthBefore = stack.length;
          stack.length = idx;
          if (inSlide && name === slideTag && depthBefore - 1 === slideDepth) {
            endSlide(reader.pos);
          }
        }
      }
    }
    if (inSlide) endSlide(reader.pos);
    const fileBytes = reader.pos;
    if (prefixEnd < 0) prefixEnd = fileBytes;
    const suffixStart = slides.length ? slides[slides.length - 1].end : prefixEnd;
    return {
      slides, prefixEnd, suffixStart,
      varDefs, varSpans, hasAudio, hasVars,
    };
  } finally {
    closeSync(fd);
    closeSync(varsFd);
  }
}

function cachePaths(cacheDir: string, file: string): { json: string; vars: string } {
  mkdirSync(cacheDir, { recursive: true });
  const hash = createHash("sha1").update(path.resolve(file)).digest("hex").slice(0, 20);
  return { json: path.join(cacheDir, `deck-${hash}.json`), vars: path.join(cacheDir, `deck-${hash}.vars`) };
}

const inflight = new Map<string, Promise<DeckManifest>>();

/** Index (or reuse the cached index of) a `.ppt.html` file. */
export async function indexDeckFile(file: string, cacheDir: string): Promise<DeckManifest> {
  const st = statSync(file);
  const cp = cachePaths(cacheDir, file);
  try {
    const cached = JSON.parse(readFileSync(cp.json, "utf8")) as DeckManifest;
    if (cached && cached.mtimeMs === st.mtimeMs && cached.bytes === st.size && (!cached.hasVars || existsSync(cp.vars)) && Array.isArray(cached.narrations)) {
      return cached;
    }
  } catch { /* rebuild */ }
  const key = path.resolve(file);
  const running = inflight.get(key);
  if (running) return running;
  const p = (async () => {
    const t0 = Date.now();
    const scan = scanDeckFile(file, cp.vars);
    const manifest: DeckManifest = {
      path: file,
      bytes: st.size,
      mtimeMs: st.mtimeMs,
      slideCount: scan.slides.length,
      prefixEnd: scan.prefixEnd,
      suffixStart: scan.suffixStart,
      slides: scan.slides,
      varDefs: scan.varDefs,
      varSpans: scan.varSpans,
      hasAudio: scan.hasAudio,
      narrations: scan.slides.map((s) => s.narration || null),
      hasVars: scan.hasVars,
      varsFile: cp.vars,
      indexMs: Date.now() - t0,
    };
    try { writeFileSync(cp.json, JSON.stringify(manifest)); } catch { /* cache write is best-effort */ }
    return manifest;
  })();
  inflight.set(key, p);
  try { return await p; } finally { inflight.delete(key); }
}

export function readDeckRange(file: string, start: number, end: number): Buffer {
  const len = Math.max(0, end - start);
  if (!len) return Buffer.alloc(0);
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(len);
    let off = 0;
    while (off < len) {
      const n = readSync(fd, buf, off, len - off, start + off);
      if (n <= 0) break;
      off += n;
    }
    return off === len ? buf : buf.subarray(0, off);
  } finally {
    closeSync(fd);
  }
}

/** Subtract var-style spans from [start, end) ranges. */
export function subtractVarSpans(start: number, end: number, varSpans: VarSpan[]): Array<{ start: number; end: number }> {
  let ranges = [{ start, end }];
  for (const v of varSpans) {
    if (v.end <= start || v.start >= end) continue;
    const next: Array<{ start: number; end: number }> = [];
    for (const r of ranges) {
      if (v.end <= r.start || v.start >= r.end) { next.push(r); continue; }
      if (v.start > r.start) next.push({ start: r.start, end: v.start });
      if (v.end < r.end) next.push({ start: v.end, end: r.end });
    }
    ranges = next;
  }
  return ranges;
}

/** Read a deck region (prefix/suffix) with image-var style blocks removed. */
export function readDeckRegion(file: string, start: number, end: number, varSpans: VarSpan[]): Buffer {
  const ranges = subtractVarSpans(start, end, varSpans);
  if (!ranges.length) return Buffer.alloc(0);
  const parts = ranges.map((r) => readDeckRange(file, r.start, r.end));
  return parts.length === 1 ? parts[0] : Buffer.concat(parts);
}

/** Resolve `var(--ppt-img-N)` references inside one slide HTML against the manifest's var store. */
export function resolveSlideVars(html: string, manifest: DeckManifest, cache: Map<string, string>): string {
  if (!manifest.varDefs.length || !html.includes("var(")) return html;
  const defs = new Map(manifest.varDefs.map((d) => [d.name, d]));
  let varsFd: number | null = null;
  const valueOf = (name: string): string | null => {
    const cached = cache.get(name);
    if (cached !== undefined) return cached;
    const def = defs.get(name);
    if (!def) return null;
    try {
      if (varsFd === null) varsFd = openSync(manifest.varsFile, "r");
      const buf = Buffer.allocUnsafe(def.len);
      let off = 0;
      while (off < def.len) {
        const n = readSync(varsFd, buf, off, def.len - off, def.offset + off);
        if (n <= 0) break;
        off += n;
      }
      const val = normalizeVarCssValue(buf.subarray(0, off).toString("latin1"));
      cache.set(name, val);
      return val;
    } catch { return null; }
  };
  try {
    return html.replace(/var\(--([A-Za-z0-9_-]+)\)/g, (all, name) => valueOf(name) || all);
  } finally {
    if (varsFd !== null) try { closeSync(varsFd); } catch { /* ignore */ }
  }
}

/** Normalize a stored image-var value into a valid CSS url(...) token. */
function normalizeVarCssValue(raw: string): string {
  const v = String(raw || "").trim();
  if (!v) return "";
  if (/^url\(/i.test(v)) return v;
  if ((v[0] === '"' || v[0] === "'") && v.endsWith(")")) return `url(${v.slice(0, -1)})`;
  return `url(${v})`;
}

/** Short content hash used as an optimistic-lock token for one slide's raw HTML. */
export function slideHtmlHash(html: string): string {
  return createHash("sha1").update(String(html ?? ""), "utf8").digest("hex").slice(0, 16);
}

/** Build the :root CSS declarations for image vars referenced by one slide's raw HTML. */
export function collectSlideVarsCss(html: string, manifest: DeckManifest): string {
  if (!manifest.varDefs.length || !html.includes("var(")) return "";
  const refs = new Set<string>();
  const re = /var\(--([A-Za-z0-9_-]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) refs.add(m[1]);
  if (!refs.size) return "";
  const defs = new Map(manifest.varDefs.map((d) => [d.name, d]));
  const decls: string[] = [];
  let varsFd: number | null = null;
  try {
    for (const name of refs) {
      const def = defs.get(name);
      if (!def) continue;
      if (varsFd === null) varsFd = openSync(manifest.varsFile, "r");
      const buf = Buffer.allocUnsafe(def.len);
      let off = 0;
      while (off < def.len) {
        const n = readSync(varsFd, buf, off, def.len - off, def.offset + off);
        if (n <= 0) break;
        off += n;
      }
      const value = normalizeVarCssValue(buf.subarray(0, off).toString("latin1"));
      if (value) decls.push(`--${name}:${value};`);
    }
  } catch {
    /* missing vars sidecar: render without images */
  } finally {
    if (varsFd !== null) try { closeSync(varsFd); } catch { /* ignore */ }
  }
  return decls.length ? `:root{${decls.join("")}}` : "";
}


/** Replace one slide's byte span in place (streamed + atomic rename). */
export function patchDeckSlide(file: string, manifest: DeckManifest, index: number, slideHtml: string): void {
  const sp = manifest.slides[index];
  if (!sp) throw new Error("slide index out of range");
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const src = openSync(file, "r");
  const dst = openSync(tmp, "w");
  const chunk = Buffer.allocUnsafe(1 << 20);
  const copyRange = (start: number, end: number) => {
    let off = start;
    while (off < end) {
      const n = readSync(src, chunk, 0, Math.min(chunk.length, end - off), off);
      if (n <= 0) break;
      let w = 0;
      while (w < n) w += writeSync(dst, chunk, w, n - w);
      off += n;
    }
  };
  try {
    copyRange(0, sp.start);
    const b = Buffer.from(slideHtml, "utf8");
    let w = 0;
    while (w < b.length) w += writeSync(dst, b, w, b.length - w);
    copyRange(sp.end, manifest.bytes);
  } finally {
    closeSync(src);
    closeSync(dst);
  }
  renameSync(tmp, file);
}
