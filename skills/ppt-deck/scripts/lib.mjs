/**
 * Shared helpers for the ppt-deck scripts.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { chromium } from "playwright";
import { browserHeadlessFromEnv, ensureBrowserExecutable } from "./browser.mjs";
import { syncDeckElements } from "./ppt-elements.mjs";

/** True when a deck contains ppt-* custom elements or their generated style block. */
export function deckHasElements(html) {
  return /<ppt-(?:background|header|footer|page-number|narration)\b|data-ppt-elements/i.test(String(html || ""));
}

/** Sync deck chrome elements in memory: { html, stale, result }. */
export function syncDeckHtml(raw, filePath) {
  if (!deckHasElements(raw)) return { html: raw, stale: false, result: null };
  const result = syncDeckElements(raw, { filePath });
  return { html: result.html, stale: !!result.changed, result };
}

/**
 * Export/publish/preview guard: when a deck has ppt-* custom elements, sync them on a
 * temp copy next to the original (same dir so relative assets resolve). The source deck
 * is never modified. Returns { path, stale, cleanup }.
 */
export function prepareSyncedDeck(htmlPath) {
  const raw = readFileSync(htmlPath, "utf8");
  const synced = syncDeckHtml(raw, htmlPath);
  if (!synced.stale) return { path: htmlPath, stale: false, cleanup() {} };
  const dir = path.dirname(path.resolve(htmlPath));
  const base = path.basename(htmlPath);
  const tmp = path.join(dir, `.${base}.sync-${process.pid}-${Date.now()}.ppt.html`);
  writeFileSync(tmp, synced.html, "utf8");
  return { path: tmp, stale: true, cleanup() { try { unlinkSync(tmp); } catch { /* ignore */ } } };
}

/**
 * Minimal argv parser.
 *   booleans: flag names that take no value (`--image`)
 *   aliases:  { o: "output", s: "selector" }
 */
export function parseArgs(argv, { booleans = [], aliases = {} } = {}) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (!raw.startsWith("-")) { out._.push(raw); continue; }
    const key = aliases[raw.replace(/^--?/, "")] || raw.replace(/^--?/, "");
    if (booleans.includes(key)) { out[key] = true; continue; }
    const value = argv[++i];
    if (value === undefined) throw new Error(`missing value for ${raw}`);
    out[key] = value;
  }
  return out;
}

export function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Append a file extension when the caller-supplied path does not already have it. */
export function withExt(p, ext) {
  return String(p).toLowerCase().endsWith(ext.toLowerCase()) ? String(p) : String(p) + ext;
}

/** File URL for a local deck; static=1 keeps embedded template players dormant for tooling. */
export function deckFileUrl(htmlPath, { staticMode = true } = {}) {
  const base = pathToFileURL(path.resolve(htmlPath)).href;
  return staticMode ? base + "?static=1" : base;
}

/** Launch a Chromium browser (session/global choice, system Edge/Chrome first, Playwright fallback). */
export async function launchBrowser(options = {}) {
  const { executablePath } = ensureBrowserExecutable({
    chromium,
    log: (m) => { try { process.stderr.write(`[ppt-deck] ${m}\n`); } catch { /* ignore */ } },
  });
  return chromium.launch({ headless: browserHeadlessFromEnv(process.env), ...options, executablePath });
}

/** Launch a browser (headless unless AITI_BROWSER_HEADLESS=0) and open a local HTML deck. */
export async function openDeck(htmlPath, { width = 1920, height = 1080, staticMode = true } = {}) {
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  await page.goto(deckFileUrl(htmlPath, { staticMode }), { waitUntil: "networkidle" });
  await page.evaluate(async () => { if (document.fonts?.ready) await document.fonts.ready; return true; });
  return { browser, page, context };
}

/**
 * Convert a pptxtojson slide `fill` object into inline CSS properties.
 * The renderer (@jvmr/pptx-to-html) only understands `bgPr/solidFill` and
 * `bgRef/schemeClr` direct theme-color lookups, so theme bgFillStyleLst
 * references (bg1/bg2/tx1/tx2 aliases, phClr recoloring, gradients, blipFill)
 * come back without a background. pptxtojson resolves those already.
 */
export function pptxFillToCss(fill) {
  if (!fill || typeof fill !== "object") return null;
  if (fill.type === "color" || fill.type === "solid") {
    const value = fill.value ?? fill.color;
    if (typeof value === "string" && value) return { backgroundColor: value };
    if (value && typeof value === "object" && value.color) return { backgroundColor: value.color };
    return null;
  }
  if (fill.type === "gradient") {
    const v = fill.value || {};
    const colors = Array.isArray(v.colors) ? v.colors.filter((c) => c && c.color) : [];
    if (colors.length < 2) return null;
    const stops = colors.map((c) => `${c.color}${c.pos != null ? " " + c.pos : ""}`).join(", ");
    if ((v.path || "line") === "line") {
      // OOXML ang is clockwise from +x (0 = left-to-right); CSS 0deg points up.
      const cssAngle = ((Number(v.rot) || 0) + 90) % 360;
      return { backgroundImage: `linear-gradient(${cssAngle}deg, ${stops})` };
    }
    // Radial/path gradients are approximated as a centered circle.
    return { backgroundImage: `radial-gradient(circle at center, ${stops})` };
  }
  if (fill.type === "image") {
    const v = fill.value || {};
    const src = typeof v.base64 === "string" && v.base64.startsWith("data:")
      ? v.base64
      : (typeof v.blob === "string" && v.blob ? v.blob : (typeof v.src === "string" ? v.src : ""));
    if (!src) return null;
    return {
      backgroundImage: `url("${src}")`,
      backgroundSize: "100% 100%",
      backgroundPosition: "center",
      backgroundRepeat: "no-repeat",
    };
  }
  return null;
}


