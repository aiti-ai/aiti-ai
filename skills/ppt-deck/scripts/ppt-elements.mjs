#!/usr/bin/env node
/**
 * ppt-elements.mjs - deck chrome custom elements sync engine.
 *
 * Five custom elements live inside each `.slide`:
 *   <ppt-background preset color accent angle image></ppt-background>
 *   <ppt-header align>...</ppt-header>
 *   <ppt-footer align>...</ppt-footer>
 *   <ppt-page-number format mode start>2 / 10</ppt-page-number>
 *   <ppt-narration source duration audio-duration src mime recorded subtitle>text</ppt-narration>
 *     (hidden per-slide narration: script text + timing/subtitle + audio source)
 *
 * The attributes are the only configuration. Sync (run at edit time by the
 * extension and at export/publish time on a temp copy) materializes derived
 * output into the file:
 *   - page number text (cached field values, PPTX field style) + hidden attr
 *   - {title} / {date} tokens inside header/footer
 *   - background preset inline CSS (preserves other inline declarations)
 *   - normalization of narration elements (attributes + escaped script text)
 *   - a generated <style data-ppt-elements="1"> base layout block in <head>
 *
 * Everything is string based (streaming-friendly, idempotent, byte-preserving
 * outside managed regions) so it works identically in Node, JSDOM and tests.
 *
 * Usage:
 *   node scripts/ppt-elements.mjs sync <deck.ppt.html>
 *   node scripts/ppt-elements.mjs <deck.ppt.html>
 */
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

export const ELEMENT_TAGS = ["ppt-background", "ppt-header", "ppt-footer", "ppt-page-number", "ppt-narration"];
export const BACKGROUND_PRESETS = ["solid", "gradient", "paper", "dots", "grid", "blueprint", "glow", "image"];
export const PAGE_MODES = ["normal", "hold", "skip"];
export const ALIGNS = ["left", "center", "right"];
export const NARRATION_SOURCES = ["tts", "record", "upload"];

// ---------------------------------------------------------------------------
// Generic HTML string helpers
// ---------------------------------------------------------------------------

export function decodeEntities(s) {
  return String(s ?? "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
}

export function escapeHtml(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function escapeAttr(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function parseAttrs(tag) {
  const out = {};
  const space = tag.search(/\s/);
  if (space < 0) return out;
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  re.lastIndex = space;
  let m;
  while ((m = re.exec(tag))) {
    const key = m[1].toLowerCase();
    const raw = m[2] ?? m[3] ?? m[4] ?? "";
    out[key] = decodeEntities(raw);
  }
  return out;
}

/** Index of the closing `>` of a tag starting at `<` (skips quoted strings), -1 if none. */
function findTagEnd(html, start) {
  let quote = 0;
  for (let i = start + 1; i < html.length; i++) {
    const c = html.charCodeAt(i);
    if (quote) { if (c === quote) quote = 0; continue; }
    if (c === 34 || c === 39) { quote = c; continue; }
    if (c === 62) return i + 1;
  }
  return -1;
}

/** Set / remove an attribute on an opening tag string, preserving other attributes. */
export function setAttrInTag(openTag, name, value) {
  const lname = String(name).toLowerCase();
  if (value === null || value === undefined) {
    // remove attribute (and the whitespace preceding it)
    const re = new RegExp(`\\s+${lname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s"'=<>` + "`" + `]+))?`, "i");
    return openTag.replace(re, "");
  }
  const attrText = value === "" ? lname : `${lname}="${escapeAttr(value)}"`;
  const re = new RegExp(`\\s+${lname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s"'=<>` + "`" + `]+))?`, "i");
  if (re.test(openTag)) return openTag.replace(re, ` ${attrText}`);
  return openTag.replace(/\s*(\/?)\s*>$/, ` ${attrText}$1>`);
}

/** Find all paired (or self-closing) elements of a tag; depth aware, case-insensitive. */
export function findElements(html, tag) {
  const out = [];
  const lower = html.toLowerCase();
  const openTok = `<${tag}`;
  const closeTok = `</${tag}`;
  const isBoundary = (ch) => ch === ">" || ch === "/" || ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
  let i = 0;
  while (i < html.length) {
    const a = lower.indexOf(openTok, i);
    if (a < 0) break;
    if (!isBoundary(lower[a + openTok.length] || "")) { i = a + openTok.length; continue; }
    const openEnd = findTagEnd(html, a);
    if (openEnd < 0) break;
    const openTag = html.slice(a, openEnd);
    const selfClose = /\/\s*>$/.test(openTag);
    if (selfClose) {
      out.push({ tag, start: a, end: openEnd, openStart: a, openEnd, openTag, attrs: parseAttrs(openTag), innerStart: openEnd, innerEnd: openEnd, innerHtml: "", closeStart: openEnd, closeEnd: openEnd, closeTag: "", selfClosing: true });
      i = openEnd;
      continue;
    }
    let depth = 1;
    let j = openEnd;
    let closeStart = -1;
    let closeEnd = -1;
    while (depth > 0) {
      const no = lower.indexOf(openTok, j);
      const nc = lower.indexOf(closeTok, j);
      if (nc < 0) break;
      if (no >= 0 && no < nc && isBoundary(lower[no + openTok.length] || "")) {
        const oe = findTagEnd(html, no);
        if (oe < 0) break;
        if (!/\/\s*>$/.test(html.slice(no, oe))) depth++;
        j = oe;
        continue;
      }
      if (!isBoundary(lower[nc + closeTok.length] || "")) { j = nc + closeTok.length; continue; }
      const ce = findTagEnd(html, nc);
      if (ce < 0) break;
      depth--;
      if (depth === 0) { closeStart = nc; closeEnd = ce; break; }
      j = ce;
    }
    if (closeStart < 0) break;
    out.push({
      tag, start: a, end: closeEnd, openStart: a, openEnd, openTag, attrs: parseAttrs(openTag),
      innerStart: openEnd, innerEnd: closeStart, innerHtml: html.slice(openEnd, closeStart),
      closeStart, closeEnd, closeTag: html.slice(closeStart, closeEnd), selfClosing: false,
    });
    i = closeEnd;
  }
  return out;
}

function replaceRanges(html, replacements) {
  if (!replacements.length) return html;
  const sorted = [...replacements].sort((a, b) => b.start - a.start);
  let out = html;
  for (const r of sorted) out = out.slice(0, r.start) + r.text + out.slice(r.end);
  return out;
}

// ---------------------------------------------------------------------------
// Inline style helpers
// ---------------------------------------------------------------------------

export function parseStyleDeclarations(style) {
  const list = [];
  const src = String(style ?? "");
  let cur = "";
  let depth = 0;
  const flush = () => {
    const part = cur.trim();
    cur = "";
    if (!part) return;
    const colon = part.indexOf(":");
    if (colon < 0) return;
    const prop = part.slice(0, colon).trim().toLowerCase();
    const value = part.slice(colon + 1).trim();
    if (!prop || !value) return;
    list.push({ prop, value });
  };
  for (const ch of src) {
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if (ch === ";" && depth === 0) { flush(); continue; }
    cur += ch;
  }
  flush();
  return list;
}

/** Merge updates into an inline style string, preserving unmanaged declarations. */
export function mergeInlineStyle(existing, updates) {
  const map = new Map();
  for (const d of parseStyleDeclarations(existing)) map.set(d.prop, d.value);
  for (const [k, v] of Object.entries(updates || {})) {
    const prop = String(k).toLowerCase();
    if (v === null || v === undefined) map.delete(prop);
    else map.set(prop, String(v));
  }
  return [...map.entries()].map(([k, v]) => `${k}: ${v}`).join("; ");
}

// ---------------------------------------------------------------------------
// Slide scanner (mirrors the extension deck-index scanner, string based)
// ---------------------------------------------------------------------------

const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const RAW_TAGS = new Set(["script", "style", "textarea", "title"]);

export function scanSlides(html) {
  const slides = [];
  const stack = [];
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    if (html.startsWith("<!--", lt)) { const e = html.indexOf("-->", lt + 4); i = e < 0 ? html.length : e + 3; continue; }
    if (html.startsWith("<!", lt) || html.startsWith("<?", lt)) { const e = html.indexOf(">", lt); i = e < 0 ? html.length : e + 1; continue; }
    const j = findTagEnd(html, lt);
    if (j < 0) break;
    const tag = html.slice(lt, j);
    const m = /^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9:-]*)/.exec(tag);
    if (!m) { i = j; continue; }
    const closing = m[1] === "/";
    const name = m[2].toLowerCase();
    const selfClose = /\/\s*>$/.test(tag) || VOID_TAGS.has(name);
    if (!closing) {
      const attrs = parseAttrs(tag);
      if (RAW_TAGS.has(name)) {
        const re = new RegExp(`</${name}\\s*>`, "ig");
        re.lastIndex = j;
        const cm = re.exec(html);
        i = cm ? cm.index + cm[0].length : html.length;
        continue;
      }
      if (name === "template") {
        const re = /<\/template\s*>/ig;
        re.lastIndex = j;
        const cm = re.exec(html);
        i = cm ? cm.index + cm[0].length : html.length;
        continue;
      }
      const isSlide = /(^|\s)slide(\s|$)/.test(attrs.class || "");
      const entry = { name, slide: null };
      if (isSlide) {
        const slide = {
          start: lt, openEnd: j, openTag: tag, attrs,
          innerStart: j, innerEnd: -1, closeStart: -1, end: -1, closeTag: "",
          hidden: attrs["data-pptx-hidden"] === "1",
        };
        slides.push(slide);
        entry.slide = slide;
      }
      if (!selfClose) stack.push(entry);
      i = j;
    } else {
      let k = stack.length - 1;
      while (k >= 0 && stack[k].name !== name) k--;
      if (k >= 0) {
        const popped = stack.slice(k);
        stack.length = k;
        for (const p of popped) {
          if (p.slide && p.slide.end < 0) {
            p.slide.innerEnd = lt;
            p.slide.closeStart = lt;
            p.slide.end = j;
            p.slide.closeTag = tag;
          }
        }
      }
      i = j;
    }
  }
  return slides.filter((s) => s.end > 0);
}

