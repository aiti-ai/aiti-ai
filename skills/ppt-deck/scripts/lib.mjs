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

export function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}
