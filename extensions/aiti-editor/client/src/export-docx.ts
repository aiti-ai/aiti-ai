/**
 * Markdown → Word (.docx) export for the editor client (no server round-trip).
 *
 * markdown-docx (MIT) owns the markdown → docx mapping; this module adds:
 *   - frontmatter preservation (YAML fence + Word core properties)
 *   - inline/block HTML normalization to markdown constructs (the converter
 *     treats raw HTML as plain text)
 *   - image resolution against the editor preview namespace, format conversion
 *     (SVG/WebP/AVIF/ICO/TIFF → PNG) and a same-origin proxy fallback for
 *     CORS-blocked remote images
 *   - mermaid fences rendered through an injected adapter (PNG data URL)
 *   - failure reporting: images that still cannot be embedded are returned to
 *     the caller instead of being dropped silently.
 *
 * The converter itself is loaded on demand (`import("markdown-docx")`): the editor
 * shell stays small and the docx/katex/marked chunk is fetched on the first export.
 */
import type { MarkdownImageItem } from "markdown-docx";

export type DocxImageType = MarkdownImageItem["type"];

/* ───────────────────────────── frontmatter ───────────────────────────── */

export interface FrontmatterSplit {
  /** Top-level scalar keys (arrays flattened with ", "). */
  meta: Record<string, string>;
  /** Body after the closing delimiter. */
  body: string;
  /** Raw lines between the delimiters (null when there is no frontmatter). */
  raw: string | null;
}