/** Slide language-neutral base width (1920 reference); imported decks are often 960. */
export function detectSlideWidth(html, firstSlide) {
  const styleAttr = parseAttrs(firstSlide?.openTag || "")["style"] || "";
  const sw = /\bwidth\s*:\s*([0-9.]+)px/i.exec(styleAttr);
  if (sw && Number(sw[1]) > 0) return Number(sw[1]);
  const styles = html.match(/<style\b[^>]*>([\s\S]*?)<\/style>/gi) || [];
  for (const block of styles) {
    const body = block.replace(/^<style\b[^>]*>/i, "").replace(/<\/style\s*>$/i, "");
    const re = /(?:^|[}\s])\.slide(?![A-Za-z0-9_-])[^{}]*\{([^}]*)\}/gi;
    let m;
    while ((m = re.exec(body))) {
      const w = /\bwidth\s*:\s*([0-9.]+)px/i.exec(m[1]);
      if (w && Number(w[1]) > 0) return Number(w[1]);
    }
  }
  return 1920;
}

// ---------------------------------------------------------------------------
// Background presets -> derived CSS
// ---------------------------------------------------------------------------

const CSS_NAMED_COLOR = /^[a-zA-Z]{3,24}$/;
const CSS_FUNC_COLOR = /^(?:rgb|rgba|hsl|hsla)\(\s*[0-9a-zA-Z.%\s,/+-]+\)$/;

