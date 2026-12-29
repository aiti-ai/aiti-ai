#!/usr/bin/env node
/**
 * templates.mjs - on-demand access to the public aiti-ppt template catalog.
 *
 * Catalog source:
 *   - AITI_PPT_TEMPLATES_DIR: local directory containing index.json + template folders
 *   - otherwise AITI_PPT_TEMPLATES_BASE / https://aiti.pw/ppt-templates (remote, cached)
 *
 * CLI:
 *   node scripts/templates.mjs list [--lang zh|en] [--json] [--refresh]
 *   node scripts/templates.mjs get <id> [--lang zh|en] [--out deck.ppt.html] [--design-out design.md] [--json] [--refresh]
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withDeckHeader } from "./deck-header.mjs";

const DEFAULT_BASE = "https://aiti.pw/ppt-templates";
const ID_RE = /^[a-z0-9][a-z0-9-]{1,48}$/;
const HTTP_TIMEOUT_MS = 15_000;
const CATALOG_TTL_MS = 60 * 60 * 1000;

export function normalizeLang(lang) {
  return String(lang || "zh").toLowerCase().startsWith("en") ? "en" : "zh";
}

export function templateBase() {
  return String(process.env.AITI_PPT_TEMPLATES_BASE || DEFAULT_BASE).replace(/\/+$/, "");
}

export function templateDir() {
  const raw = String(process.env.AITI_PPT_TEMPLATES_DIR || "").trim();
  return raw ? path.resolve(raw) : null;
}

export function templateCacheDir() {
  const override = String(process.env.AITI_PPT_TEMPLATES_CACHE || "").trim();
  if (override) return path.resolve(override);
  const xdg = String(process.env.XDG_CACHE_HOME || "").trim();
  const base = xdg || path.join(os.homedir(), ".cache");
  return path.join(base, "aiti-ppt", "templates");
}

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

function atomicWrite(file, data) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, file);
}

async function fetchWithTimeout(url, timeoutMs = HTTP_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { "cache-control": "no-cache" } });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return new Uint8Array(await res.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

function validateCatalog(catalog) {
  if (!catalog || typeof catalog !== "object") throw new Error("invalid template catalog");
  if (catalog.schema_version !== 1) throw new Error(`unsupported template catalog schema: ${catalog.schema_version}`);
  if (!Array.isArray(catalog.templates) || !catalog.templates.length) throw new Error("template catalog is empty");
  return catalog;
}

function readLocalCatalog(dir) {
  const file = path.join(dir, "index.json");
  if (!existsSync(file)) throw new Error(`template index not found: ${file}`);
  return validateCatalog(JSON.parse(readFileSync(file, "utf8")));
}

/**
 * Read the catalog. Local dir wins; remote catalog is cached for an hour and
 * falls back to a stale cache when the network is unavailable.
 */
export async function readCatalog({ refresh = false, cacheDir = templateCacheDir() } = {}) {
  const dir = templateDir();
  if (dir) return { catalog: readLocalCatalog(dir), source: "dir", dir };
  const cacheFile = path.join(cacheDir, "index.json");
  if (!refresh && existsSync(cacheFile)) {
    try {
      const age = Date.now() - statSync(cacheFile).mtimeMs;
      if (age < CATALOG_TTL_MS) return { catalog: validateCatalog(JSON.parse(readFileSync(cacheFile, "utf8"))), source: "cache" };
    } catch { /* refetch below */ }
  }
  try {
    const raw = await fetchWithTimeout(`${templateBase()}/index.json`);
    const catalog = validateCatalog(JSON.parse(new TextDecoder().decode(raw)));
    atomicWrite(cacheFile, raw);
    return { catalog, source: "remote" };
  } catch (e) {
    if (existsSync(cacheFile)) {
      try {
        return { catalog: validateCatalog(JSON.parse(readFileSync(cacheFile, "utf8"))), source: "stale-cache", warning: String(e?.message || e) };
      } catch { /* corrupted cache */ }
    }
    throw e;
  }
}

export function findTemplate(catalog, id) {
  if (!ID_RE.test(String(id || ""))) throw new Error(`invalid template id: ${id}`);
  const meta = (catalog.templates || []).find((t) => t && t.id === id);
  if (!meta) throw new Error(`template not found: ${id}`);
  return meta;
}

function safeRelative(rel, id) {
  const s = String(rel || "").replace(/\\/g, "/");
  if (!s || s.startsWith("/") || s.includes("..") || !s.startsWith(id + "/")) {
    throw new Error(`unsafe template path: ${rel}`);
  }
  return s;
}

