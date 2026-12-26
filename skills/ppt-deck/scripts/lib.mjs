/**
 * Shared helpers for the ppt-deck scripts.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import puppeteer from "puppeteer";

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

/** Launch a headless browser and open a local HTML deck. */
export async function openDeck(htmlPath, { width = 1920, height = 1080 } = {}) {
  const browser = await puppeteer.launch({ headless: true });
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: 1 });
  await page.goto(pathToFileURL(path.resolve(htmlPath)).href, { waitUntil: "networkidle0" });
  return { browser, page };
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

export function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}