export function safeColor(value, fallback) {
  const s = String(value ?? "").trim();
  if (!s || s.length > 80) return fallback;
  if (/url|expression|javascript|;|<|>|\\/i.test(s)) return fallback;
  if (/^#[0-9a-fA-F]{3,8}$/.test(s)) return s;
  if (CSS_FUNC_COLOR.test(s)) return s;
  if (CSS_NAMED_COLOR.test(s)) return s;
  return fallback;
}

function cssString(value) {
  return `"${String(value ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r|\n/g, "")}"`;
}

export function safeImageUrl(value) {
  const s = String(value ?? "").trim();
  if (!s || s.length > 4 * 1024 * 1024) return "";
  if (/^(javascript|vbscript):/i.test(s)) return "";
  if (/[\u0000-\u001f]/.test(s)) return "";
  return s;
}

function tileDataUrl(svg) {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.replace(/\s+/g, " ").trim())}`;
}

const PRESET_DEFAULTS = {
  solid: { color: "#ffffff", accent: "#1e2bfa", angle: 135 },
  gradient: { color: "#ffffff", accent: "#1e2bfa", angle: 135 },
  paper: { color: "#fdfbf3", accent: "#b9a88a", angle: 135 },
  dots: { color: "#ffffff", accent: "#1e2bfa", angle: 135 },
  grid: { color: "#ffffff", accent: "#1e2bfa", angle: 135 },
  blueprint: { color: "#0e2a47", accent: "#9cc8ff", angle: 135 },
  glow: { color: "#0b1f3a", accent: "#3b82f6", angle: 135 },
  image: { color: "#ffffff", accent: "#1e2bfa", angle: 135 },
};

/** Derive the managed CSS declarations for a <ppt-background> element's attributes. */
export function backgroundStyleFor(attrs, { scale = 1 } = {}) {
  const presetRaw = String(attrs?.preset ?? "solid").trim().toLowerCase();
  const preset = BACKGROUND_PRESETS.includes(presetRaw) ? presetRaw : "solid";
  const d = PRESET_DEFAULTS[preset];
  const color = safeColor(attrs?.color, d.color);
  const accent = safeColor(attrs?.accent, d.accent);
  const angleNum = Number(attrs?.angle);
  const angle = Number.isFinite(angleNum) ? Math.max(0, Math.min(360, angleNum)) : d.angle;
  const tileScale = Math.max(0.5, Number(scale) || 1);
  const base = {
    "background-color": color,
    "background-image": "none",
    "background-size": "auto",
    "background-position": "center",
    "background-repeat": "no-repeat",
  };
  if (preset === "solid") return base;
  if (preset === "gradient") {
    return { ...base, "background-image": `linear-gradient(${angle}deg, ${color}, ${accent})`, "background-size": "cover" };
  }
  if (preset === "glow") {
    return {
      ...base,
      "background-image": `linear-gradient(${angle}deg, ${color} 0%, ${color} 45%, ${accent} 100%)`,
      "background-size": "cover",
    };
  }
  if (preset === "paper") {
    const size = Math.round(48 * tileScale);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><g fill="${accent}" fill-opacity="0.055"><circle cx="6" cy="9" r="1"/><circle cx="27" cy="5" r="0.8"/><circle cx="43" cy="14" r="1"/><circle cx="17" cy="24" r="0.9"/><circle cx="36" cy="31" r="1"/><circle cx="8" cy="40" r="0.8"/><circle cx="26" cy="44" r="1"/></g></svg>`;
    return { ...base, "background-image": `url(${cssString(tileDataUrl(svg))})`, "background-size": `${size}px ${size}px`, "background-repeat": "repeat" };
  }
  if (preset === "dots") {
    const size = Math.round(32 * tileScale);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="2" fill="${accent}" fill-opacity="0.22"/></svg>`;
    return { ...base, "background-image": `url(${cssString(tileDataUrl(svg))})`, "background-size": `${size}px ${size}px`, "background-repeat": "repeat" };
  }
  if (preset === "grid" || preset === "blueprint") {
    const size = Math.round(40 * tileScale);
    const lineOpacity = preset === "blueprint" ? "0.18" : "0.1";
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><path d="M 40 0 L 0 0 0 40" fill="none" stroke="${accent}" stroke-opacity="${lineOpacity}" stroke-width="1"/></svg>`;
    return { ...base, "background-image": `url(${cssString(tileDataUrl(svg))})`, "background-size": `${size}px ${size}px`, "background-repeat": "repeat" };
  }
  if (preset === "image") {
    const url = safeImageUrl(attrs?.image);
    if (!url) return base;
    return { ...base, "background-image": `url(${cssString(url)})`, "background-size": "cover", "background-position": "center", "background-repeat": "no-repeat" };
  }
  return base;
}

// ---------------------------------------------------------------------------
// Framework base style block (generated, not user configuration)
// ---------------------------------------------------------------------------

export function elementsStyleBlock(scale = 1) {
  const px = (n) => `${Math.round(n * scale * 100) / 100}px`;
  return `<style data-ppt-elements="1">
ppt-background { position: absolute; inset: 0; z-index: -1; display: block; pointer-events: none; }
.slide:has(> ppt-background) { isolation: isolate; }
ppt-header, ppt-footer { position: absolute; display: block; box-sizing: border-box; margin: 0; padding: 0; font-family: inherit; font-size: ${px(24)}; line-height: 1.25; color: inherit; opacity: .62; pointer-events: none; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; z-index: 9; left: ${px(96)}; width: 30%; text-align: left; }
ppt-header { top: ${px(44)}; }
ppt-footer { bottom: ${px(44)}; }
ppt-header[align="center"], ppt-footer[align="center"] { left: 35%; text-align: center; }
ppt-header[align="right"], ppt-footer[align="right"] { left: auto; right: ${px(96)}; text-align: right; }
ppt-header .ppt-el, ppt-footer .ppt-el { display: inline; }
ppt-page-number { display: inline; white-space: nowrap; font-variant-numeric: tabular-nums; }
ppt-page-number[hidden] { display: none !important; }
.slide > ppt-page-number { position: absolute; z-index: 9; pointer-events: none; font-family: inherit; font-size: ${px(24)}; line-height: 1.25; color: inherit; opacity: .62; white-space: nowrap; font-variant-numeric: tabular-nums; }
.slide > ppt-page-number:not([hidden]) { right: ${px(96)}; bottom: ${px(44)}; }
ppt-narration { display: none !important; }
</style>`;
}

// ---------------------------------------------------------------------------
// Number formatting / tokens
// ---------------------------------------------------------------------------

export function formatPageText(format, vars) {
  return String(format ?? "{n} / {total}").replace(/\{(n|page|total|subtotal)(?::(\d+))?\}/gi, (_all, key, pad) => {
    const k = String(key).toLowerCase();
    const value = k === "page" ? vars.n : vars[k];
    if (value === null || value === undefined) return "";
    let s = String(value);
    const width = Number(pad) || 0;
    if (width > 0) s = s.padStart(Math.min(12, width), "0");
    return s;
  });
}