async function readRemoteFile(rel, expectedSha, { cacheDir, id, refresh } = {}) {
  const relSafe = safeRelative(rel, id);
  const cached = path.join(cacheDir, id, path.basename(relSafe));
  if (!refresh && existsSync(cached)) {
    const buf = readFileSync(cached);
    if (!expectedSha || sha256(buf) === expectedSha) return { bytes: buf, source: "cache", path: cached };
  }
  const raw = Buffer.from(await fetchWithTimeout(`${templateBase()}/${relSafe}`));
  if (expectedSha && sha256(raw) !== expectedSha) {
    throw new Error(`checksum mismatch for ${relSafe}`);
  }
  atomicWrite(cached, raw);
  return { bytes: raw, source: "remote", path: cached };
}

/**
 * Resolve one template: metadata, design.md and the template HTML.
 * Remote files are verified against meta.sha256 and cached by content.
 */
export async function getTemplate(id, { refresh = false, cacheDir = templateCacheDir(), lang = "zh" } = {}) {
  if (!ID_RE.test(String(id || ""))) throw new Error(`invalid template id: ${id}`);
  const l = normalizeLang(lang);
  const pickHtml = (meta) => l === "en" ? (meta.htmlEn || meta.html) : meta.html;
  const pickDesign = (meta) => l === "en" ? (meta.designEn || meta.design) : meta.design;
  const dir = templateDir();
  if (dir) {
    const catalog = readLocalCatalog(dir);
    const meta = findTemplate(catalog, id);
    const htmlPath = path.join(dir, safeRelative(pickHtml(meta), id));
    const designPath = path.join(dir, safeRelative(pickDesign(meta) || `${id}/design.md`, id));
    if (!existsSync(htmlPath)) throw new Error(`template file missing: ${htmlPath}`);
    if (!existsSync(designPath)) throw new Error(`design file missing: ${designPath}`);
    const html = readFileSync(htmlPath, "utf8");
    return { id, lang: l, meta, html, design: readFileSync(designPath, "utf8"), htmlPath, designPath, source: "dir" };
  }
  const { catalog } = await readCatalog({ refresh, cacheDir });
  const meta = findTemplate(catalog, id);
  const expected = meta.sha256 || {};
  const htmlRel = safeRelative(pickHtml(meta) || `${id}/template.ppt.html`, id);
  const designRel = safeRelative(pickDesign(meta) || `${id}/design.md`, id);
  const htmlFile = await readRemoteFile(htmlRel, l === "en" ? (expected.htmlEn || expected.html) : expected.html, { cacheDir, id, refresh });
  const designFile = await readRemoteFile(designRel, l === "en" ? (expected.designEn || expected.design) : expected.design, { cacheDir, id, refresh });
  const htmlPath = htmlFile.path;
  const designPath = designFile.path;
  const html = htmlFile.bytes.toString("utf8");
  const design = designFile.bytes.toString("utf8");
  return {
    id, lang: l, meta, html, design, htmlPath, designPath,
    source: htmlFile.source === "remote" || designFile.source === "remote" ? "remote" : "cache",
  };
}

/** Resolve a template preview image (PNG bytes) with the same local/remote cache rules. */
export async function getPreview(id, { refresh = false, cacheDir = templateCacheDir(), lang = "zh" } = {}) {
  if (!ID_RE.test(String(id || ""))) throw new Error(`invalid template id: ${id}`);
  const l = normalizeLang(lang);
  const pick = (meta) => l === "en" ? (meta.previewEn || meta.preview) : meta.preview;
  const dir = templateDir();
  if (dir) {
    const catalog = readLocalCatalog(dir);
    const meta = findTemplate(catalog, id);
    const rel = safeRelative(pick(meta) || `${id}/preview.png`, id);
    const file = path.join(dir, rel);
    if (!existsSync(file)) throw new Error(`preview file missing: ${file}`);
    return { bytes: readFileSync(file), path: file, source: "dir", lang: l };
  }
  const { catalog } = await readCatalog({ refresh, cacheDir });
  const meta = findTemplate(catalog, id);
  const rel = safeRelative(pick(meta) || `${id}/preview.png`, id);
  const file = await readRemoteFile(rel, l === "en" ? (meta.sha256?.previewEn || meta.sha256?.preview) : meta.sha256?.preview, { cacheDir, id, refresh });
  return { bytes: file.bytes, path: file.path, source: file.source, lang: l };
}