/** Find the end index (exclusive) of a JS function body starting at `{` index, skipping strings/comments. */
function findMatchingBrace(src, openIdx) {
  let depth = 0;
  let i = openIdx;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const q = ch;
      i++;
      while (i < n) {
        if (src[i] === "\\") { i += 2; continue; }
        if (src[i] === q) break;
        i++;
      }
      i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") { while (i < n && src[i] !== "\n") i++; continue; }
    if (ch === "/" && src[i + 1] === "*") { i += 2; while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++; i += 2; continue; }
    if (ch === "{") depth++;
    else if (ch === "}") { depth--; if (depth === 0) return i + 1; }
    i++;
  }
  return -1;
}

/**
 * Patch the dom-to-pptx browser bundle source (a copy injected per export; the
 * installed package is never modified):
 *  - reuse the original image data URL when no mask/filter/opacity/crop is needed
 *    (its canvas path always re-encodes at 2x as PNG, turning a 100 KB photo into
 *    a 4 MB raster per slide),
 *  - otherwise rasterize at 1x instead of 2x.
 * Structural (function-body based) so small upstream formatting changes survive.
 * Returns { source, patched, scalePatched, fastPathPatched }.
 */
export function patchDomToPptxBundleSource(src) {
  const result = { source: src, patched: false, scalePatched: false, fastPathPatched: false, iconsPatched: false };
  if (typeof src !== "string" || !src) return result;
  const patchIcons = (input) => {
    if (input.includes("!/^ppt-(background|header|footer|page-number|narration)$/.test(tag)")) return { source: input, patched: true };
    const re = /tag\.includes\('\-'\)(\s*\|\|\s*\r?\n\s*\['material-icon')/;
    const m = re.exec(input);
    if (!m) return { source: input, patched: false };
    const replaced = "(tag.includes('-') && !/^ppt-(background|header|footer|page-number|narration)$/.test(tag))" + m[1];
    return { source: input.slice(0, m.index) + replaced + input.slice(m.index + m[0].length), patched: true };
  };
  if (src.includes("/* ppt-deck: reuse original image")) {
    const ic = patchIcons(src);
    return { ...result, source: ic.source, patched: ic.patched, scalePatched: true, fastPathPatched: true, iconsPatched: ic.patched };
  }
  const m = /(?:async\s+)?function\s+getProcessedImage\s*\([^)]*\)\s*\{/.exec(src);
  if (!m) return result;
  const openIdx = m.index + m[0].length - 1;
  const endIdx = findMatchingBrace(src, openIdx);
  if (endIdx < 0) return result;
  let body = src.slice(openIdx, endIdx);
  let scalePatched = false;
  let fastPathPatched = false;
  if (/const\s+scale\s*=\s*2\s*;/.test(body)) {
    body = body.replace(/const\s+scale\s*=\s*2\s*;(\s*\/\/[^\n]*)?/, "const scale = 1; /* ppt-deck: 1x raster */");
    scalePatched = true;
  } else if (/const\s+scale\s*=\s*1\s*;/.test(body)) {
    scalePatched = true;
  }
  const onload = /img\.onload\s*=\s*\(\)\s*=>\s*\{/.exec(body);
  if (onload) {
    const insertAt = onload.index + onload[0].length;
    const fastPath = `
        /* ppt-deck: reuse original image when no mask/filter/opacity/crop is needed */
        try {
          const __pdZeroRadius = typeof radius === 'number' ? radius <= 0 : (!radius || ((radius.tl || 0) <= 0 && (radius.tr || 0) <= 0 && (radius.br || 0) <= 0 && (radius.bl || 0) <= 0));
          const __pdFillExact = objectFit === '100% 100%';
          const __pdFitOk = objectFit === 'fill' || __pdFillExact;
          const __pdPosOk = __pdFillExact || !objectPosition || objectPosition === '50% 50%' || objectPosition === 'center' || objectPosition === 'center center';
          if (__pdZeroRadius && filter === 'none' && opacity === 1 && __pdFitOk && __pdPosOk && typeof img.src === 'string' && img.src.startsWith('data:')) {
            const __pdSw = img.naturalWidth || img.width, __pdSh = img.naturalHeight || img.height;
            if (__pdSw > 0 && __pdSh > 0 && Math.abs((__pdSw / __pdSh) - (targetW / targetH)) < 0.02) { resolve(img.src); return; }
          }
        } catch (__pdErr) {}`;
    body = body.slice(0, insertAt) + fastPath + body.slice(insertAt);
    fastPathPatched = true;
  }
  let out = src.slice(0, openIdx) + body + src.slice(endIdx);
  const ic = patchIcons(out);
  out = ic.source;
  result.source = out;
  result.scalePatched = scalePatched;
  result.fastPathPatched = fastPathPatched;
  result.iconsPatched = ic.patched;
  result.patched = scalePatched && fastPathPatched && ic.patched;
  return result;
}

export function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}