function deckTitleOf(html, filePath, override) {
  if (override !== undefined && override !== null && String(override).trim()) return String(override).trim();
  const m = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
  if (m) {
    const t = decodeEntities(m[1].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    if (t) return t;
  }
  if (filePath) return path.basename(String(filePath)).replace(/\.ppt\.html$/i, "").replace(/\.[^.]+$/, "");
  return "";
}

function syncDate(opts) {
  if (typeof opts?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(opts.date)) return opts.date;
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function replaceHeaderFooterTokens(text, { title, date }) {
  if (!text) return text;
  return text.replace(/\{(title|date)\}/gi, (_all, key) => {
    const k = String(key).toLowerCase();
    return escapeHtml(k === "title" ? title : date);
  });
}

function replaceTokensOutsidePageNumbers(html, ctx) {
  const pns = findElements(html, "ppt-page-number");
  if (!pns.length) return replaceHeaderFooterTokens(html, ctx);
  let out = "";
  let pos = 0;
  for (const el of pns) {
    out += replaceHeaderFooterTokens(html.slice(pos, el.start), ctx);
    out += html.slice(el.start, el.end);
    pos = el.end;
  }
  out += replaceHeaderFooterTokens(html.slice(pos), ctx);
  return out;
}

/** Strip our inline wrapper span so content can be re-processed / edited. */
export function unwrapPptEl(inner) {
  const s = String(inner ?? "").trim();
  const m = /^<span\b[^>]*\bdata-ppt-el="1"[^>]*>([\s\S]*)<\/span>$/i.exec(s);
  return m ? m[1] : s;
}

// ---------------------------------------------------------------------------
// Page number rendering + slide numbering pass
// ---------------------------------------------------------------------------

function computeSlideMeta(slidesHtmlList) {
  let counter = 1;
  let lastNumber = null;
  let seg = -1;
  let segStarted = false;
  const segCounts = [];
  const metas = [];
  for (const { innerHtml, hidden } of slidesHtmlList) {
    if (hidden) {
      metas.push({ hidden: true, mode: "skip", n: null, total: 0, subtotal: 0, counted: false, prev: lastNumber });
      continue;
    }
    const pns = findElements(innerHtml, "ppt-page-number");
    const first = pns[0];
    let mode = String(first?.attrs.mode ?? "normal").trim().toLowerCase();
    if (!PAGE_MODES.includes(mode)) mode = "normal";
    const startRaw = first?.attrs.start;
    if (startRaw !== undefined && /^\d+$/.test(String(startRaw).trim())) {
      counter = Number(String(startRaw).trim());
      seg++;
      segStarted = true;
    } else if (!segStarted) {
      seg = 0;
      segStarted = true;
    }
    const prev = lastNumber;
    const meta = { hidden: false, mode, n: null, prev, seg, counted: false };
    if (mode === "skip") {
      meta.n = null;
    } else if (mode === "hold") {
      meta.n = lastNumber === null ? counter : lastNumber;
      meta.prev = lastNumber;
    } else {
      meta.n = counter;
      lastNumber = counter;
      counter++;
      meta.counted = true;
      segCounts[seg] = (segCounts[seg] || 0) + 1;
    }
    metas.push(meta);
  }
  const total = segCounts.reduce((n, x) => n + (x || 0), 0);
  for (const meta of metas) {
    meta.total = total;
    meta.subtotal = meta.hidden ? 0 : (segCounts[meta.seg] || 0);
  }
  return metas;
}

function renderPageNumberElement(el, slideMeta, ctx) {
  const attrs = el.attrs;
  const elementMode = String(attrs.mode ?? "").trim().toLowerCase();
  const hidden = slideMeta.hidden || slideMeta.mode === "skip" || elementMode === "skip";
  let openTag = setAttrInTag(el.openTag, "hidden", hidden ? "" : null);
  if (hidden) {
    return { openTag, text: "" };
  }
  const vars = { n: slideMeta.n, total: slideMeta.total, subtotal: slideMeta.subtotal };
  const raw = formatPageText(attrs.format || "{n} / {total}", vars);
  return { openTag, text: escapeHtml(raw) };
}

function processPageNumbersInHtml(html, slideMeta, ctx) {
  const els = findElements(html, "ppt-page-number");
  if (!els.length) return html;
  const reps = [];
  for (const el of els) {
    const r = renderPageNumberElement(el, slideMeta, ctx);
    const newOpen = r.openTag;
    const selfClose = /\/\s*>$/.test(newOpen);
    const oldSelfClose = /\/\s*>$/.test(el.openTag);
    const oldText = oldSelfClose ? `${el.openTag}</ppt-page-number>` : `${el.openTag}${el.innerHtml}${el.closeTag}`;
    const text = selfClose ? `${newOpen}${r.text}</ppt-page-number>` : `${newOpen}${r.text}${el.closeTag}`;
    if (text !== oldText) reps.push({ start: el.start, end: el.end, text });
  }
  return replaceRanges(html, reps);
}

function processHeaderFooterElement(el, slideMeta, ctx) {
  let inner = unwrapPptEl(el.innerHtml);
  inner = processPageNumbersInHtml(inner, slideMeta, ctx);
  inner = replaceTokensOutsidePageNumbers(inner, ctx);
  const body = inner.trim();
  const wrapped = body ? `<span class="ppt-el" data-ppt-el="1">${body}</span>` : "";
  return `${el.openTag}${wrapped}${el.closeTag}`;
}

// ---------------------------------------------------------------------------
// Main sync
// ---------------------------------------------------------------------------

/** Synchronize all ppt-* custom elements in a deck HTML string. */
export function syncDeckElements(html, opts = {}) {
  const input = String(html ?? "");
  const title = deckTitleOf(input, opts.filePath || "", opts.title);
  const date = syncDate(opts);
  const ctx = { title, date };
  const slides = scanSlides(input);
  if (!slides.length) {
    const withoutStyle = stripElementsStyleBlock(input);
    return { html: withoutStyle, changed: withoutStyle !== input, elements: 0, slideCount: 0 };
  }
  const slideMetaList = computeSlideMeta(slides.map((s) => ({ innerHtml: input.slice(s.innerStart, s.innerEnd), hidden: s.hidden })));
  const slideWidth = detectSlideWidth(input, slides[0]);
  const scale = slideWidth / 1920;
  const reps = [];
  let elementCount = 0;
  slides.forEach((slide, idx) => {
    const meta = slideMetaList[idx];
    let inner = input.slice(slide.innerStart, slide.innerEnd);
    // header / footer (process descending by position)
    const hf = [
      ...findElements(inner, "ppt-header"),
      ...findElements(inner, "ppt-footer"),
    ].sort((a, b) => a.start - b.start);
    for (const el of hf) {
      elementCount++;
      const out = processHeaderFooterElement(el, meta, ctx);
      if (out !== inner.slice(el.start, el.end)) reps.push({ start: slide.innerStart + el.start, end: slide.innerStart + el.end, text: out });
    }
    // standalone page numbers (not inside header/footer)
    const pns = findElements(inner, "ppt-page-number").filter((pn) => !hf.some((h) => pn.start >= h.start && pn.end <= h.end));
    for (const el of pns) {
      elementCount++;
      const r = renderPageNumberElement(el, meta, ctx);
      const selfClose = /\/\s*>$/.test(r.openTag);
      const text = selfClose ? `${r.openTag}${r.text}</ppt-page-number>` : `${r.openTag}${r.text}${el.closeTag}`;
      reps.push({ start: slide.innerStart + el.start, end: slide.innerStart + el.end, text });
    }
    // backgrounds
    const bgs = findElements(inner, "ppt-background");
    for (const el of bgs) {
      elementCount++;
      const desired = backgroundStyleFor(el.attrs, { scale });
      const merged = mergeInlineStyle(el.attrs.style || "", desired);
      const newOpen = setAttrInTag(el.openTag, "style", merged);
      if (newOpen !== el.openTag) reps.push({ start: slide.innerStart + el.openStart, end: slide.innerStart + el.openEnd, text: newOpen });
    }
    // narration elements (hidden; script text + attributes are the only configuration)
    const narrs = findElements(inner, "ppt-narration");
    for (const el of narrs) {
      elementCount++;
      const canonical = buildNarrationElement(el.attrs, decodeNarrationText(el.innerHtml));
      if (canonical !== inner.slice(el.start, el.end)) {
        reps.push({ start: slide.innerStart + el.start, end: slide.innerStart + el.end, text: canonical });
      }
    }
  });
  let out = replaceRanges(input, reps);
  const hasElements = /<ppt-(?:background|header|footer|page-number|narration)\b/i.test(out);
  out = updateElementsStyleBlock(out, hasElements ? elementsStyleBlock(scale) : null);
  return { html: out, changed: out !== input, elements: elementCount, slideCount: slides.length, slideWidth };
}

const STYLE_BLOCK_RE = /<style\b[^>]*\bdata-ppt-elements\b[^>]*>[\s\S]*?<\/style\s*>/i;

function stripElementsStyleBlock(html) {
  return html.replace(STYLE_BLOCK_RE, "").replace(/\n{3,}/g, "\n\n");
}

function updateElementsStyleBlock(html, block) {
  const existing = STYLE_BLOCK_RE.exec(html);
  if (!block) {
    if (!existing) return html;
    return stripElementsStyleBlock(html);
  }
  if (existing) {
    if (existing[0] === block) return html;
    return html.slice(0, existing.index) + block + html.slice(existing.index + existing[0].length);
  }
  const headClose = /<\/head\s*>/i.exec(html);
  if (headClose) return `${html.slice(0, headClose.index)}${block}\n${html.slice(headClose.index)}`;
  const bodyOpen = /<body\b[^>]*>/i.exec(html);
  if (bodyOpen) {
    const at = bodyOpen.index + bodyOpen[0].length;
    return `${html.slice(0, at)}\n${block}${html.slice(at)}`;
  }
  return `${block}\n${html}`;
}

// ---------------------------------------------------------------------------
// Element operations (used by the panel / extension API)
// ---------------------------------------------------------------------------

function slideOuter(slide, inner) {
  return slide.openTag + inner + slide.closeTag;
}

function applySlideOps(html, op) {
  const slides = scanSlides(html);
  const scope = op.scope || "current";
  const index = Number.isInteger(op.index) ? op.index : -1;
  const targets = [];
  slides.forEach((s, i) => {
    if (scope === "current") { if (i === index) targets.push({ slide: s, index: i }); return; }
    if (scope === "missing") {
      const inner = html.slice(s.innerStart, s.innerEnd);
      if (slideHasForOp(inner, op)) return;
    }
    targets.push({ slide: s, index: i });
  });
  const reps = [];
  let firstTarget = true;
  for (const { slide, index: i } of targets) {
    const oldInner = html.slice(slide.innerStart, slide.innerEnd);
    let slideOp = op;
    if (op.op === "pageNumber" && op.start !== undefined && scope !== "current") {
      // "start at N" is a deck-level numbering setting: only the first target slide sets/clears it;
      // other slides keep any per-slide `start` resets they already had.
      if (firstTarget) slideOp = { ...op };
      else { const { start: _drop, ...rest } = op; slideOp = rest; }
    }
    firstTarget = false;
    const newInner = transformSlideInner(oldInner, slideOp, { slide, index: i, scope });
    if (newInner !== oldInner) reps.push({ start: slide.innerStart, end: slide.innerEnd, text: newInner });
  }
  return replaceRanges(html, reps);
}

/** Whether a slide already has the element(s) targeted by an op (for scope="missing"). */
function slideHasForOp(slideInner, op) {
  if (op.op === "header" || op.op === "footer") {
    const kind = op.op === "header" ? "ppt-header" : "ppt-footer";
    const align = normalizeAlign(op.align);
    return findElements(slideInner, kind).some((el) => normalizeAlign(el.attrs.align) === align);
  }
  if (op.op === "pageNumber") return findElements(slideInner, "ppt-page-number").length > 0;
  if (op.op === "background") return findElements(slideInner, "ppt-background").length > 0;
  if (op.op === "narration") return findElements(slideInner, "ppt-narration").length > 0;
  return false;
}

function transformSlideInner(inner, op, ctx) {
  let out = inner;
  if (op.op === "header" || op.op === "footer") return opHeaderFooter(out, op);
  if (op.op === "pageNumber") return opPageNumber(out, op, ctx);
  if (op.op === "pageMode") return opPageMode(out, op);
  if (op.op === "background") return opBackground(out, op);
  if (op.op === "narration") return opNarration(out, op);
  if (op.op === "clear") return opClear(out, op);
  return out;
}

function normalizeAlign(v) {
  const a = String(v ?? "left").trim().toLowerCase();
  return ALIGNS.includes(a) ? a : "left";
}

function opHeaderFooter(slideInner, op) {
  const kind = op.op === "header" ? "ppt-header" : "ppt-footer";
  const align = normalizeAlign(op.align);
  const els = findElements(slideInner, kind).filter((el) => normalizeAlign(el.attrs.align) === align);
  const remove = op.remove === true;
  const text = typeof op.text === "string" ? op.text : "";
  if (remove) {
    return replaceRanges(slideInner, els.map((el) => ({ start: el.start, end: el.end, text: "" })));
  }
  // keep existing style unless explicit style payload provided; "!unset" removes a managed declaration (lets CSS / slide text color apply)
  const existingStyle = els[0]?.attrs.style;
  const styleUpdates = {};
  if (typeof op.style === "string") {
    for (const d of parseStyleDeclarations(op.style)) styleUpdates[d.prop] = d.value === "!unset" ? null : d.value;
  }
  const style = typeof op.style === "string" ? mergeInlineStyle(existingStyle || "", styleUpdates) : existingStyle;
  const existingPn = els[0] ? findElements(els[0].innerHtml, "ppt-page-number")[0] : null;
  const pnHtml = existingPn ? els[0].innerHtml.slice(existingPn.start, existingPn.end) : "";
  if (!text && !pnHtml && els.length) {
    return replaceRanges(slideInner, els.map((el) => ({ start: el.start, end: el.end, text: "" })));
  }
  const rawInner = `${escapeHtml(text)}${pnHtml ? (text ? " " : "") + pnHtml : ""}`;
  if (els.length) {
    const first = els[0];
    let openTag = setAttrInTag(first.openTag, "align", align);
    if (style !== undefined && style !== null) openTag = setAttrInTag(openTag, "style", style || null);
    const reps = [{ start: first.start, end: first.end, text: `${openTag}${rawInner}</${kind}>` }];
    for (const extra of els.slice(1)) reps.push({ start: extra.start, end: extra.end, text: "" });
    return replaceRanges(slideInner, reps);
  }
  if (!text && !pnHtml) return slideInner;
  let openTag = `<${kind} align="${align}"`;
  if (style) openTag += ` style="${escapeAttr(style)}"`;
  openTag += `>`;
  const at = slideInner.length;
  return slideInner.slice(0, at) + `${openTag}${rawInner}</${kind}>`;
}

function parseSlot(slot) {
  const m = /^(header|footer)-(left|center|right)$/.exec(String(slot ?? "footer-right").trim().toLowerCase());
  if (!m) return { kind: "ppt-footer", align: "right" };
  return { kind: m[1] === "header" ? "ppt-header" : "ppt-footer", align: m[2] };
}

function opPageNumber(slideInner, op, ctx) {
  const scope = op.scope || "current";
  const existingPns = findElements(slideInner, "ppt-page-number");
  if (op.enabled === false || op.slot === "none") {
    if (scope === "missing") return slideInner;
    return cleanupEmptyHeaderFooter(removePageNumberElements(slideInner));
  }
  if (scope === "missing" && existingPns.length > 0) return slideInner;
  const slot = parseSlot(op.slot || "footer-right");
  const prevFirst = existingPns[0];
  const prevAttrs = prevFirst?.attrs || {};
  const format = typeof op.format === "string" && op.format.trim() ? op.format.trim() : (prevAttrs.format || "{n} / {total}");
  const mode = PAGE_MODES.includes(String(op.mode || "").toLowerCase()) ? String(op.mode).toLowerCase() : (prevAttrs.mode || "");
  let start = op.start !== undefined ? op.start : prevAttrs.start;
  if (start !== undefined && start !== null && !/^\d+$/.test(String(start).trim())) start = undefined;
  // remove old page number elements, remember first one's format/mode/start via prevAttrs
  let base = removePageNumberElements(slideInner);
  // target zone element
  let zoneEls = findElements(base, slot.kind).filter((el) => normalizeAlign(el.attrs.align) === slot.align);
  let pnOpen = `<ppt-page-number`;
  if (format) pnOpen += ` format="${escapeAttr(format)}"`;
  if (mode && mode !== "normal") pnOpen += ` mode="${escapeAttr(mode)}"`;
  if (start !== undefined && start !== null && String(start) !== "") pnOpen += ` start="${escapeAttr(String(start).trim())}"`;
  pnOpen += `>`;
  const pnHtml = `${pnOpen}</ppt-page-number>`;
  if (zoneEls.length) {
    const zone = zoneEls[0];
    const raw = unwrapPptEl(zone.innerHtml);
    const textOnly = raw.replace(/<\/?span\b[^>]*>/gi, "").trim();
    const content = `${textOnly}${textOnly ? " " : ""}${pnHtml}`;
    const reps = [{ start: zone.start, end: zone.end, text: `${zone.openTag}${content}</${slot.kind}>` }];
    for (const extra of zoneEls.slice(1)) reps.push({ start: extra.start, end: extra.end, text: "" });
    return replaceRanges(base, reps);
  }
  const style = typeof op.style === "string" ? op.style : "";
  const open = `<${slot.kind} align="${slot.align}"${style ? ` style="${escapeAttr(style)}"` : ""}>`;
  return base + `${open}${pnHtml}</${slot.kind}>`;
}

function removePageNumberElements(slideInner) {
  const pns = findElements(slideInner, "ppt-page-number");
  if (!pns.length) return slideInner;
  let out = replaceRanges(slideInner, pns.map((el) => ({ start: el.start, end: el.end, text: "" })));
  // tidy trailing separators inside wrappers / header-footer text
  out = out.replace(/(<span[^>]*data-ppt-el="1"[^>]*>)([\s\S]*?)(<\/span>)/gi, (all, a, inner, c) => {
    const cleaned = inner.replace(/[\s·|,-]+$/, "").replace(/[\s·|,-]+$/, "").trim();
    return cleaned ? `${a}${cleaned}${c}` : "";
  });
  return out;
}

function cleanupEmptyHeaderFooter(slideInner) {
  let out = slideInner;
  for (const tag of ["ppt-header", "ppt-footer"]) {
    const els = findElements(out, tag);
    const removals = [];
    for (const el of els) {
      const text = unwrapPptEl(el.innerHtml).replace(/<[^>]+>/g, "").trim();
      const hasPn = findElements(el.innerHtml, "ppt-page-number").length > 0;
      if (!text && !hasPn) removals.push({ start: el.start, end: el.end, text: "" });
    }
    if (removals.length) out = replaceRanges(out, removals);
  }
  return out;
}

function opPageMode(slideInner, op) {
  const mode = String(op.mode ?? "normal").toLowerCase();
  if (!PAGE_MODES.includes(mode)) return slideInner;
  const pns = findElements(slideInner, "ppt-page-number");
  if (pns.length) {
    const reps = pns.map((el) => {
      const openTag = setAttrInTag(el.openTag, "mode", mode === "normal" ? null : mode);
      const selfClose = /\/\s*>$/.test(openTag);
      const text = selfClose ? `${openTag}${el.innerHtml}</ppt-page-number>` : `${openTag}${el.innerHtml}${el.closeTag}`;
      return { start: el.start, end: el.end, text };
    });
    return replaceRanges(slideInner, reps);
  }
  if (mode === "normal") return slideInner;
  return `${slideInner}<ppt-page-number mode="${mode}"></ppt-page-number>`;
}

function buildBackgroundOpenTag(attrs) {
  const preset = BACKGROUND_PRESETS.includes(String(attrs.preset ?? "").toLowerCase()) ? String(attrs.preset).toLowerCase() : "solid";
  let tag = `<ppt-background preset="${escapeAttr(preset)}"`;
  for (const key of ["color", "accent", "angle", "image"]) {
    const v = attrs[key];
    if (v === undefined || v === null || String(v) === "") continue;
    tag += ` ${key}="${escapeAttr(String(v))}"`;
  }
  return tag + `>`;
}

function opBackground(slideInner, op) {
  const els = findElements(slideInner, "ppt-background");
  const remove = op.remove === true || String(op.preset ?? "").toLowerCase() === "none";
  if (remove) {
    return replaceRanges(slideInner, els.map((el) => ({ start: el.start, end: el.end, text: "" })));
  }
  const attrs = {};
  for (const key of ["preset", "color", "accent", "angle", "image"]) {
    if (op[key] !== undefined && op[key] !== null) attrs[key] = op[key];
  }
  if (els.length) {
    const first = els[0];
    const mergedAttrs = { ...first.attrs, ...attrs };
    let openTag = buildBackgroundOpenTag(mergedAttrs);
    // preserve managed inline style attribute (sync rewrites it); keep other style declarations
    if (first.attrs.style) openTag = setAttrInTag(openTag, "style", first.attrs.style);
    const reps = [{ start: first.start, end: first.end, text: `${openTag}</ppt-background>` }];
    for (const extra of els.slice(1)) reps.push({ start: extra.start, end: extra.end, text: "" });
    return replaceRanges(slideInner, reps);
  }
  const open = buildBackgroundOpenTag(attrs);
  return `${open}</ppt-background>${slideInner}`;
}

function normalizeNarrationSource(v) {
  const s = String(v ?? "tts").trim().toLowerCase();
  return NARRATION_SOURCES.includes(s) ? s : "tts";
}

/** Plain narration script text inside <ppt-narration> (strip tags, decode entities, trim). */
export function decodeNarrationText(innerHtml) {
  return decodeEntities(String(innerHtml ?? "").replace(/<[^>]*>/g, "")).trim();
}

/** Canonical <ppt-narration> markup: attrs in fixed order, script text HTML-escaped. */
export function buildNarrationElement(rawAttrs, text = "") {
  const attrs = rawAttrs || {};
  const source = normalizeNarrationSource(attrs.source);
  const attrsForOut = [
    ["src", attrs.src],
    ["duration", attrs.duration],
    ["audio-duration", attrs["audio-duration"] !== undefined ? attrs["audio-duration"] : attrs.audioDuration],
    ["mime", attrs.mime],
    ["recorded", attrs.recorded],
    ["subtitle", attrs.subtitle],
  ];
  let out = `<ppt-narration source="${escapeAttr(source)}"`;
  for (const [key, raw] of attrsForOut) {
    if (raw === undefined || raw === null) continue;
    const s = String(raw).trim();
    if (!s) continue;
    if ((key === "duration" || key === "audio-duration") && !/^\d+$/.test(s)) continue;
    if ((key === "duration" || key === "audio-duration") && Number(s) === 0) continue;
    out += ` ${key}="${escapeAttr(s)}"`;
  }
  const body = String(text ?? "").trim();
  return `${out}>${escapeHtml(body)}</ppt-narration>`;
}

/** Parse the first <ppt-narration> of a slide fragment; null when absent. */
export function parseNarrationElement(fragment) {
  const els = findElements(String(fragment ?? ""), "ppt-narration");
  if (!els.length) return null;
  const attrs = els[0].attrs || {};
  const source = normalizeNarrationSource(attrs.source);
  const duration = /^\d+$/.test(String(attrs.duration ?? "").trim()) ? Number(attrs.duration) : 0;
  const audioDuration = /^\d+$/.test(String(attrs["audio-duration"] ?? "").trim()) ? Number(attrs["audio-duration"]) : 0;
  const text = decodeNarrationText(els[0].innerHtml);
  return {
    source,
    ...(String(attrs.src ?? "").trim() ? { src: String(attrs.src).trim() } : {}),
    ...(duration > 0 ? { duration } : {}),
    ...(audioDuration > 0 ? { audioDuration } : {}),
    ...(attrs.mime ? { mime: String(attrs.mime).trim() } : {}),
    ...(attrs.recorded ? { recorded: String(attrs.recorded).trim() } : {}),
    ...(attrs.subtitle ? { subtitle: String(attrs.subtitle) } : {}),
    text,
  };
}

/** Per-slide narration list (aligned with `.slide` order); null for slides without an element. */
export function readNarrationElements(html) {
  const src = String(html ?? "");
  return scanSlides(src).map((s) => parseNarrationElement(src.slice(s.innerStart, s.innerEnd)));
}

function opNarration(slideInner, op) {
  const els = findElements(slideInner, "ppt-narration");
  if (op.remove === true) {
    return replaceRanges(slideInner, els.map((el) => ({ start: el.start, end: el.end, text: "" })));
  }
  const first = els[0];
  const cur = first ? parseNarrationElement(slideInner.slice(first.start, first.end)) : null;
  const pick = (key, existing) => (op[key] !== undefined ? op[key] : existing);
  const source = normalizeNarrationSource(pick("source", cur?.source));
  const restoringTts = op.source !== undefined && source === "tts" && (op.src === undefined || op.src === null || op.src === "");
  const cleanStr = (v) => {
    if (v === undefined || v === null) return undefined;
    const s = String(v).trim();
    return s ? s : undefined;
  };
  const cleanMs = (v) => {
    if (v === undefined || v === null) return undefined;
    const s = String(v).trim();
    return /^\d+$/.test(s) && Number(s) > 0 ? s : undefined;
  };
  const wa = op["audio-duration"] !== undefined ? op["audio-duration"] : op.audioDuration;
  const attrs = {
    source,
    src: restoringTts ? undefined : cleanStr(pick("src", cur?.src)),
    duration: cleanMs(pick("duration", cur?.duration)),
    "audio-duration": restoringTts ? undefined : cleanMs(wa !== undefined ? wa : cur?.audioDuration),
    mime: restoringTts ? undefined : cleanStr(pick("mime", cur?.mime)),
    recorded: restoringTts ? undefined : cleanStr(pick("recorded", cur?.recorded)),
    subtitle: cleanStr(pick("subtitle", cur?.subtitle)),
  };
  const text = op.text !== undefined ? String(op.text ?? "").trim() : (cur?.text || "");
  const hasAny = !!(attrs.src || attrs.duration || attrs["audio-duration"] || attrs.mime || attrs.recorded || attrs.subtitle || text);
  if (!hasAny && source === "tts") {
    if (els.length) return replaceRanges(slideInner, els.map((el) => ({ start: el.start, end: el.end, text: "" })));
    return slideInner;
  }
  const canonical = buildNarrationElement(attrs, text);
  if (els.length) {
    const reps = [{ start: first.start, end: first.end, text: canonical }];
    for (const extra of els.slice(1)) reps.push({ start: extra.start, end: extra.end, text: "" });
    return replaceRanges(slideInner, reps);
  }
  return `${slideInner}${canonical}`;
}

function opClear(slideInner, op) {
  const targets = Array.isArray(op.targets) ? op.targets : [];
  const map = { header: ["ppt-header"], footer: ["ppt-footer"], pageNumber: ["ppt-page-number"], background: ["ppt-background"], narration: ["ppt-narration"] };
  let out = slideInner;
  for (const t of targets) {
    for (const tag of map[t] || []) {
      const els = findElements(out, tag);
      if (els.length) out = replaceRanges(out, els.map((el) => ({ start: el.start, end: el.end, text: "" })));
    }
  }
  return out;
}

/** Apply a panel operation and run sync. */
export function applyElementsOp(html, op, opts = {}) {
  const input = String(html ?? "");
  let out = input;
  if (op && op.op === "sync") {
    return syncDeckElements(input, opts);
  }
  out = applySlideOps(input, op || {});
  const synced = syncDeckElements(out, opts);
  return { ...synced, changed: synced.html !== input, op };
}

/** Apply multiple per-slide narration updates (each { index, ...narration fields }) in one scan + sync. */
export function applyNarrationUpdates(html, updates, opts = {}) {
  const input = String(html ?? "");
  const list = Array.isArray(updates) ? updates : [];
  const slides = scanSlides(input);
  const reps = [];
  for (const u of list) {
    const idx = Number(u?.index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= slides.length) continue;
    const s = slides[idx];
    const oldInner = input.slice(s.innerStart, s.innerEnd);
    const newInner = transformSlideInner(oldInner, { ...u, op: "narration" }, { slide: s, index: idx });
    if (newInner !== oldInner) reps.push({ start: s.innerStart, end: s.innerEnd, text: newInner });
  }
  const out = replaceRanges(input, reps);
  const synced = syncDeckElements(out, opts);
  return { ...synced, changed: synced.html !== input };
}

/** Extract chrome elements (background + header/footer incl nested page numbers) to copy to a new slide. */
export function extractChromeElements(slideHtml) {
  const html = String(slideHtml ?? "");
  const parts = [];
  const bgs = findElements(html, "ppt-background");
  for (const el of bgs) parts.push({ start: el.start, text: html.slice(el.start, el.end) });
  const hf = [...findElements(html, "ppt-header"), ...findElements(html, "ppt-footer")].sort((a, b) => a.start - b.start);
  for (const el of hf) parts.push({ start: el.start, text: html.slice(el.start, el.end) });
  parts.sort((a, b) => a.start - b.start);
  return parts.map((p) => p.text).join("\n");
}

/** Insert extracted chrome elements into a blank slide HTML string. */
export function insertChromeIntoSkeleton(blankSlideHtml, chromeHtml) {
  const html = String(blankSlideHtml ?? "");
  const extra = String(chromeHtml ?? "");
  if (!extra) return html;
  const slides = scanSlides(html);
  if (!slides.length) return html;
  const s = slides[0];
  const bgMatch = extra.match(/<ppt-background\b[^>]*>[\s\S]*?<\/ppt-background>/i);
  const rest = bgMatch ? extra.replace(bgMatch[0], "").trim() : extra.trim();
  let newInner = html.slice(s.innerStart, s.innerEnd);
  if (rest) newInner = `${newInner}\n${rest}\n`;
  if (bgMatch) newInner = `\n${bgMatch[0]}${newInner}`;
  return html.slice(0, s.innerStart) + newInner + html.slice(s.innerEnd);
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export function deckAssetsDirname(deckPath) {
  const base = path.basename(String(deckPath));
  const stem = base.replace(/\.ppt\.html$/i, "").replace(/\.[^.]+$/, "");
  const hash = createHash("sha1").update(stem, "utf8").digest("hex").slice(0, 8);
  return `${stem}-${hash}.ppt.assets`;
}

function main() {
  const argv = process.argv.slice(2);
  const args = argv.filter((a) => !a.startsWith("-"));
  if (!args.length) {
    console.error("usage: node scripts/ppt-elements.mjs [sync] <deck.ppt.html>");
    process.exit(2);
  }
  const file = path.resolve(args[args.length - 1]);
  const raw = readFileSync(file, "utf8");
  const res = syncDeckElements(raw, { filePath: file });
  if (res.changed) {
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, res.html, "utf8");
    renameSync(tmp, file);
  }
  console.log(`ppt-elements sync: ${path.basename(file)} - ${res.elements} element(s) on ${res.slideCount} slide(s), ${res.changed ? "updated" : "already in sync"}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try { main(); } catch (e) { console.error(String(e?.message || e)); process.exit(1); }
}