/** Copy a resolved template HTML/design to caller-selected output paths. */
export function writeTemplate(tpl, { out, designOut } = {}) {
  const written = { html: tpl.htmlPath, design: tpl.designPath };
  if (out) {
    const target = path.resolve(out);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, withDeckHeader(readFileSync(tpl.htmlPath, "utf8")));
    written.html = target;
  }
  if (designOut) {
    const target = path.resolve(designOut);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(tpl.designPath, target);
    written.design = target;
  }
  return written;
}

export function formatTemplateList(catalog, lang = "zh") {
  const l = normalizeLang(lang);
  const rows = (catalog.templates || []).map((t) => {
    const name = l === "en" ? (t.nameEn || t.name) : t.name;
    const desc = l === "en" ? (t.descriptionEn || t.description || "") : (t.description || "");
    const tags = Array.isArray(l === "en" ? (t.tagsEn || t.tags) : t.tags) ? (l === "en" ? (t.tagsEn || t.tags) : t.tags).join(",") : "";
    return `${t.id}\t${name}\t${desc}\t${t.scheme || ""}\t${tags}`;
  });
  return ["id\tname\tdescription\tscheme\ttags", ...rows].join("\n");
}

function parseArgs(argv) {
  const out = { _: [], flags: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("-")) { out._.push(a); continue; }
    if (a === "--json" || a === "--refresh" || a === "--help" || a === "-h") { out.flags.add(a); continue; }
    if (a === "--out" || a === "-o") { out.out = argv[++i]; continue; }
    if (a === "--design-out") { out.designOut = argv[++i]; continue; }
    if (a === "--lang") { out.lang = argv[++i]; continue; }
    throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

const USAGE = `Usage:
  node scripts/templates.mjs list [--lang zh|en] [--json] [--refresh]
  node scripts/templates.mjs get <id> [--lang zh|en] [--out deck.ppt.html] [--design-out design.md] [--json] [--refresh]

Env:
  AITI_PPT_TEMPLATES_DIR   local catalog directory (wins over remote)
  AITI_PPT_TEMPLATES_BASE  remote base URL (default ${DEFAULT_BASE})
  AITI_PPT_TEMPLATES_CACHE local cache dir (default XDG_CACHE_HOME/aiti-ppt/templates)
`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.flags.has("--help") || args.flags.has("-h") || !args._.length) {
    process.stdout.write(USAGE);
    return;
  }
  const cmd = args._[0];
  const refresh = args.flags.has("--refresh");
  const lang = normalizeLang(args.lang);
  if (cmd === "list") {
    const { catalog, source } = await readCatalog({ refresh });
    if (args.flags.has("--json")) {
      process.stdout.write(JSON.stringify({ source, lang, ...catalog }, null, 2) + "\n");
    } else {
      process.stderr.write(`[templates] source=${source} count=${catalog.templates.length} lang=${lang}\n`);
      process.stdout.write(formatTemplateList(catalog, lang) + "\n");
    }
    return;
  }
  if (cmd === "get") {
    const id = args._[1];
    if (!id) throw new Error("missing template id");
    const tpl = await getTemplate(id, { refresh, lang });
    const written = writeTemplate(tpl, { out: args.out, designOut: args.designOut });
    if (args.flags.has("--json")) {
      const en = tpl.lang === "en";
      process.stdout.write(JSON.stringify({
        ok: true, id: tpl.id, lang: tpl.lang, source: tpl.source,
        name: en ? tpl.meta.nameEn : tpl.meta.name,
        description: en ? (tpl.meta.descriptionEn || tpl.meta.description) : tpl.meta.description,
        html: written.html, design: written.design,
        htmlPath: tpl.htmlPath, designPath: tpl.designPath,
        preview: `${templateBase()}/${(en ? (tpl.meta.previewEn || tpl.meta.preview) : tpl.meta.preview) || `${id}/preview.png`}`,
        meta: { slideCount: tpl.meta.slideCount, tags: en ? (tpl.meta.tagsEn || tpl.meta.tags) : tpl.meta.tags, palette: tpl.meta.palette, layouts: tpl.meta.layouts },
      }, null, 2) + "\n");
    } else {
      const name = tpl.lang === "en" ? tpl.meta.nameEn : tpl.meta.name;
      process.stdout.write(`template: ${tpl.id} (${name}) [${tpl.lang}]\nhtml:     ${written.html}\ndesign:   ${written.design}\n`);
    }
    return;
  }
  throw new Error(`unknown command: ${cmd}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    process.stderr.write(`[templates] error: ${e?.message || e}\n`);
    process.exit(1);
  });
}