/** Split a leading YAML frontmatter block; an unterminated block is a horizontal rule. */
export function splitFrontmatter(markdown: string): FrontmatterSplit {
  const src = String(markdown || "");
  if (!/^---[ \t]*(?:\r?\n)/.test(src)) return { meta: {}, body: src, raw: null };
  const lines = src.split("\n");
  let close = -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^---[ \t]*\r?$/.test(lines[i])) { close = i; break; }
  }
  if (close < 0) return { meta: {}, body: src, raw: null };
  const rawLines = lines.slice(1, close).map((l) => l.replace(/\r$/, ""));
  const meta: Record<string, string> = {};
  for (const line of rawLines) {
    const m = line.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const value = m[2].trim().replace(/^["']+|["']+$/g, "");
    if (!value) continue;
    meta[m[1]] = value.replace(/^\[|\]$/g, "").replace(/\s*,\s*/g, ", ");
  }
  return { meta, body: lines.slice(close + 1).join("\n"), raw: rawLines.join("\n") };
}

/** Frontmatter as a YAML fence (nothing is lost; mirrors the HTML/PDF export). */
export function frontmatterToYamlFence(raw: string): string {
  if (!raw.trim()) return "";
  let maxTicks = 0;
  for (const line of raw.split("\n")) {
    const m = line.match(/^ {0,3}(`+)/);
    if (m && m[1].length > maxTicks) maxTicks = m[1].length;
  }
  const ticks = "`".repeat(Math.max(3, maxTicks + 1));
  return ticks + "yaml\n" + raw + "\n" + ticks;
}

/* ───────────────────────────── table of contents ───────────────────────────── */

export interface TocPlan {
  /** Markdown with explicit TOC markers removed. */
  markdown: string;
  /** Whether a TOC field should be inserted. */
  toc: boolean;
  /** Headings counted outside fenced code blocks. */
  headings: number;
  /** Pre-built entries (levels 1-3) so the TOC is visible before Word updates the field. */
  entries: Array<{ title: string; level: number }>;
}

/** Strip complete `<...>` tags with a linear scan. The regex `/<[^>]+>/g` is polynomial on
 *  malformed input and CodeQL flags it as incomplete sanitization. */
function stripHtmlTags(html: string): string {
  const s = String(html || "");
  let out = "";
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf("<", i);
    if (lt < 0) { out += s.slice(i); break; }
    out += s.slice(i, lt);
    const gt = s.indexOf(">", lt + 1);
    if (gt < 0) { out += s.slice(lt); break; }
    i = gt + 1;
  }
  return out;
}

/** Drop HTML comments (`<!-- ... -->`) linearly; an unterminated opener hides the rest. */
function stripHtmlComments(html: string): string {
  const s = String(html || "");
  let out = "";
  let i = 0;
  for (;;) {
    const start = s.indexOf("<!--", i);
    if (start < 0) return out + s.slice(i);
    out += s.slice(i, start);
    const end = s.indexOf("-->", start + 4);
    if (end < 0) return out;
    i = end + 3;
  }
}

/** Drop leftover tags while keeping autolinks (`<https://…>`, `<mailto:…>`, `<a@b>`). */
function stripLeftoverTags(s: string): string {
  let out = "";
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf("<", i);
    if (lt < 0) { out += s.slice(i); break; }
    out += s.slice(i, lt);
    const gt = s.indexOf(">", lt + 1);
    if (gt < 0) { out += s.slice(lt); break; }
    const inner = s.slice(lt + 1, gt);
    const bare = inner.startsWith("/") ? inner.slice(1) : inner;
    const keep = !/^[A-Za-z]/.test(bare) || /^https?:/i.test(bare) || /^mailto:/i.test(bare) || /^[^ >@]+@/.test(bare);
    if (keep) out += s.slice(lt, gt + 1);
    i = gt + 1;
  }
  return out;
}

/** Plain text of a heading line (inline markdown/HTML stripped). */
export function headingPlainText(text: string): string {
  const plain = String(text || "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
  return stripHtmlTags(plain)
    .replace(/[`*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const TOC_MARKER = /^[ \t]*(?:\[\[?toc\]?\]|\[\[_toc_\]\]|<!--[ \t]*toc[ \t]*-->)[ \t]*\r?$/i;

/**
 * Decide whether to emit a Word TOC field: an explicit `[TOC]` / `[[TOC]]` /
 * `[[_TOC_]]` / `<!-- TOC -->` marker, or at least `minHeadings` headings.
 * Markers and headings inside fenced code blocks are ignored.
 */
export function planTableOfContents(markdown: string, minHeadings = 2): TocPlan {
  const out: string[] = [];
  let fenceChar = "";
  let fenceLen = 0;
  let marker = false;
  let headings = 0;
  const entries: Array<{ title: string; level: number }> = [];
  for (const line of String(markdown || "").split("\n")) {
    const fence = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) {
      const ch = fence[1][0];
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = fence[1].length;
      } else if (ch === fenceChar && fence[1].length >= fenceLen) {
        fenceChar = "";
        fenceLen = 0;
      }
      out.push(line);
      continue;
    }
    if (!fenceChar) {
      const h = line.match(/^ {0,3}(#{1,6})[ \t]+(.+)$/);
      if (h) {
        headings++;
        if (h[1].length <= 3) entries.push({ level: h[1].length, title: headingPlainText(h[2]) });
      }
    }
    if (!fenceChar && TOC_MARKER.test(line)) {
      marker = true;
      continue;
    }
    out.push(line);
  }
  return { markdown: out.join("\n"), toc: marker || headings >= minHeadings, headings, entries };
}

/* ───────────────────────────── HTML normalization ───────────────────────────── */

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  hellip: "…", mdash: "—", ndash: "–", copy: "©", reg: "®", trade: "™",
  times: "×", divide: "÷", rarr: "→", larr: "←", uarr: "↑", darr: "↓",
  check: "✓", cross: "✗",
};

export function decodeEntities(text: string): string {
  return String(text || "").replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, ent: string) => {
    if (ent[0] === "#") {
      const n = ent[1].toLowerCase() === "x" ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : whole;
    }
    return NAMED_ENTITIES[ent.toLowerCase()] ?? whole;
  });
}

const SUP: Record<string, string> = { "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹", "+": "⁺", "-": "⁻", "=": "⁼", "(": "⁽", ")": "⁾", n: "ⁿ", i: "ⁱ" };
const SUB: Record<string, string> = { "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄", "5": "₅", "6": "₆", "7": "₇", "8": "₈", "9": "₉", "+": "₊", "-": "₋", "=": "₌", "(": "₍", ")": "₎", a: "ₐ", e: "ₑ", o: "ₒ", x: "ₓ", h: "ₕ", k: "ₖ", l: "ₗ", m: "ₘ", n: "ₙ", p: "ₚ", s: "ₛ", t: "ₜ" };

function mapChars(text: string, table: Record<string, string>): string | null {
  let out = "";
  for (const ch of text) {
    const mapped = table[ch.toLowerCase()];
    if (mapped === undefined) return null;
    out += mapped;
  }
  return out;
}

function underline(text: string): string {
  return Array.from(text).map((ch) => (/\s/.test(ch) ? ch : ch + "\u0332")).join("");
}

function cleanCell(html: string): string {
  const s = String(html || "")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "");
  // Entities decode into markup (`&lt;script&gt;` becomes a real tag), so strip
  // once more after decoding, comments first (an unclosed one eats the rest).
  return decodeEntities(s)
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "")
    // A table cell is plain text: no markup may survive, so drop every
    // remaining "<" outright rather than trusting multi-character strips.
    .replace(/</g, "")
    .replace(/\s+/g, " ").trim().replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
}

function htmlTableToMarkdown(table: string): string {
  const rows = [...table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map((m) => m[1]);
  const tableRows = rows
    .map((row) => [...row.matchAll(/<(td|th)\b[^>]*>([\s\S]*?)<\/\1>/gi)].map((m) => cleanCell(m[2])))
    .filter((cells) => cells.length > 0);
  if (!tableRows.length) return "";
  const cols = Math.max(...tableRows.map((r) => r.length));
  const pad = (r: string[]) => [...r, ...Array(cols - r.length).fill("")];
  const header = pad(tableRows[0]);
  const body = tableRows.slice(1).map(pad);
  const line = (cells: string[]) => "| " + cells.join(" | ") + " |";
  return [line(header), "| " + header.map(() => "---").join(" | ") + " |", ...body.map(line)].join("\n");
}

function convertInlineTag(name: string, inner: string): string {
  const n = name.toLowerCase();
  if (n === "b" || n === "strong" || n === "mark") return "**" + inner + "**";
  if (n === "i" || n === "em" || n === "cite") return "*" + inner + "*";
  if (n === "s" || n === "del" || n === "strike") return "~~" + inner + "~~";
  if (n === "code" || n === "kbd" || n === "samp" || n === "tt") return "`" + inner + "`";
  if (n === "u") return underline(inner);
  if (n === "sup") return mapChars(inner, SUP) ?? inner;
  if (n === "sub") return mapChars(inner, SUB) ?? inner;
  return inner; // span/font/small/...: keep the text, drop the styling
}

/**
 * Best-effort HTML → markdown normalization for the docx converter.
 * Handles the constructs AI answers typically emit (inline formatting, <br>,
 * links, images, details, simple tables/lists/headings) and strips the rest so
 * no raw tag ends up in the Word document.
 */
export function normalizeHtmlForDocx(markdown: string): string {
  // Code is literal: protect fenced blocks and inline spans from the HTML pass.
  const stash: string[] = [];
  const keep = (m: string) => "@@AITI_CODE_" + (stash.push(m) - 1) + "@@";
  let s = String(markdown || "")
    .replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, keep)
    .replace(/`[^`\n]+`/g, keep);
  s = stripHtmlComments(s);

  // Fenced code inside <pre><code class="language-x">
  s = s.replace(/<pre\b[^>]*>\s*<code\b([^>]*)>([\s\S]*?)<\/code>\s*<\/pre>/gi, (_m, attrs: string, code: string) => {
    const lang = (String(attrs).match(/class\s*=\s*["'][^"']*language-([\w-]+)/i) || [])[1] || "";
    return "\n```" + lang + "\n" + decodeEntities(stripHtmlTags(code)) + "\n```\n";
  });

  // Simple HTML tables
  s = s.replace(/<table\b[^>]*>[\s\S]*?<\/table>/gi, (table) => "\n" + htmlTableToMarkdown(table) + "\n");

  // Lists (one level; nested lists keep their text)
  s = s.replace(/<(ul|ol)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, tag: string, inner: string) => {
    let n = 0;
    const items = [...inner.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)].map((li) => {
      n++;
      const content = normalizeHtmlForDocx(li[1]).trim().replace(/\n+/g, " ");
      return (tag.toLowerCase() === "ol" ? n + ". " : "- ") + content;
    });
    return "\n" + items.join("\n") + "\n";
  });

  // Blockquote
  s = s.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner: string) =>
    "\n" + normalizeHtmlForDocx(inner).trim().split("\n").map((l) => "> " + l).join("\n") + "\n");

  // Headings
  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl: string, inner: string) =>
    "\n" + "#".repeat(Number(lvl)) + " " + stripHtmlTags(inner).trim() + "\n");

  // Images and links
  s = s.replace(/<img\b[^>]*>/gi, (tag) => {
    const src = (tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i) || [])[1] || "";
    const alt = (tag.match(/\balt\s*=\s*["']([^"']*)["']/i) || [])[1] || "";
    return src ? "![" + alt + "](" + src + ")" : "";
  });
  s = s.replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) =>
    "[" + stripHtmlTags(inner).trim() + "](" + href + ")");

  // Line-ish tags
  s = s.replace(/<br\s*\/?>/gi, "  \n");
  s = s.replace(/<hr\b[^>]*\/?>/gi, "\n\n---\n\n");

  // Paired inline formatting (repeat for nesting)
  const inlineNames = "b|strong|i|em|cite|s|del|strike|code|kbd|samp|tt|u|sup|sub|mark|span|font|small";
  const inlineRe = new RegExp("<(" + inlineNames + ")\\b[^>]*>([\\s\\S]*?)<\\/\\1\\s*>", "gi");
  for (let pass = 0; pass < 5; pass++) {
    const next = s.replace(inlineRe, (_m, name: string, inner: string) => convertInlineTag(name, inner));
    if (next === s) break;
    s = next;
  }

  // Remaining block tags: keep their text, separate blocks with blank lines
  s = s.replace(/<\/?(?:div|p|details|summary|section|figure|figcaption|dl|dt|dd|center|article|header|footer|main|aside|nav)\b[^>]*>/gi, "\n");

  // Any tag still left (keep CommonMark autolinks like <https://…> / <mailto:…> / <a@b>)
  s = stripLeftoverTags(s);

  s = decodeEntities(s);
  s = s.replace(/\n{3,}/g, "\n\n");
  return s.replace(/@@AITI_CODE_(\d+)@@/g, (_m, i: string) => stash[Number(i)] ?? "");
}

/* ───────────────────────────── images ───────────────────────────── */

/** Sniff one of the image formats Word supports from the leading magic bytes. */
export function sniffImageType(bytes: Uint8Array): DocxImageType | null {
  const b = bytes || new Uint8Array(0);
  if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b.length >= 4 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return "gif";
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return "bmp";
  return null;
}

/** True when the payload looks like an SVG document (XML prolog/comments allowed). */
export function isSvgPayload(bytes: Uint8Array): boolean {
  const head = new TextDecoder("utf-8", { fatal: false }).decode((bytes || new Uint8Array(0)).slice(0, 2048));
  if (/^\s*(\u0000|\u0001)/.test(head)) return false; // binary junk
  return /<svg[\s>]/i.test(head);
}

/** Resolve a markdown image href to an absolute URL (null = leave it out). */
export function resolveImageHref(href: string, base?: string | null): string | null {
  const h = String(href || "").trim();
  if (!h) return null;
  if (/^(data:|blob:|https?:)/i.test(h)) return h;
  if (!base) return null;
  try {
    return new URL(h, base).href;
  } catch {
    return null;
  }
}

/** Presentation properties copied from the computed style before embedding SVG in Word. */
const SVG_STYLE_PROPS = [
  "fill", "fill-opacity", "stroke", "stroke-width", "stroke-opacity", "stroke-dasharray",
  "stroke-linecap", "stroke-linejoin", "opacity", "color", "paint-order",
  "font-family", "font-size", "font-weight", "font-style", "text-anchor", "dominant-baseline",
  "marker-start", "marker-mid", "marker-end",
] as const;

/** CSS rgb()/rgba() → Word-friendly hex (+ opacity). */
export function normalizeCssColor(v: string): { value: string; alpha?: string } {
  const m = String(v || "").match(/^rgba?\(([^)]+)\)$/i);
  if (!m) return { value: v };
  const parts = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
  if (parts.length < 3 || parts.slice(0, 3).some((n) => !Number.isFinite(n))) return { value: v };
  const hex = "#" + parts.slice(0, 3).map((n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0")).join("");
  return { value: hex, alpha: parts[3] !== undefined && parts[3] < 1 ? String(parts[3]) : undefined };
}

/**
 * Inline computed styles into an SVG document. Word's SVG renderer ignores
 * `<style>` blocks (mermaid puts edge strokes there, so lines disappear);
 * presentation attributes survive. Rendering happens in a hidden iframe so the
 * host page's CSS cannot leak into the computed values.
 */
export async function inlineSvgStyles(svg: string): Promise<string> {
  if (typeof document === "undefined" || !document.body) return svg;
  const frame = document.createElement("iframe");
  frame.style.cssText = "position:fixed;left:-10000px;top:0;width:1200px;height:1200px;border:0;visibility:hidden";
  document.body.appendChild(frame);
  try {
    const doc = frame.contentDocument;
    const win = frame.contentWindow;
    if (!doc || !win) return svg;
    doc.open();
    doc.write("<!DOCTYPE html><html><head><meta charset=\"utf-8\"><style>html,body{margin:0;background:#fff}</style></head><body></body></html>");
    doc.close();
    const holder = doc.createElement("div");
    holder.innerHTML = svg;
    doc.body.appendChild(holder);
    const root = holder.querySelector("svg");
    if (!root) return svg;
    for (const el of [root, ...root.querySelectorAll("*")]) {
      const cs = win.getComputedStyle(el as Element);
      for (const prop of SVG_STYLE_PROPS) {
        let v = cs.getPropertyValue(prop);
        if (!v || v === "normal" || v === "auto") continue;
        if ((prop.startsWith("marker") || prop === "stroke-dasharray") && v === "none") continue;
        let alpha: string | undefined;
        if (prop === "fill" || prop === "stroke" || prop === "color") {
          const c = normalizeCssColor(v);
          v = c.value;
          alpha = c.alpha;
        }
        try { (el as Element).setAttribute(prop, v); } catch { /* readonly attr */ }
        if (alpha) {
          try { (el as Element).setAttribute(prop + "-opacity", alpha); } catch { /* readonly attr */ }
        }
      }
    }
    return new XMLSerializer().serializeToString(root);
  } catch {
    return svg;
  } finally {
    frame.remove();
  }
}

/** Give an SVG an explicit pixel size (viewBox fallback) so <img>/canvas can raster it. */
export function normalizeSvgSize(svg: string, maxSide = 2000, defaultWidth = 0): { svg: string; width: number; height: number } {
  const text = String(svg || "");
  const open = (text.match(/<svg\b[^>]*>/i) || [""])[0];
  const vb = open.match(/viewBox\s*=\s*["']\s*([-\d.]+)[\s,]+([-\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
  const attr = (name: string) => {
    const m = open.match(new RegExp("\\s" + name + "\\s*=\\s*[\"']([\\d.]+)(?:px)?[\"']", "i"));
    return m ? Number(m[1]) : NaN;
  };
  let w = attr("width");
  let h = attr("height");
  // Browsers size an <img> with no intrinsic width at 300px (aspect ratio from viewBox);
  // mirror that instead of using the viewBox width, or small files look tiny in Word.
  if ((!Number.isFinite(w) || w <= 0) && defaultWidth > 0 && vb) {
    const ratio = Number(vb[4]) / Number(vb[3]);
    w = defaultWidth;
    h = Number.isFinite(ratio) && ratio > 0 ? defaultWidth * ratio : defaultWidth * 0.75;
  }
  if (!Number.isFinite(w) || w <= 0) w = vb ? Number(vb[3]) : 600;
  if (!Number.isFinite(h) || h <= 0) h = vb ? Number(vb[4]) : 400;
  if (!Number.isFinite(w) || w <= 0) w = 600;
  if (!Number.isFinite(h) || h <= 0) h = 400;
  const scale = Math.min(1, maxSide / Math.max(w, h));
  w = Math.max(1, Math.round(w * scale));
  h = Math.max(1, Math.round(h * scale));
  const out = text.replace(/<svg\b([^>]*)>/i, (_m, attrs: string) => {
    const cleaned = String(attrs)
      .replace(/\swidth\s*=\s*["'][^"']*["']/i, "")
      .replace(/\sheight\s*=\s*["'][^"']*["']/i, "");
    return "<svg" + cleaned + ' width="' + w + '" height="' + h + '">';
  });
  return { svg: out, width: w, height: h };
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("image decode failed"));
    img.src = url;
  });
}

async function canvasPng(source: CanvasImageSource, width: number, height: number, background?: string): Promise<{ data: Uint8Array; width: number; height: number } | null> {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  if (background) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) return null;
  return { data: new Uint8Array(await blob.arrayBuffer()), width: canvas.width, height: canvas.height };
}

/** Rasterize SVG text to PNG (white page background, 2x for crisp text). */
export async function svgToPng(svg: string, scale = 2): Promise<{ data: Uint8Array; width: number; height: number } | null> {
  const sized = normalizeSvgSize(svg);
  const blob = new Blob([sized.svg], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  try {
    const img = await loadImage(url);
    const k = Math.max(1, Math.min(scale, 2400 / Math.max(sized.width, sized.height)));
    return await canvasPng(img, sized.width * k, sized.height * k, "#ffffff");
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Rasterize any browser-decodable image (WebP/AVIF/ICO/TIFF/…) to PNG. */
async function rasterToPng(bytes: Uint8Array, contentType?: string): Promise<{ data: Uint8Array; width: number; height: number } | null> {
  const blob = new Blob([bytes as unknown as BlobPart], { type: contentType || "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  try {
    const img = await loadImage(url);
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) return null;
    const k = Math.min(1, 2400 / Math.max(w, h));
    return await canvasPng(img, w * k, h * k, "#ffffff");
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function byteSize(bytes: Uint8Array): Promise<{ width: number; height: number } | null> {
  const blob = new Blob([bytes as unknown as BlobPart]);
  const cib = (globalThis as any).createImageBitmap;
  if (typeof cib === "function") {
    try {
      const bmp = await cib(blob);
      const out = bmp && bmp.width && bmp.height ? { width: bmp.width as number, height: bmp.height as number } : null;
      bmp?.close?.();
      if (out) return out;
    } catch { /* fall through */ }
  }
  if (typeof Image !== "function") return null;
  const url = URL.createObjectURL(blob);
  try {
    const img = await loadImage(url);
    return img.naturalWidth && img.naturalHeight ? { width: img.naturalWidth, height: img.naturalHeight } : null;
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Normalize SVG bytes to a vector item (SVG + PNG fallback). */
async function toVectorImage(bytes: Uint8Array, alt?: string): Promise<DocxVectorImage | null> {
  if (!isSvgPayload(bytes)) return null;
  const sized = normalizeSvgSize(await inlineSvgStyles(new TextDecoder().decode(bytes)), 2000, 300);
  const png = await svgToPng(sized.svg, 2);
  return png ? { svg: sized.svg, png: png.data, width: sized.width, height: sized.height, alt: alt || "image", fit: "down" } : null;
}

/** Normalize fetched bytes to an embeddable image (convert when Word cannot read the format). */
async function toEmbeddableImage(bytes: Uint8Array, contentType: string): Promise<MarkdownImageItem | null> {
  const native = sniffImageType(bytes);
  if (native && !isSvgPayload(bytes)) {
    const size = await byteSize(bytes);
    return size ? { type: native, data: bytes, width: size.width, height: size.height } : null;
  }
  if (isSvgPayload(bytes)) {
    const png = await svgToPng(new TextDecoder().decode(bytes));
    return png ? { type: "png", data: png.data, width: png.width, height: png.height } : null;
  }
  const png = await rasterToPng(bytes, contentType);
  return png ? { type: "png", data: png.data, width: png.width, height: png.height } : null;
}

async function fetchImageBytes(url: string, proxyUrl?: string | null): Promise<{ bytes: Uint8Array; contentType: string }> {
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error("HTTP " + r.status);
    return { bytes: new Uint8Array(await r.arrayBuffer()), contentType: r.headers.get("content-type") || "" };
  } catch (err) {
    if (!proxyUrl || !/^https?:/i.test(url)) throw err;
    const r = await fetch(proxyUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url }),
    });
    if (!r.ok) throw new Error("proxy HTTP " + r.status);
    return { bytes: new Uint8Array(await r.arrayBuffer()), contentType: r.headers.get("content-type") || "" };
  }
}

/* ───────────────────────────── mermaid ───────────────────────────── */

/** A diagram rendered on both faces: SVG for Word, PNG as the fallback. */
export interface DocxVectorImage {
  svg: string;
  png: Uint8Array;
  width: number;
  height: number;
  /** Alternative text written into the drawing properties. */
  alt?: string;
  /** "up" may scale small diagrams up to the page width; "down" never upscales. */
  fit?: "up" | "down";
  /** Prefer the PNG face over SVG (Word's SVG renderer drops marker-based edges). */
  preferRaster?: boolean;
}

/** Character ranges of fenced code blocks (images inside them stay literal). */
export function fencedCodeRanges(markdown: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let start = -1;
  let ch = "";
  let len = 0;
  let pos = 0;
  for (const line of String(markdown || "").split("\n")) {
    const m = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (m) {
      if (start < 0) { start = pos; ch = m[1][0]; len = m[1].length; }
      else if (m[1][0] === ch && m[1].length >= len) { ranges.push([start, pos + line.length]); start = -1; }
    }
    pos += line.length + 1;
  }
  if (start >= 0) ranges.push([start, markdown.length]);
  return ranges;
}

/** Mermaid fence bodies in document order. */
export function collectMermaidFences(markdown: string): string[] {
  const re = /^(`{3,})[ \t]*mermaid[ \t]*\r?\n([\s\S]*?)^\1[ \t]*$/gm;
  return [...String(markdown || "").matchAll(re)].map((m) => m[2]);
}

export interface CodeBlock {
  lang: string;
  code: string;
}

/** Fenced code blocks with their info-string language, in document order. */
export function collectCodeBlocks(markdown: string): CodeBlock[] {
  const out: CodeBlock[] = [];
  let fence = "";
  let lang = "";
  let buf: string[] = [];
  for (const line of String(markdown || "").split("\n")) {
    const m = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!fence) {
      if (m) { fence = m[1]; lang = (m[2].trim().split(/\s+/)[0] || "").replace(/[{}]/g, ""); buf = []; }
      continue;
    }
    if (m && m[1][0] === fence[0] && m[1].length >= fence.length) {
      out.push({ lang, code: buf.join("\n") });
      fence = "";
      continue;
    }
    buf.push(line);
  }
  return out;
}

/** Style id carrying a code block's language (MdCode-java). */
export function codeStyleId(lang: string): string {
  return "MdCode-" + String(lang || "").replace(/[^A-Za-z0-9_+.#-]/g, "-").slice(0, 40);
}

/**
 * GFM task markers -> Unicode boxes. markdown-docx drops the checkbox when the
 * item also starts with an ordered-list marker (`- [x] 1. …`), and Word writes
 * the checkbox as a w:sym mammoth cannot map back. Plain ☑/☐ text survives both ways.
 */
export function taskMarkersToSymbols(markdown: string): string {
  let fence = "";
  return String(markdown || "").split("\n").map((line) => {
    const m = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (m) {
      if (!fence) fence = m[1];
      else if (m[1][0] === fence[0] && m[1].length >= fence.length) fence = "";
      return line;
    }
    if (fence) return line;
    return line.replace(/^(\s*[-*+]\s+)\[([ xX])\]\s?/, (_m, lead: string, mark: string) => lead + (mark.toLowerCase() === "x" ? "☑ " : "☐ "));
  }).join("\n");
}

/* ───────────────────────────── table column widths ───────────────────────────── */

/* markdown-docx splits table columns equally, which balloons row height when one
 * column holds long titles and another huge lists/code (see
 * tools/patch-markdown-docx.mjs for the `tableColumnWidths` hook). These helpers
 * give each column its content-proportional share — floored so narrow columns
 * keep short words intact — and then minimise the estimated total table height.
 * Only proportions matter: markdown-docx renders tables at 100% page width. */

/** markdown-docx page geometry: A4 (11906 twips) with default 1440-twip margins. */
export const TABLE_USABLE_TWIPS = 11906 - 1440 * 2;
/** 1 char unit ≈ half an em of the 12pt table text, ×1.06 wrap-estimation slack. */
const TABLE_UNIT_TWIPS = 12 * 0.5 * 20 * 1.06;
/** Word default cell side margins (108 twips each) plus borders. */
const TABLE_CELL_PAD_TWIPS = 240;
/** Hard floor per column so no column can collapse entirely. */
const TABLE_MIN_COL_TWIPS = 360;

const RE_WIDE_CHAR = /[\u1100-\u115F\u2E80-\u303F\u3040-\u318F\u3260-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/;
const RE_AMBIGUOUS_CHAR = /[\u2013\u2014\u2018\u2019\u201C\u201D\u2026\u2022\u25CF\u00B0\u00D7\u00B1\u2190-\u21FF\u2500-\u257F]/;

/** Approximate display width of one char in half-em units (CJK = 2). */
export function charUnits(ch: string): number {
  return RE_WIDE_CHAR.test(ch) ? 2 : RE_AMBIGUOUS_CHAR.test(ch) ? 1.5 : 1;
}

function units(text: string): number {
  let w = 0;
  for (const ch of text) w += charUnits(ch);
  return w;
}

/** Breakable units: spaces break; `/` and `-` break after themselves (Word wraps
 * URLs and slashed ids there); CJK chars break individually; other latin runs
 * stay intact (Word force-breaks overlong runs at the cell edge). */
export function breakUnits(text: string): string[] {
  const segs: string[] = [];
  for (const chunk of String(text || "").split(/\s+/)) {
    if (!chunk) continue;
    let seg = "";
    for (const ch of chunk) {
      seg += ch;
      if (ch === "/" || ch === "-") { segs.push(seg); seg = ""; }
    }
    if (seg) segs.push(seg);
  }
  const toks: string[] = [];
  for (const seg of segs) {
    let buf = "";
    for (const ch of seg) {
      if (charUnits(ch) >= 2) {
        if (buf) { toks.push(buf); buf = ""; }
        toks.push(ch);
      } else buf += ch;
    }
    if (buf) toks.push(buf);
  }
  return toks;
}

/** Greedy-wrap estimate of the line count `text` needs at `widthUnits`. */
export function wrapLineCount(text: string, widthUnits: number): number {
  const toks = breakUnits(text);
  if (!toks.length || widthUnits <= 0) return 1;
  let lines = 1, cur = 0, full = false;
  for (const tok of toks) {
    if (full) { lines++; full = false; } // previous line filled exactly, more content follows
    const tw = units(tok);
    if (tw <= widthUnits - cur) {
      cur += tw + 1;
      if (cur >= widthUnits) { cur = 0; full = true; }
    } else if (tw <= widthUnits) {
      lines++;
      cur = tw + 1;
      if (cur >= widthUnits) { cur = 0; full = true; }
    } else {
      // Token longer than the column: Word force-breaks at the cell edge. The
      // first chunk fills the current line, the rest takes full lines.
      const avail = widthUnits - cur;
      const rest = tw - avail;
      const extra = Math.ceil(rest / widthUnits);
      lines += extra;
      cur = rest - (extra - 1) * widthUnits;
      if (cur >= widthUnits) { cur = 0; full = true; }
    }
  }
  return lines;
}

/** Strip inline-markdown noise so width estimation sees roughly what Word shows. */
function cellPlainText(text: string): string {
  return String(text || "")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/<[^>]*$/, "")
    .replace(/</g, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`/g, "")
    .replace(/\*\*|__|~~/g, "")
    .replace(/(^|[^*\w])\*(?=[^\s*])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** (natural width, longest unbreakable token) of a column, in char units. */
function columnMetrics(cells: string[]): { nat: number; tok: number } {
  let nat = 0, tok = 0;
  for (const cell of cells) {
    const toks = breakUnits(cell);
    nat = Math.max(nat, toks.reduce((s, t) => s + units(t) + 1, 0));
    for (const t of toks) tok = Math.max(tok, units(t));
  }
  return { nat, tok };
}

/** When floors overflow the width, shrink only the large ones; small columns
 * keep their floor so short words like changed/removed are never split. */
function fitFloors(floor: number[], total: number): number[] {
  const small = 12;
  const sum = floor.reduce((a, b) => a + b, 0);
  if (sum <= total) return floor;
  const largeSum = floor.filter((f) => f > small).reduce((a, b) => a + b, 0);
  if (largeSum <= 0) return floor.map((f) => f * total / sum);
  const scale = Math.max(0.35, (largeSum - (sum - total)) / largeSum);
  return floor.map((f) => (f <= small ? f : Math.max(f * scale, 6)));
}

/** Reserve every column's floor first, then share the remainder by natural width. */
function waterFill(nat: number[], floor: number[], total: number): number[] {
  const natSum = nat.reduce((a, b) => a + b, 0);
  const rem = total - floor.reduce((a, b) => a + b, 0);
  if (rem <= 0 || natSum <= 0) return floor.slice();
  return floor.map((f, j) => f + nat[j] / natSum * rem);
}

/** Estimated table height (lines of the tallest cell per row, summed). */
function estimatedHeight(rows: string[][], widths: number[]): number {
  const usable = widths.map((w) => Math.max(w - TABLE_CELL_PAD_TWIPS / TABLE_UNIT_TWIPS, 2));
  let h = 0;
  for (const row of rows) {
    let tallest = 1;
    for (let j = 0; j < row.length; j++) tallest = Math.max(tallest, wrapLineCount(row[j], usable[j]));
    h += tallest;
  }
  return h;
}

/**
 * Content-aware grid column widths for one markdown table, in twips summing to
 * the usable page width (markdown-docx's `tableColumnWidths` hook; see
 * tools/patch-markdown-docx.mjs). Falls back to null (equal split) for tables
 * with no columns.
 */
export function computeTableColumnWidths(block: {
  header: Array<string | { text?: string } | undefined>;
  rows: Array<Array<string | { text?: string } | undefined>>;
}): number[] | null {
  const cellText = (c: string | { text?: string } | undefined) =>
    cellPlainText(typeof c === "string" ? c : (c && c.text) || "");
  const header = ((block.header || []).filter(Boolean) as Array<Exclude<typeof block.header[number], undefined>>);
  const ncols = header.length;
  if (!ncols) return null;
  const rows: string[][] = [header.map((c) => cellText(c))];
  for (const row of block.rows || []) {
    const cells = (row || []).map((c) => cellText(c));
    while (cells.length < ncols) cells.push("");
    rows.push(cells.slice(0, ncols));
  }

  const metrics = [];
  for (let j = 0; j < ncols; j++) metrics.push(columnMetrics(rows.map((r) => r[j])));
  // Widths carry each column's cell padding, so the text budget that floors and
  // wrapping estimates share is the usable width minus every column's padding.
  const totalUnits = (TABLE_USABLE_TWIPS - ncols * TABLE_CELL_PAD_TWIPS) / TABLE_UNIT_TWIPS;
  const floorCap = Math.max(6, 0.30 * totalUnits);
  const floor = fitFloors(metrics.map((m) => Math.min(m.tok, floorCap)), totalUnits);
  const nat = metrics.map((m) => m.nat);
  let best = waterFill(nat, floor, totalUnits);
  let bestCost = estimatedHeight(rows, best);

  // Pairwise local search with line search: move width to the heavier column
  // while the estimated total height shrinks. One step often ties (cost plateau),
  // so each ordered pair tries k steps and takes the best k. Floors stay inviolable.
  const step = Math.max(2, totalUnits * 0.04);
  const floorSum = floor.reduce((a, b) => a + b, 0);
  for (let pass = 0; pass < 60; pass++) {
    let improved = false;
    for (let a = 0; a < ncols; a++) {
      for (let b = 0; b < ncols; b++) {
        if (a === b) continue;
        const room = Math.floor((best[b] - floor[b]) / step);
        if (room < 1) continue;
        const capA = Math.floor((totalUnits - floorSum + floor[a] - best[a]) / step);
        const maxK = Math.min(room, capA, 24);
        let bestK = 0, bestCostK = bestCost;
        for (let k = 1; k <= maxK; k++) {
          const trial = best.slice();
          trial[a] += k * step;
          trial[b] -= k * step;
          const cost = estimatedHeight(rows, trial);
          if (cost < bestCostK) { bestCostK = cost; bestK = k; }
        }
        if (bestK > 0) {
          best[a] += bestK * step;
          best[b] -= bestK * step;
          bestCost = bestCostK;
          improved = true;
        }
      }
    }
    if (!improved) break;
  }

  let twips = best.map((w) => w * TABLE_UNIT_TWIPS + TABLE_CELL_PAD_TWIPS);
  const scale = TABLE_USABLE_TWIPS / twips.reduce((a, b) => a + b, 0);
  twips = twips.map((w) => w * scale);
  if (twips.some((w) => w < TABLE_MIN_COL_TWIPS)) {
    twips = twips.map((w) => Math.max(w, TABLE_MIN_COL_TWIPS));
    const sum = twips.reduce((a, b) => a + b, 0);
    twips = twips.map((w) => w * TABLE_USABLE_TWIPS / sum);
  }
  return twips.map((w) => Math.max(1, Math.round(w)));
}

/** Plain text of a docx XmlComponent tree (Paragraph → runs → text). */
export function paragraphText(node: any): string {
  if (typeof node === "string") return node;
  if (!node) return "";
  if (Array.isArray(node)) return node.map(paragraphText).join("");
  if (Array.isArray(node.root)) return paragraphText(node.root);
  return "";
}

/** Placeholder paragraph turned into the Word TOC field after conversion. */
const TOC_TOKEN = "@@AITI_TOC@@";

/**
 * Take a leading level-1 heading out of the body (Word convention: it is the
 * document title, shown before metadata/TOC and kept out of the TOC itself).
 */
export function extractLeadingTitle(body: string): { title: string | null; rest: string } {
  const lines = String(body || "").split("\n");
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i++;
  if (i >= lines.length || !/^#\s+\S/.test(lines[i])) return { title: null, rest: body };
  return { title: lines[i].trim(), rest: [...lines.slice(0, i), ...lines.slice(i + 1)].join("\n") };
}

/* ───────────────────────────── main ───────────────────────────── */

export interface MarkdownToDocxOptions {
  /** Absolute base URL of the markdown file's directory (relative images resolve against it). */
  imageBase?: string | null;
  /** Same-origin image proxy endpoint used when a remote image is CORS-blocked. */
  imageProxyUrl?: string | null;
  /** Render a mermaid fence to an SVG/PNG pair (null = keep the code block). */
  mermaidAdapter?: (code: string) => Promise<DocxVectorImage | null>;
}

export interface DocxExportResult {
  blob: Blob;
  /** Image hrefs that could not be embedded (reported to the user, never silent). */
  failedImages: string[];
  /** Mermaid fences that could not be rendered. */
  failedMermaid: number;
}

/** Convert markdown to a Word document. Rejects only on structural failures. */
export async function markdownToDocxBlob(markdown: string, opts: MarkdownToDocxOptions = {}): Promise<DocxExportResult> {
  const { meta, body, raw } = splitFrontmatter(markdown);
  const lead = extractLeadingTitle(body);
  const toc = planTableOfContents(lead.rest);
  const wantToc = toc.toc && toc.entries.length > 0;
  // Document order (Word convention): title → metadata → TOC → content.
  let md = [
    lead.title || "",
    raw ? frontmatterToYamlFence(raw) : "",
    wantToc ? TOC_TOKEN : "",
    toc.markdown,
  ].filter((part) => part.trim() !== "").join("\n\n");

  let failedMermaid = 0;
  const mermaidImages: Array<DocxVectorImage | null> = [];
  if (opts.mermaidAdapter) {
    for (const code of collectMermaidFences(md)) {
      let img: DocxVectorImage | null = null;
      try { img = await opts.mermaidAdapter(code); } catch { img = null; }
      if (!img) failedMermaid++;
      mermaidImages.push(img);
    }
    if (mermaidImages.some(Boolean)) {
      // Swap rendered fences for unique placeholder paragraphs; the docx pass below
      // turns them into SVG images (code blocks are handled by markdown-docx itself,
      // so there is no block-render hook to intercept).
      let n = 0;
      md = md.replace(/^(`{3,})[ \t]*mermaid[ \t]*\r?\n([\s\S]*?)^\1[ \t]*$/gm, (whole) => {
        const img = mermaidImages[n];
        const token = "\n\n@@AITI_MERMAID_" + n + "@@\n\n";
        n++;
        return img ? token : whole;
      });
    }
  }
  md = normalizeHtmlForDocx(md);
  md = taskMarkersToSymbols(md);

  // SVG file images: embed as vectors too (same placeholder mechanism as mermaid).
  // Only .svg/data-svg hrefs are probed; other images keep the normal adapter path.
  const svgVectors: Array<{ token: string; img: DocxVectorImage }> = [];
  if (opts.imageBase) {
    const ranges = fencedCodeRanges(md);
    const inCode = (i: number) => ranges.some(([a, b]) => i >= a && i < b);
    const re = /!\[([^\]]*)\]\(\s*(<[^>]+>|[^)\s]+)(?:\s+["'][^"']*["'])?\s*\)/g;
    let out = "";
    let last = 0;
    for (const m of md.matchAll(re)) {
      const at = m.index ?? 0;
      const href = (m[2] || "").replace(/^<|>$/g, "");
      if (inCode(at) || !(/^data:image\/svg\+xml/i.test(href) || /\.svg(?:[?#]|$)/i.test(href))) continue;
      const url = resolveImageHref(href, opts.imageBase);
      if (!url) continue;
      try {
        const { bytes } = await fetchImageBytes(url, opts.imageProxyUrl);
        const img = await toVectorImage(bytes, m[1]);
        if (!img) continue;
        const token = "\n\n@@AITI_SVG_IMG_" + svgVectors.length + "@@\n\n";
        svgVectors.push({ token: token.trim(), img });
        out += md.slice(last, at) + token;
        last = at + m[0].length;
      } catch { /* leave the original markdown: the adapter reports the failure */ }
    }
    if (last > 0) md = out + md.slice(last);
  }

  const codeBlocks = collectCodeBlocks(md);
  const codeLangs = [...new Set(codeBlocks.map((b) => b.lang).filter(Boolean).map(codeStyleId))];
  const codeExternalStyles = codeLangs.length
    ? '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
      + codeLangs.map((id) => '<w:style w:type="paragraph" w:styleId="' + id + '"><w:name w:val="' + id + '"/><w:basedOn w:val="MdCode"/><w:qFormat/></w:style>').join("")
      + "</w:styles>"
    : undefined;

  const failedImages: string[] = [];
  const rememberFailure = (href: string) => {
    const label = href || "(empty)";
    if (!failedImages.includes(label)) failedImages.push(label);
  };

  // Lazy chunk: pulled on first use only (see module header).
  const { MarkdownDocx, Packer } = await import("markdown-docx");
  const document = {
    title: meta.title,
    creator: meta.author || meta.creator,
    description: meta.description || meta.summary,
    keywords: meta.tags || meta.keywords,
    subject: meta.subject,
    externalStyles: codeExternalStyles,
    // Word refreshes the TOC/page fields on open instead of showing stale entries.
    features: wantToc ? { updateFields: true } : undefined,
  };
  const inst = new MarkdownDocx(md, {
    math: { engine: "katex", libreOfficeCompat: true },
    document,
    // Content-aware table columns instead of markdown-docx's equal split (see
    // the table column widths section above and tools/patch-markdown-docx.mjs).
    tableColumnWidths: computeTableColumnWidths,
    theme: { imageDefaultSize: "auto", imageHorizontalAlign: "center", lineSpacing: 1.5, collapseEmptyLines: true },
    imageAdapter: async (token): Promise<MarkdownImageItem | null> => {
      const href = String(token.href || "").trim();
      const url = resolveImageHref(href, opts.imageBase);
      if (!url) {
        rememberFailure(href);
        return null;
      }
      try {
        const { bytes, contentType } = await fetchImageBytes(url, opts.imageProxyUrl);
        const item = await toEmbeddableImage(bytes, contentType);
        if (!item) rememberFailure(href);
        return item;
      } catch {
        rememberFailure(href);
        return null;
      }
    },
  });

  const file = await inst.toDocument();
  const bodyRoot = (file as any)?.documentWrapper?.document?.Body?.root as unknown[] | undefined;

  // Code blocks: give each block a language-carrying style (MdCode-<lang>) so the
  // reverse converter can rebuild ```<lang> fences. MdCode paragraphs are emitted
  // line by line; a block starts when the previous paragraph was not code.
  if (codeLangs.length && bodyRoot) {
    const { Paragraph, TextRun } = await import("docx");
    let blockIndex = 0;
    let currentStyle = "";
    let prevCode = false;
    const adjacentBlocks: number[] = [];
    for (let i = 0; i < bodyRoot.length; i++) {
      const p: any = bodyRoot[i];
      const isCode = p?.options?.style === "MdCode";
      if (isCode) {
        // A block starts at the first MdCode paragraph, or when the paragraph text
        // matches the first non-empty line of the next expected block (two blocks can
        // be adjacent once separator paragraphs are collapsed). Multi-line blocks such
        // as the YAML frontmatter are one paragraph with line breaks, so compare with
        // startsWith instead of equality.
        const expected = (codeBlocks[blockIndex]?.code.split("\n").find((l) => l.trim()) || "").trim();
        const text = paragraphText(p).trim();
        if (!prevCode || (expected && text.startsWith(expected))) {
          // Two code blocks with no paragraph between them would be merged by the
          // importer's `pre:separator` style mapping; remember to split them.
          if (prevCode && blockIndex > 0) adjacentBlocks.push(i);
          currentStyle = codeBlocks[blockIndex]?.lang ? codeStyleId(codeBlocks[blockIndex].lang) : "";
          blockIndex++;
        }
      }
      prevCode = isCode;
      if (isCode && currentStyle) {
        const kids = ((p.root || []) as any[]).filter((c: any) => c?.rootKey !== "w:pPr");
        bodyRoot[i] = new Paragraph({ style: currentStyle, children: kids });
      }
    }
    // Zero-width separator: invisible in Word, removed by the reverse converter.
    for (const at of adjacentBlocks.reverse()) {
      bodyRoot.splice(at, 0, new Paragraph({ children: [new TextRun("\u200b")] }));
    }
  }

  // Leading H1 = document title: keep the H1 look but remove its outline level so a
  // Word TOC update does not list the title itself.
  if (lead.title && bodyRoot) {
    const { Paragraph } = await import("docx");
    const titleText = headingPlainText(lead.title.replace(/^#\s+/, ""));
    const idx = bodyRoot.findIndex((n: any) => n?.options?.style === "MdHeading1" && paragraphText(n).trim() === titleText);
    if (idx >= 0) {
      const kids = ((bodyRoot[idx] as any).root || []).filter((c: any) => c?.rootKey !== "w:pPr");
      bodyRoot[idx] = new Paragraph({ style: "MdHeading1", outlineLevel: 9, children: kids });
    }
  }

  // Vector placeholders (mermaid + SVG images): replace the paragraph with an SVG image.
  const vectors = new Map<string, DocxVectorImage>();
  mermaidImages.forEach((img, i) => { if (img) vectors.set("@@AITI_MERMAID_" + i + "@@", img); });
  for (const v of svgVectors) vectors.set(v.token, v.img);
  if (vectors.size > 0 && bodyRoot) {
    const { Paragraph, ImageRun, AlignmentType } = await import("docx");
    for (let i = 0; i < bodyRoot.length; i++) {
      const text = paragraphText(bodyRoot[i]);
      let img: DocxVectorImage | undefined;
      for (const [token, candidate] of vectors) {
        if (text.includes(token)) { img = candidate; break; }
      }
      if (!img) continue;
      const k = img.fit === "up" ? Math.min(600 / img.width, 760 / img.height, 4) : Math.min(1, 600 / img.width, 760 / img.height);
      const transformation = { width: Math.max(1, Math.round(img.width * k)), height: Math.max(1, Math.round(img.height * k)) };
      const altText = { title: img.alt || "mermaid", description: img.alt || "mermaid diagram", name: img.alt || "mermaid" };
      bodyRoot[i] = new Paragraph({
        alignment: AlignmentType.CENTER,
        children: [img.preferRaster
          ? new ImageRun({ type: "png", data: img.png, transformation, altText })
          : new ImageRun({ type: "svg", data: new TextEncoder().encode(img.svg), fallback: { type: "png", data: img.png }, transformation, altText })],
      });
    }
  }

  if (wantToc && bodyRoot) {
    const { TableOfContents } = await import("docx");
    const tocEl = new TableOfContents("Contents", { hyperlink: false, headingStyleRange: "1-3", cachedEntries: toc.entries });
    const idx = bodyRoot.findIndex((n) => paragraphText(n).includes(TOC_TOKEN));
    // Token normally survives as its own paragraph; the splice is a defensive fallback
    // right after the leading placeholder paragraph the writer removes.
    if (idx >= 0) bodyRoot[idx] = tocEl;
    else bodyRoot.splice(1, 0, tocEl);
  }
  return { blob: await Packer.toBlob(file), failedImages, failedMermaid };
}
