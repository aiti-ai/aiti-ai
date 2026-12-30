/**
 * aiti-ppt · HTML presentation deck -> PPTX from pi-web.
 *
 * Two export modes (delegated to the canonical toolkit at <repo>/skills/ppt-deck):
 *   - editable (default): dom-to-pptx -> native text boxes, shapes, tables
 *   - image: Playwright Chromium screenshots -> one full-slide picture per slide (PptxGenJS)
 *
 * The extension is only a UI + process boundary: it writes the uploaded HTML to a
 * temp dir, spawns `scripts/export.mjs` as a child process (never blocks the host
 * event loop), and serves the resulting file back for download.
 *
 * Toolkit lookup order: AITI_PPT_SKILL_DIR -> <cwd>/skills/ppt-deck ->
 * ~/.pi/agent/skills/ppt-deck.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, watch, writeFileSync, copyFileSync } from "node:fs";
import { readFile as readFileAsync } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import trash from "trash";
import { agentDir } from "@aiti-ai/ext-shared/paths";
import { browserEnvForChoice, detectSystemBrowsers, effectiveBrowserChoiceForSessionId, readBrowserSettings } from "@aiti-ai/ext-shared/browser-env";
import { indexDeckFile, readDeckRange, readDeckRegion, resolveSlideVars, patchDeckSlide, withDeckMarker, withDeckHeader, hasDeckMarker, slideHtmlHash, collectSlideVarsCss } from "./deck-index.ts";
import { BLANK_SLIDE_HTML, insertDeckSlide, deleteDeckSlide, setDeckSlideHidden, readSlideRaw } from "./deck-pages.ts";
import { recordRevision, findBaseHtml, hasRevisionWithHash, listHistory, getRevision, shiftHistoryForPageOp } from "./edit-history.ts";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
});

type SkillLocation = { dir: string; source: string };

/** The published toolkit installed as a dependency (walks up to the shared node_modules). */
function nodeModuleSkillDir(): string | undefined {
  try {
    const req = createRequire(path.join(path.dirname(fileURLToPath(import.meta.url)), "noop.js"));
    return path.dirname(req.resolve("@aiti-ai/ppt-deck/package.json"));
  } catch {
    return undefined;
  }
}

function resolveSkillDir(): SkillLocation | null {
  const candidates: Array<[string | undefined, string]> = [
    [process.env.AITI_PPT_SKILL_DIR, "env AITI_PPT_SKILL_DIR"],
    [path.join(process.cwd(), "skills", "ppt-deck"), "cwd/skills/ppt-deck"],
    [nodeModuleSkillDir(), "node_modules/@aiti-ai/ppt-deck"],
    [path.join(agentDir(), "skills", "ppt-deck"), "agent skills/ppt-deck"],
  ];
  for (const [dir, source] of candidates) {
    if (dir && existsSync(path.join(dir, "scripts", "export.mjs"))) return { dir, source };
  }
  return null;
}

function vendoredDomToPptxVersion(skillDir: string): string | null {
  try {
    const meta = JSON.parse(readFileSync(path.join(skillDir, "vendor", "dom-to-pptx.json"), "utf8")) as { version?: string };
    return meta.version || null;
  } catch { return null; }
}

function playwrightCacheDir(): string {
  const override = String(process.env.PLAYWRIGHT_BROWSERS_PATH || "").trim();
  if (override) return override;
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Caches", "ms-playwright");
  if (process.platform === "win32") return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "ms-playwright");
  return path.join(os.homedir(), ".cache", "ms-playwright");
}

/** True when a Chromium can be driven right now: system Edge/Chrome/Chromium, a custom
 *  chromium-family entry, or an installed Playwright cache. */
async function chromiumReady(skill: SkillLocation | null): Promise<boolean> {
  try {
    if (detectSystemBrowsers().length > 0) return true;
    const settings = readBrowserSettings(agentDir());
    if (settings.custom.some((c) => c.family === "chromium" && existsSync(c.path))) return true;
  } catch { /* fall through to cache check */ }
  if (existsSync(playwrightCacheDir())) return true;
  try {
    if (skill) {
      const mod = await import(pathToFileURL(path.join(skill.dir, "scripts", "browser.mjs")).href) as { resolveSystemBrowser?: () => { path?: string } | null };
      const sys = typeof mod.resolveSystemBrowser === "function" ? mod.resolveSystemBrowser() : null;
      if (sys?.path && existsSync(sys.path)) return true;
    }
  } catch { /* older ppt-deck without browser.mjs */ }
  return false;
}

function depVersion(dir: string, name: string): string | null {
  try {
    const pkg = JSON.parse(readFileSync(path.join(dir, "node_modules", name, "package.json"), "utf8")) as { version?: string };
    return pkg.version ?? "unknown";
  } catch { /* fall through to node resolution (hoisted deps) */ }
  try {
    const req = createRequire(path.join(dir, "noop.js"));
    const pkgPath = req.resolve(name + "/package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    return pkg.version ?? "unknown";
  } catch {
    return null;
  }
}

type ExportRun = { code: number | null; stdout: string; stderr: string };

/** Environment for ppt-deck child scripts: the session/global browser choice mapped to env
 *  tokens (keys with "" delete inherited values). */
function pptBrowserProcessEnv(sessionId?: string | null): NodeJS.ProcessEnv {
  try {
    const settings = readBrowserSettings(agentDir());
    const effective = effectiveBrowserChoiceForSessionId(settings, sessionId ?? null);
    const record = browserEnvForChoice(effective.choice, settings, { env: process.env, sessionId: sessionId ?? undefined }).env;
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const [key, value] of Object.entries(record)) {
      if (value === "") delete env[key];
      else env[key] = value;
    }
    return env;
  } catch {
    return process.env;
  }
}

function bodySessionId(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const raw = (body as { sessionId?: unknown }).sessionId;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function runScript(skillDir: string, script: string, args: string[], timeoutMs = 900_000, sessionId?: string | null): Promise<ExportRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(skillDir, "scripts", script), ...args], {
      cwd: skillDir,
      env: pptBrowserProcessEnv(sessionId),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* already gone */ } }, timeoutMs);
    child.stdout.on("data", (d) => { stdout += String(d); });
    child.stderr.on("data", (d) => { stderr += String(d); });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

/** Loaded ppt-deck template module per skill directory (cached in-process). */
const templateModules = new Map<string, Promise<any>>();

function templateCacheRoot(ctx: any): string {
  const base = String(ctx?.cacheDir || ctx?.stateDir || ctx?.configDir || os.tmpdir());
  return path.join(base, "ppt-templates");
}

function loadTemplateModule(skillDir: string): Promise<any> {
  const file = path.join(skillDir, "scripts", "templates.mjs");
  if (!existsSync(file)) return Promise.reject(new Error("ppt-deck templates.mjs not found (need @aiti-ai/ppt-deck >= 0.1.5)"));
  const mtime = Math.round(statSync(file).mtimeMs);
  const key = skillDir + ":" + mtime;
  let mod = templateModules.get(key);
  if (!mod) {
    for (const k of templateModules.keys()) {
      if (k.startsWith(skillDir + ":") && k !== key) templateModules.delete(k);
    }
    // The mtime query busts Node's ESM cache so a toolkit update takes effect after extension reload.
    mod = import(pathToFileURL(file).href + "?mtime=" + mtime);
    templateModules.set(key, mod);
  }
  return mod;
}

/** Loaded ppt-deck player library module per skill directory. */
const playerModules = new Map<string, Promise<any>>();

function loadPlayerModule(skillDir: string): Promise<any> {
  const file = path.join(skillDir, "scripts", "players", "index.mjs");
  if (!existsSync(file)) return Promise.reject(new Error("ppt-deck player library not found (need scripts/players/index.mjs)"));
  const mtime = Math.round(statSync(file).mtimeMs);
  const key = "players:" + skillDir + ":" + mtime;
  let mod = playerModules.get(key);
  if (!mod) {
    for (const k of playerModules.keys()) {
      if (k.startsWith("players:" + skillDir + ":") && k !== key) playerModules.delete(k);
    }
    mod = import(pathToFileURL(file).href + "?mtime=" + mtime);
    playerModules.set(key, mod);
  }
  return mod;
}

const CUSTOM_PLAYER_ID_RE = /^[a-z0-9][a-z0-9-]{1,48}$/;

function playerLibraryFile(ctx: any): string {
  const base = String(ctx?.stateDir || ctx?.configDir || os.tmpdir());
  return path.join(base, "players.json");
}

function readCustomPlayers(ctx: any): any[] {
  try {
    const raw = JSON.parse(readFileSync(playerLibraryFile(ctx), "utf8"));
    if (!Array.isArray(raw)) return [];
    return raw.filter((p) => p && typeof p === "object" && typeof p.id === "string" && CUSTOM_PLAYER_ID_RE.test(p.id));
  } catch { return []; }
}

function writeCustomPlayers(ctx: any, list: any[]): void {
  const file = playerLibraryFile(ctx);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(list.slice(0, 100), null, 2));
}

function pickPlayerFields(body: any, base: any = {}) {
  const out: any = { ...base };
  if (body && typeof body === "object") {
    for (const key of ["name", "description", "engine", "theme", "accent", "config", "css", "js"]) {
      if (key in body) out[key] = body[key];
    }
  }
  return out;
}

async function normalizeCustomPlayer(skillDir: string, candidate: any, existing: any = null) {
  const mod = await loadPlayerModule(skillDir);
  const spec = mod.normalizePlayerSpec({
    id: (existing && existing.id) || candidate.id,
    name: candidate.name ?? (existing && existing.name) ?? "我的播放器",
    description: candidate.description ?? (existing && existing.description) ?? "",
    engine: candidate.engine ?? (existing && existing.engine) ?? "classic",
    theme: candidate.theme ?? (existing && existing.theme) ?? "default",
    accent: candidate.accent ?? (existing && existing.accent) ?? "",
    config: candidate.config ?? (existing && existing.config) ?? {},
    css: candidate.css ?? (existing && existing.css) ?? "",
    js: candidate.js ?? (existing && existing.js) ?? "",
  });
  return {
    id: spec.id,
    name: spec.name,
    description: spec.description,
    engine: spec.engine,
    theme: spec.theme,
    accent: spec.accent || "",
    config: spec.config || {},
    css: spec.css || "",
    js: spec.js || "",
    createdAt: existing?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

/** id -> exported artifact (kept for the current process; pruned after an hour). */
type ArtifactMeta = { file: string; name: string; createdAt: number; contentType?: string };
const artifacts = new Map<string, ArtifactMeta>();
const ARTIFACT_TTL_MS = 60 * 60 * 1000;
const ARTIFACT_MIME: Record<string, string> = {
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".zip": "application/zip",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".webm": "audio/webm",
};
function artifactContentType(file: string, name?: string): string {
  const ext = path.extname(String(name || file || "")).toLowerCase();
  return ARTIFACT_MIME[ext] || "application/octet-stream";
}

/** Published static sites for the in-app "open site" action (random token -> directory). */
const publishedSites = new Map<string, { dir: string; createdAt: number }>();
const PUBLISHED_SITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SITE_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".svg": "image/svg+xml", ".webp": "image/webp", ".ico": "image/x-icon",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".webm": "audio/webm", ".mp4": "video/mp4",
};
function prunePublishedSites(): void {
  const now = Date.now();
  for (const [k, v] of publishedSites) if (now - v.createdAt > PUBLISHED_SITE_TTL_MS) publishedSites.delete(k);
}

/** A PPT project is one visible `*.ppt.html` file in the workspace (Video Studio: marker-file project). */
function isPptHtml(file: string): boolean {
  return !!file && path.isAbsolute(file) && /\.ppt\.html$/i.test(file);
}

/** Ensure an imported/legacy file on disk starts with the deck marker (reads only the head when already marked). */
function ensureDeckMarkerOnDisk(file: string): void {
  let head = "";
  try { head = readFileSync(file, "utf8").slice(0, 64); } catch { return; }
  if (hasDeckMarker(head)) return;
  try {
    const full = readFileSync(file, "utf8");
    writeFileSync(file, withDeckMarker(full));
  } catch { /* leave legacy content untouched if it cannot be rewritten */ }
}

/** Short-lived opaque tokens for SSE URLs (a real filesystem path must never enter a URL). */
const watchTokens = new Map<string, { path: string; createdAt: number }>();
const WATCH_TOKEN_TTL_MS = 60 * 60 * 1000;

/** Directories skipped while walking a workspace for decks (build/vendor noise). */
const DECK_SCAN_SKIP_DIRS = new Set(["node_modules", "__pycache__", "target", "vendor", "coverage", "dist", "build", "out"]);
const DECK_SCAN_MAX_DEPTH = 5; // subdirectory levels below the workspace root
const DECK_SCAN_MAX_DIRS = 4000; // hard budget so a deep tree cannot stall the API

/** Cache dir for deck indexes (regenerable; lives under the extension's own cache/state dir). */
function deckIndexDir(ctx: any): string {
  const base = String(ctx?.cacheDir || ctx?.stateDir || ctx?.configDir || os.tmpdir());
  return path.join(base, "deck-index");
}

/** Extract the text content of all <style> blocks in a deck prefix fragment. */
function extractDeckCss(prefixHtml: string): string {
  const out: string[] = [];
  const re = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(prefixHtml))) {
    if (m[1] && m[1].trim()) out.push(m[1]);
  }
  return out.join("\n");
}

function slideHiddenFlags(manifest: { slides?: Array<{ hidden?: boolean }> }): boolean[] {
  return (manifest.slides || []).map((s) => !!s.hidden);
}

// ---- deck element sync (toolkit scripts/ppt-elements.mjs) ----

const elementsModules = new Map<string, Promise<any>>();

/** Load the toolkit chrome-elements module (rmtime aware cache). */
function loadElementsModule(skillDir: string): Promise<any> {
  const file = path.join(skillDir, "scripts", "ppt-elements.mjs");
  if (!existsSync(file)) return Promise.reject(new Error("ppt-elements.mjs not found (need a newer @aiti-ai/ppt-deck)"));
  const key = skillDir + ":" + Math.round(statSync(file).mtimeMs);
  let mod = elementsModules.get(key);
  if (!mod) {
    for (const k of elementsModules.keys()) if (k.startsWith(skillDir + ":") && k !== key) elementsModules.delete(k);
    mod = import(pathToFileURL(file).href);
    elementsModules.set(key, mod);
  }
  return mod;
}

function atomicWriteText(file: string, text: string): void {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmp, text, "utf8");
  renameSync(tmp, file);
}

/** Sync ppt-* custom elements in a deck file (no-op when the deck has none). */
async function syncDeckFileElements(file: string, ctx: any): Promise<boolean> {
  const skill = resolveSkillDir();
  if (!skill) return false;
  let mod: any;
  try { mod = await loadElementsModule(skill.dir); } catch { return false; }
  const raw = readFileSync(file, "utf8");
  if (!/<ppt-(?:background|header|footer|page-number|narration)\b|data-ppt-elements/i.test(raw)) return false;
  try {
    const res = mod.syncDeckElements(raw, { filePath: file });
    if (!res?.changed) return false;
    atomicWriteText(file, String(res.html));
    return true;
  } catch {
    return false;
  }
}

/** Sync ppt-* elements in an in-memory deck HTML string (used by PUT /deck). */
async function syncDeckHtmlElements(html: string, filePath: string): Promise<string> {
  if (!/<ppt-(?:background|header|footer|page-number|narration)\b|data-ppt-elements/i.test(html)) return html;
  const skill = resolveSkillDir();
  if (!skill) return html;
  try {
    const mod = await loadElementsModule(skill.dir);
    const res = mod.syncDeckElements(html, { filePath });
    return res?.changed ? String(res.html) : html;
  } catch { return html; }
}

// ---- deck asset directory: <stem>-<sha1(stem)[0..8]>.ppt.assets with meta.json ----

function deckStemOf(file: string): string {
  return path.basename(file).replace(/\.ppt\.html$/i, "").replace(/\.[^.]+$/, "");
}

export function deckAssetsDirname(file: string): string {
  const stem = deckStemOf(file);
  const hash = createHash("sha1").update(stem, "utf8").digest("hex").slice(0, 8);
  return `${stem}-${hash}.ppt.assets`;
}

function readAssetsMeta(dir: string): { source?: string } | null {
  try { return JSON.parse(readFileSync(path.join(dir, "meta.json"), "utf8")); } catch { return null; }
}

function writeAssetsMeta(dir: string, sourceBasename: string): void {
  mkdirSync(dir, { recursive: true });
  const cur = readAssetsMeta(dir);
  if (cur && cur.source === sourceBasename) return;
  writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ version: 1, source: sourceBasename }, null, 2) + "\n", "utf8");
}

/** Asset directories referenced from deck HTML (e.g. demo-9f2c1a3b.ppt.assets/...). */
function referencedAssetDirs(html: string): string[] {
  const out = new Set<string>();
  const re = /([A-Za-z0-9._-]+)\.ppt\.assets(?=\/)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const name = String(m[0] || "");
    if (!name.includes("..")) out.add(name);
  }
  return [...out];
}

function rewriteAssetDirRefs(html: string, fromDir: string, toDir: string): string {
  return html.split(`${fromDir}/`).join(`${toDir}/`);
}

function copyFileInto(src: string, dst: string): void {
  mkdirSync(path.dirname(dst), { recursive: true });
  copyFileSync(src, dst);
}

/** Copy only files this deck actually references from oldDir into newDir. */
function copyReferencedAssets(html: string, oldName: string, oldDir: string, newDir: string): void {
  mkdirSync(newDir, { recursive: true });
  const re = new RegExp(`${oldName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/([^"'\\)\\s<>?#]+)`, "g");
  const done = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const rel = String(m[1] || "").replace(/&amp;/g, "&");
    if (!rel || rel.includes("..") || done.has(rel)) continue;
    done.add(rel);
    const src = path.resolve(oldDir, rel);
    if (!src.startsWith(oldDir + path.sep)) continue;
    if (!existsSync(src) || !statSync(src).isFile()) continue;
    copyFileInto(src, path.resolve(newDir, rel));
  }
}

function mergeMoveDir(oldDir: string, newDir: string): void {
  mkdirSync(newDir, { recursive: true });
  const walk = (relBase: string) => {
    for (const e of readdirSync(path.join(oldDir, relBase), { withFileTypes: true })) {
      const rel = path.join(relBase, e.name);
      const src = path.join(oldDir, rel);
      const dst = path.join(newDir, rel);
      if (e.isDirectory()) { mkdirSync(dst, { recursive: true }); walk(rel); }
      else if (e.isFile() && !existsSync(dst)) copyFileInto(src, dst);
    }
  };
  walk("");
}

/**
 * Reconcile the deck's asset directory with the deck filename:
 *  - own old dir (renamed deck / legacy <stem>.ppt.assets) -> move to the new hash dir;
 *  - another live deck's dir (copy) -> copy only referenced files into our own dir;
 *  - rewrite internal relative references + keep meta.json source in sync.
 */
function ensureDeckAssets(file: string, ctx: any): { changed: boolean; dir: string; action?: string } {
  void ctx;
  const deckDir = path.dirname(file);
  const base = path.basename(file);
  const desiredName = deckAssetsDirname(file);
  const desiredDir = path.join(deckDir, desiredName);
  let html = readFileSync(file, "utf8");
  let changed = false;
  let action: string | undefined;
  const refs = referencedAssetDirs(html).filter((n) => n !== desiredName);
  for (const name of refs) {
    const oldDir = path.join(deckDir, name);
    let oldIsDir = false;
    try { oldIsDir = existsSync(oldDir) && statSync(oldDir).isDirectory(); } catch { oldIsDir = false; }
    if (!oldIsDir) continue;
    const meta = readAssetsMeta(oldDir);
    let sourceBase = meta?.source ? path.basename(String(meta.source)) : "";
    if (!sourceBase) {
      // No meta.json (legacy <stem>.ppt.assets or pre-meta hash dir): infer the source deck name
      // from the directory name so a copied deck does not steal the original deck's assets.
      const m = /^(.+?)(?:-[0-9a-f]{8})?\.ppt\.assets$/i.exec(name);
      if (m) {
        const cand = `${m[1]}.ppt.html`;
        if (existsSync(path.join(deckDir, cand))) sourceBase = cand;
      }
    }
    const sourceFile = sourceBase ? path.join(deckDir, sourceBase) : "";
    const liveOther = !!(sourceFile && path.resolve(sourceFile) !== path.resolve(file) && existsSync(sourceFile));
    if (liveOther) {
      // Copy: source deck still exists and is a different file -> copy referenced files into our own dir.
      copyReferencedAssets(html, name, oldDir, desiredDir);
      writeAssetsMeta(desiredDir, base);
      html = rewriteAssetDirRefs(html, name, desiredName);
      changed = true; action = "copied";
    } else {
      // Own legacy/renamed dir: move into the new hash dir (merge if destination exists).
      if (!existsSync(desiredDir)) {
        renameSync(oldDir, desiredDir);
      } else {
        mergeMoveDir(oldDir, desiredDir);
        rmSync(oldDir, { recursive: true, force: true });
      }
      writeAssetsMeta(desiredDir, base);
      html = rewriteAssetDirRefs(html, name, desiredName);
      changed = true; action = "moved";
    }
  }
  if (existsSync(desiredDir)) writeAssetsMeta(desiredDir, base);
  if (changed) atomicWriteText(file, html);
  return { changed, dir: desiredDir, action };
}

/** Background uploads up to this size are inlined as data URLs instead of storing a file. */
const BACKGROUND_INLINE_MAX_BYTES = 64 * 1024;

/** Ensure the deck's own asset dir exists (with meta.json) and return its absolute path. */
function ensureDeckAssetsDir(deckPath: string): string {
  ensureDeckAssets(deckPath, null);
  const dir = path.join(path.dirname(deckPath), deckAssetsDirname(deckPath));
  mkdirSync(dir, { recursive: true });
  writeAssetsMeta(dir, path.basename(deckPath));
  return dir;
}

/** Path to the deployed patch-slide CLI (handed to the AI conflict-resolution prompt). */
function patchToolPath(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "tools", "patch-slide.mjs");
}

/** Every *.ppt.html under a workspace (depth-limited), newest first; slide counts come from the streaming index. */
async function listDecks(dir: string, cacheDir: string): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  let visitedDirs = 0;
  const walk = async (d: string, depth: number): Promise<void> => {
    if (depth > DECK_SCAN_MAX_DEPTH || out.length >= 500) return;
    if (visitedDirs >= DECK_SCAN_MAX_DIRS) return;
    visitedDirs++;
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= 500) return;
      if (e.name.startsWith(".") || DECK_SCAN_SKIP_DIRS.has(e.name)) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) { await walk(full, depth + 1); continue; }
      if (!/\.ppt\.html$/i.test(e.name)) continue;
      try {
        const st = statSync(full);
        const manifest = await indexDeckFile(full, cacheDir);
        out.push({
          path: full,
          name: e.name,
          dir: d,
          size: st.size,
          mtime: st.mtimeMs,
          slides: manifest.slideCount,
          narration: (manifest.narrations || []).some((n) => !!n && (!!String(n.text || "").trim() || !!n.src || !!n.subtitle)),
          audio: manifest.hasAudio,
        });
      } catch { /* unreadable file: skip */ }
    }
  };
  await walk(dir, 0);
  return out.sort((a, b) => Number(b.mtime) - Number(a.mtime));
}

/** SSE stream that pushes small deck metadata whenever the file changes (fs.watch; no polling). */
function fileWatchResponse(file: string, cacheDir: string): Response {
  const encoder = new TextEncoder();
  let watcher: ReturnType<typeof watch> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const stream = new ReadableStream({
    start(controller) {
      const push = async () => {
        try {
          const st = statSync(file);
          let slideCount = 0;
          try { slideCount = (await indexDeckFile(file, cacheDir)).slideCount; } catch { /* index best-effort */ }
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ ok: true, mtimeMs: st.mtimeMs, bytes: st.size, slideCount })}\n\n`));
        } catch { /* file temporarily absent during an atomic write */ }
      };
      void push();
      try {
        // Watch the directory: editors often write a temp file and rename it over the target.
        watcher = watch(path.dirname(file), (_event, name) => {
          if (name && name !== path.basename(file)) return;
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => { timer = null; void push(); }, 120);
        });
      } catch { /* watch unsupported: the client keeps the manual reload button */ }
    },
    cancel() {
      watcher?.close();
      if (timer) clearTimeout(timer);
    },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive" },
  });
}
const ID_RE = /^aiti-ppt-[A-Za-z0-9]{6,24}$/;

function pruneArtifacts() {
  const now = Date.now();
  for (const [id, a] of artifacts) if (now - a.createdAt > ARTIFACT_TTL_MS) artifacts.delete(id);
}

/** Register a generated file for GET /download/<id> (any export type; browser download channel). */
function registerArtifact(file: string, name: string, contentType?: string) {
  pruneArtifacts();
  let id = "";
  for (let i = 0; i < 5; i++) {
    const cand = "aiti-ppt-" + randomUUID().replace(/-/g, "").slice(0, 12);
    if (!artifacts.has(cand)) { id = cand; break; }
  }
  if (!id) id = "aiti-ppt-" + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);
  const type = contentType || artifactContentType(file, name);
  artifacts.set(id, { file, name, createdAt: Date.now(), contentType: type });
  let size = 0;
  try { size = statSync(file).size; } catch { /* ignore */ }
  return { id, name, size, contentType: type, downloadUrl: `/download/${id}` };
}

/** Resolve a file source supplied by the client: base64 upload, server path, or http(s) URL. */
type FileSourceValue = { buf: Buffer; text: string; name: string; from: "base64" | "path" | "url" };
type FileSourceResult = { ok: true; value: FileSourceValue } | { ok: false; status: number; error: string };
const SOURCE_URL_TIMEOUT_MS = 60_000;
const SOURCE_MAX_REDIRECTS = 3;
const SOURCE_EXT_BY_MIME: Record<string, string> = {
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "application/pdf": ".pdf",
  "text/html": ".html",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/mp4": ".m4a",
  "audio/aac": ".aac",
  "audio/webm": ".webm",
};

function sourceSafeBase(raw: string, fallback: string): string {
  const s = String(raw || "").split(/[?#]/)[0];
  const base = s.split(/[\\/]/).filter(Boolean).pop() || "";
  try { return decodeURIComponent(base) || fallback; } catch { return base || fallback; }
}

async function readCappedResponse(res: Response, maxBytes: number): Promise<Buffer | null> {
  if (!res.body) {
    const ab = Buffer.from(await res.arrayBuffer());
    return ab.length > maxBytes ? null : ab;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) { try { await reader.cancel(); } catch { /* ignore */ } return null; }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

async function resolveFileSource(
  input: { base64?: unknown; path?: unknown; url?: unknown; name?: unknown },
  opts: { maxBytes: number; allowExt?: string[]; kind?: "binary" | "text"; label?: string },
): Promise<FileSourceResult> {
  const label = opts.label || "文件";
  const allow = (opts.allowExt || []).map((x) => x.toLowerCase());
  const extOk = (ext: string) => !allow.length || allow.includes(ext.toLowerCase());
  const rawPath = typeof input.path === "string" ? input.path.trim() : "";
  const rawUrl = typeof input.url === "string" ? input.url.trim() : "";
  const rawBase64 = typeof input.base64 === "string" ? input.base64 : "";
  if (rawPath) {
    if (!path.isAbsolute(rawPath)) return { ok: false, status: 400, error: `服务端路径必须是绝对路径：${rawPath}` };
    let st: ReturnType<typeof statSync>;
    try { st = statSync(rawPath); } catch { return { ok: false, status: 400, error: `服务端路径不存在：${rawPath}` }; }
    if (!st.isFile()) return { ok: false, status: 400, error: `服务端路径不是文件：${rawPath}` };
    if (st.size > opts.maxBytes) return { ok: false, status: 413, error: `${label}过大（上限 ${Math.round(opts.maxBytes / 1024 / 1024)}MB）` };
    const ext = path.extname(rawPath);
    if (!extOk(ext)) return { ok: false, status: 415, error: `不支持的文件类型 ${ext || "(无扩展名)"}，需要 ${allow.join(" / ")}` };
    let buf: Buffer;
    try { buf = await readFileAsync(rawPath); } catch (e) { return { ok: false, status: 400, error: `读取服务端文件失败：${(e as Error)?.message || e}` }; }
    if (buf.length > opts.maxBytes) return { ok: false, status: 413, error: `${label}过大（上限 ${Math.round(opts.maxBytes / 1024 / 1024)}MB）` };
    const name = typeof input.name === "string" && input.name.trim() ? input.name.trim() : path.basename(rawPath);
    return { ok: true, value: { buf, text: buf.toString("utf8"), name, from: "path" } };
  }
  if (rawUrl) {
    let current = rawUrl;
    let res: Response | null = null;
    let finalUrl = rawUrl;
    for (let hop = 0; hop <= SOURCE_MAX_REDIRECTS; hop++) {
      let u: URL;
      try { u = new URL(current); } catch { return { ok: false, status: 400, error: `无效的服务端 URL：${current}` }; }
      if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, status: 400, error: "服务端 URL 只支持 http(s) 协议" };
      let r: Response;
      try {
        r = await fetch(u, { method: "GET", redirect: "manual", headers: { "user-agent": "aiti-ppt" }, signal: AbortSignal.timeout(SOURCE_URL_TIMEOUT_MS) });
      } catch (e) {
        const msg = (e as Error)?.name === "TimeoutError" ? "请求超时" : ((e as Error)?.message || String(e));
        return { ok: false, status: 502, error: `拉取 URL 失败：${msg}` };
      }
      if ([301, 302, 303, 307, 308].includes(r.status)) {
        const loc = r.headers.get("location") || "";
        try { await r.body?.cancel(); } catch { /* ignore */ }
        if (!loc) return { ok: false, status: 502, error: `URL 重定向缺少 Location（HTTP ${r.status}）` };
        if (hop === SOURCE_MAX_REDIRECTS) return { ok: false, status: 502, error: "URL 重定向次数过多" };
        try { current = new URL(loc, u).toString(); } catch { return { ok: false, status: 502, error: "URL 重定向地址无效" }; }
        continue;
      }
      if (!r.ok) { try { await r.body?.cancel(); } catch { /* ignore */ } return { ok: false, status: 502, error: `拉取 URL 失败（HTTP ${r.status}）` }; }
      res = r;
      finalUrl = u.toString();
      break;
    }
    if (!res) return { ok: false, status: 502, error: "拉取 URL 失败" };
    const ctype = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    const lenHeader = Number(res.headers.get("content-length") || 0);
    if (lenHeader && lenHeader > opts.maxBytes) { try { await res.body?.cancel(); } catch { /* ignore */ } return { ok: false, status: 413, error: `${label}过大（上限 ${Math.round(opts.maxBytes / 1024 / 1024)}MB）` }; }
    let buf: Buffer | null;
    try { buf = await readCappedResponse(res, opts.maxBytes); } catch { buf = null; }
    if (!buf) return { ok: false, status: 413, error: `${label}过大（上限 ${Math.round(opts.maxBytes / 1024 / 1024)}MB）` };
    const urlPath = (() => { try { return new URL(finalUrl).pathname; } catch { return ""; } })();
    let ext = path.extname(urlPath).toLowerCase();
    const mapped = SOURCE_EXT_BY_MIME[ctype] || "";
    if (!ext && mapped) ext = mapped;
    if (!extOk(ext)) {
      if (mapped && extOk(mapped)) ext = mapped;
      else return { ok: false, status: 415, error: `不支持的文件类型 ${ext || ctype || "(未知)"}，需要 ${allow.join(" / ")}` };
    }
    const base = sourceSafeBase(urlPath, "url-source");
    const fname = path.extname(base) ? base : base + (ext || "");
    const name = typeof input.name === "string" && input.name.trim() ? input.name.trim() : fname;
    return { ok: true, value: { buf, text: buf.toString("utf8"), name, from: "url" } };
  }
  if (rawBase64) {
    const buf = Buffer.from(rawBase64, "base64");
    if (!buf.length) return { ok: false, status: 400, error: `缺少${label}内容` };
    if (buf.length > opts.maxBytes) return { ok: false, status: 413, error: `${label}过大（上限 ${Math.round(opts.maxBytes / 1024 / 1024)}MB）` };
    const name = typeof input.name === "string" && input.name.trim() ? input.name.trim() : "file";
    return { ok: true, value: { buf, text: buf.toString("utf8"), name, from: "base64" } };
  }
  return { ok: false, status: 400, error: `缺少${label}内容（上传、服务端路径或 URL 至少提供一种）` };
}

async function addZipDir(zip: any, dir: string, rel = ""): Promise<void> {
  for (const name of readdirSync(dir)) {
    const abs = path.join(dir, name);
    const r = rel ? `${rel}/${name}` : name;
    const st = statSync(abs);
    if (st.isDirectory()) await addZipDir(zip, abs, r);
    else if (st.isFile()) zip.file(r, await readFileAsync(abs));
  }
}

async function writeZipFromDir(dir: string, zipPath: string): Promise<void> {
  const JSZip = (await import("jszip")).default as any;
  const zip = new JSZip();
  await addZipDir(zip, dir);
  const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 6 } });
  writeFileSync(zipPath, buf);
}

async function writeZipFromFiles(files: Array<{ file: string; name: string }>, zipPath: string): Promise<void> {
  const JSZip = (await import("jszip")).default as any;
  const zip = new JSZip();
  for (const f of files) {
    if (!existsSync(f.file)) continue;
    try { if (statSync(f.file).isFile()) zip.file(f.name, await readFileAsync(f.file)); } catch { /* skip */ }
  }
  const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 6 } });
  writeFileSync(zipPath, buf);
}

/** Parse the JSON summary printed by the toolkit scripts (compact or pretty). */
function parseSummary(stdout: string): unknown {
  const raw = stdout.trim();
  const start = raw.indexOf("{");
  try { return JSON.parse(raw); } catch {
    try { return start >= 0 ? JSON.parse(raw.slice(start)) : null; } catch { return null; }
  }
}

/** Local origin + basePath of this pi-web instance (for self-requests to other extensions). */
function apiBase(req: Request): string {
  const u = new URL(req.url, "http://127.0.0.1:3001");
  const origin = "http://127.0.0.1:" + u.port;
  // Next strips basePath from req.url inside route handlers, so prefer the env value.
  const fromPath = u.pathname.match(/^(\/[^/]+)?\/api\/extensions\//)?.[1] || "";
  const envBase = (process.env.PI_WEB_BASE_PATH || "").replace(/\/$/, "");
  return origin + (envBase || fromPath);
}

const DECK_DATA_URL_RE = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g;
const DECK_ASSET_SPLIT_MIN = 250_000;
interface DeckAsset { id: string; hash: string; bytes: number; slide: number }
/** Replace large inline data URLs with `__PPT_ASSET_<hash>__` tokens (fetched on demand). */
function splitLargeAssets(html: string, slideIndex: number, assets: DeckAsset[]): string {
  return html.replace(DECK_DATA_URL_RE, (url) => {
    if (url.length < DECK_ASSET_SPLIT_MIN) return url;
    const hash = createHash("sha1").update(url).digest("hex").slice(0, 16);
    if (!assets.some((a) => a.hash === hash)) {
      assets.push({ id: `a${assets.length}`, hash, bytes: url.length, slide: slideIndex });
    }
    return `__PPT_ASSET_${hash}__`;
  });
}

const AUDIO_MIME: Record<string, string> = {
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".webm": "audio/webm",
};
const MAX_RECORDING_BYTES = 50 * 1024 * 1024;

/** Absolute audio file referenced by a deck (confined to the deck dir, audio extension only). */
function audioFileOf(deckPath: string, rel: string): string | null {
  if (!isPptHtml(deckPath) || !rel) return null;
  const dir = path.dirname(deckPath);
  const abs = path.resolve(dir, rel);
  if (!abs.startsWith(dir + path.sep)) return null;
  if (!AUDIO_MIME[path.extname(abs).toLowerCase()]) return null;
  return abs;
}

/** Normalize incoming narration payload: text/durationMs/subtitle only (audio lives in <ppt-narration>). */
function sanitizeNarrationInput(input: unknown): any {
  const src = input && typeof input === "object" ? input as Record<string, unknown> : {};
  const slides = Array.isArray(src.slides) ? src.slides as any[] : [];
  const out: Record<string, unknown> = { ...src };
  out.slides = slides.map((s: any) => {
    const o: Record<string, unknown> = {
      text: typeof s?.text === "string" ? s.text : "",
      durationMs: Number(s?.durationMs) > 0 ? Math.round(Number(s.durationMs)) : 0,
    };
    if (s?.subtitle) o.subtitle = String(s.subtitle);
    return o;
  });
  return out;
}

/** Move an unreferenced narration clip in the deck asset dir to the OS trash (shared refs are kept). */
async function trashDeckAudio(deckPath: string, rel: string, currentHtml: string): Promise<boolean> {
  if (!rel || currentHtml.includes(rel)) return false;
  const deckDir = path.dirname(deckPath);
  const abs = path.resolve(deckDir, rel);
  const assetsDir = path.join(deckDir, deckAssetsDirname(deckPath));
  if (!abs.startsWith(assetsDir + path.sep)) return false;
  if (!/^narration-[0-9a-f]{16}\.[a-z0-9]+$/i.test(path.basename(abs))) return false;
  if (!existsSync(abs)) return false;
  try { await trash([abs], { glob: false }); return true; } catch { return false; }
}

/** Deterministic TTS cache key from voice settings + spoken text. */
function ttsSettingsKey(opts: Record<string, unknown>): string {
  return JSON.stringify([opts.engine || "", opts.voice || "", opts.localVoice || "", opts.provider || "", opts.rate || ""]);
}

/** Synthesize/reuse a cached TTS clip in the deck asset dir: <assets>/tts-<hash16>.<ext>. */
async function writeTtsCache(ctx: any, deckPath: string, text: string, opts: Record<string, unknown>): Promise<{
  ok: boolean; rel?: string; abs?: string; ext?: string; mime?: string; buffer?: Buffer; engine?: string; reused?: boolean; error?: string; status?: number;
}> {
  const spoken = String(text || "").trim();
  if (!spoken) return { ok: false, error: "text is required", status: 400 };
  const dir = ensureDeckAssetsDir(deckPath);
  const hash = createHash("sha1").update(ttsSettingsKey(opts) + "\n" + spoken).digest("hex").slice(0, 16);
  const exts = Object.keys(AUDIO_MIME);
  const hitExt = exts.find((ext) => existsSync(path.join(dir, `tts-${hash}${ext}`)));
  if (hitExt) {
    const abs = path.join(dir, `tts-${hash}${hitExt}`);
    return { ok: true, rel: `${path.basename(dir)}/tts-${hash}${hitExt}`, abs, ext: hitExt, mime: AUDIO_MIME[hitExt], buffer: readFileSync(abs), reused: true };
  }
  const r = await synthesizeSpeech(ctx, { text: spoken, ...opts });
  if (!r.ok || !r.buffer) return { ok: false, error: r.error, status: r.status };
  const ext = r.ext && AUDIO_MIME[r.ext.toLowerCase()] ? r.ext.toLowerCase() : ".mp3";
  const abs = path.join(dir, `tts-${hash}${ext}`);
  writeFileSync(abs, r.buffer);
  return { ok: true, rel: `${path.basename(dir)}/tts-${hash}${ext}`, abs, ext, mime: AUDIO_MIME[ext], buffer: r.buffer, engine: r.engine, reused: false };
}

/** Validate an optional absolute export directory from the client (empty -> default location). */
function resolveOutDir(value: unknown): { dir: string | null; error?: string } {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return { dir: null };
  if (!path.isAbsolute(raw)) return { dir: null, error: "导出目录必须是绝对路径" };
  try {
    if (!statSync(raw).isDirectory()) throw new Error("not a directory");
  } catch {
    return { dir: null, error: "导出目录不存在或不是文件夹：" + raw };
  }
  return { dir: raw };
}

type SpeechSynthesisResult = {
  ok: boolean;
  buffer?: Buffer;
  ext?: string;
  contentType?: string;
  engine?: string;
  error?: string;
  status?: number;
};

/** Synthesize one speech clip through aiti-ai-speek.tts (edge first, local fallback when engine is auto). */
async function synthesizeSpeech(ctx: any, body: {
  text?: unknown; engine?: unknown; voice?: unknown; localVoice?: unknown; provider?: unknown; rate?: unknown;
}): Promise<SpeechSynthesisResult> {
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  if (!text) return { ok: false, error: "text is required", status: 400 };
  const tts = ctx.services?.get?.("aiti-ai-speek.tts") as any;
  if (!tts) return { ok: false, error: "aiti-ai-speek.tts is not available", status: 503 };
  const engineReq: "auto" | "edge" | "local" = body?.engine === "edge" || body?.engine === "local" ? body.engine : "auto";
  const edgeVoice = typeof body?.voice === "string" && body.voice.trim() ? body.voice.trim() : undefined;
  const localVoice = typeof body?.localVoice === "string" && body.localVoice.trim() ? body.localVoice.trim() : undefined;
  const provider = typeof body?.provider === "string" && body.provider.trim() ? body.provider.trim() : undefined;
  const rate = typeof body?.rate === "string" && /^[-+]?\d+(?:\.\d+)?%$/.test(body.rate.trim()) ? body.rate.trim() : undefined;
  let cached: { buffer: Buffer; ext?: string; contentType?: string } | null = null;
  let actualEngine = "";
  let lastErr = "";
  const tryEdge = async () => {
    if (typeof tts.synthesizeEdge !== "function") throw new Error("edge-tts 不可用");
    const r = await tts.synthesizeEdge({ text, ...(edgeVoice ? { voice: edgeVoice } : {}), ...(rate ? { rate } : {}) });
    if (r?.ok && r.key) {
      const hit = await tts.readCached(r.key);
      if (hit?.buffer?.length) { cached = hit; actualEngine = "edge"; return; }
    }
    throw new Error(r?.error || "edge-tts produced no audio");
  };
  const tryLocal = async () => {
    if (typeof tts.synthesize !== "function") throw new Error("本地 TTS 不可用");
    if (typeof tts.ensure === "function") {
      const st = await tts.ensure({ ...(provider ? { provider } : {}) });
      if (st && st.running === false) {
        const phase = st.prepare?.phase || st.status || (st.starting ? "starting" : "stopped");
        throw new Error(`本地 TTS 未就绪（${st.error || phase}）`);
      }
    }
    const r = await tts.synthesize({ texts: [text], ...(localVoice ? { voice: localVoice } : {}), ...(provider ? { model: provider } : {}) });
    const key = r?.items?.[0]?.key || r?.keys?.[0];
    if (key) {
      const hit = await tts.readCached(key);
      if (hit?.buffer?.length) { cached = hit; actualEngine = "local"; return; }
    }
    throw new Error(r?.error || r?.items?.[0]?.error || "本地 TTS produced no audio");
  };
  try {
    if (engineReq === "edge") await tryEdge();
    else if (engineReq === "local") await tryLocal();
    else {
      try { await tryEdge(); } catch (e) { lastErr = String((e as Error)?.message || e); }
      if (!cached) {
        try { await tryLocal(); } catch (e) { lastErr = [lastErr, String((e as Error)?.message || e)].filter(Boolean).join(" / "); }
      }
    }
  } catch (e) {
    lastErr = String((e as Error)?.message || e);
  }
  if (!cached) return { ok: false, error: "TTS failed: " + (lastErr || "no audio"), status: 502 };
  return {
    ok: true,
    buffer: cached.buffer,
    ext: cached.ext || ".mp3",
    contentType: cached.contentType || "audio/mpeg",
    engine: actualEngine || engineReq,
  };
}

export default {
  id: "aiti-ppt",
  name: "HTML 演示（编辑 · 放映 · 导出 PDF / PPTX / 视频）",
  icon: "icon.svg",
  client: "dist/aiti-ppt.mjs",

  ai: {
    manage: true,
    intro: "帮用户用 HTML 优先的方式做演示：编辑、预览、放映 HTML deck，按需导出带格式/图片版 PDF、可编辑/图片版 PPTX、视频或静态站点；也能把现有 PPTX 导入成可编辑 HTML 再导出，支持模板库新建或让 AI 按模板/空白起草 HTML（aiti-ppt）",
    skills: "skills",
  },

  ui: {
    clientImmediately: false,
    toolbar: [
      { id: "aiti-ppt-open", label: "i18n:ppt.open.label", title: "i18n:ppt.open.title", icon: "icons/monitor.svg", feature: "behavior.showToolbar" },
    ],
    pages: [{ id: "aiti-ppt-panel", label: "i18n:it.aiti-ppt-panel.label" }],
    fileViewer: [{ id: "aiti-ppt-deck", label: "演示" }],
    i18n: {
      "zh-CN": {
        "ppt.open.label": "演示",
        "ppt.open.title": "HTML 演示 · 编辑 / 预览 / 演示 / 导出",
        "it.aiti-ppt-panel.label": "HTML 演示",
        "ext.displayName": "HTML 演示",
        "feat.behavior.showToolbar": "顶部工具条显示「演示」按钮",
        "feat.behavior.showToolbar.desc": "默认隐藏：面板从扩展管理器「打开」进入；打开后顶部工具条常显按钮",
      },
      en: {
        "ppt.open.label": "Slides",
        "ppt.open.title": "HTML presentation · edit / preview / present / export",
        "it.aiti-ppt-panel.label": "HTML Presentations",
        "ext.displayName": "HTML Presentations",
        "feat.behavior.showToolbar": "Show the \"Slides\" toolbar button",
        "feat.behavior.showToolbar.desc": "Hidden by default: open the panel from the extension manager; a persistent toolbar button appears once opened",
      },
    },
  },

  features: [
    { id: "behavior.showToolbar", label: "顶部工具条显示「演示」按钮", group: "UI", description: "默认隐藏：面板从扩展管理器「打开」进入；打开后顶部工具条常显按钮", default: false },
  ],

  server: {
    async api(req, ctx) {
      const p = ctx.path || [];
      if (req.method === "OPTIONS") return new Response(null, { status: 204 });

      // GET /status -> toolkit location + dependency versions
      if (p[0] === "status" && p.length === 1) {
        const skill = resolveSkillDir();
        let recording = false;
        if (skill) {
          try { recording = readFileSync(path.join(skill.dir, "scripts", "ppt-elements.mjs"), "utf8").includes("ppt-narration"); } catch { recording = false; }
        }
        return json({
          ok: true,
          skill,
          elements: !!(skill && existsSync(path.join(skill.dir, "scripts", "ppt-elements.mjs"))),
          recording,
          versions: skill ? { domToPptx: vendoredDomToPptxVersion(skill.dir), pptxgenjs: depVersion(skill.dir, "pptxgenjs"), playwright: depVersion(skill.dir, "playwright") } : null,
          node: process.version,
          cwd: process.cwd(),
        });
      }

      // ---- deck chrome custom elements: panel operations (header/footer/page-number/background) ----

      // POST /deck/elements { path, op, ... } -> edit elements on current/all/missing slides + sync
      if (p[0] === "deck" && p[1] === "elements" && p.length === 2 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as any;
        const file = typeof body?.path === "string" ? body.path : "";
        if (!isPptHtml(file)) return json({ ok: false, error: "path must be an absolute *.ppt.html file" }, 400);
        if (!existsSync(file)) return json({ ok: false, error: "not found" }, 404);
        const skill = resolveSkillDir();
        if (!skill) return json({ ok: false, error: "ppt-deck toolkit not found" }, 503);
        let mod: any;
        try { mod = await loadElementsModule(skill.dir); } catch (e) { return json({ ok: false, error: (e as Error)?.message || String(e) }, 503); }
        const idxDir = deckIndexDir(ctx);
        let m = await indexDeckFile(file, idxDir);
        if (body?.op === "rename") {
          // rename handled by dedicated endpoint below; keep here for convenience
        }
        if (body?.op === "pageMode" || body?.op === "clear" || body?.op === "background" || body?.op === "header" || body?.op === "footer" || body?.op === "pageNumber" || body?.op === "sync") {
          if ((body?.op === "pageMode" || body?.op === "clear") && !Number.isInteger(Number(body?.index))) return json({ ok: false, error: "index is required" }, 400);
          const idxNum = Number(body?.index);
          if ((body?.op === "pageMode" || body?.op === "clear") && (idxNum < 0 || idxNum >= m.slideCount)) return json({ ok: false, error: "slide index out of range" }, 400);
          const raw = readFileSync(file, "utf8");
          const op: any = { ...body };
          delete op.path;
          if (op.index !== undefined) op.index = idxNum;
          const res = mod.applyElementsOp(raw, op, { filePath: file });
          if (res?.changed) atomicWriteText(file, String(res.html));
          const m2 = await indexDeckFile(file, idxDir);
          return json({
            ok: true, path: file, mtimeMs: m2.mtimeMs, bytes: m2.bytes, slideCount: m2.slideCount,
            hiddenFlags: slideHiddenFlags(m2), elements: Number(res?.elements || 0), changed: !!res?.changed,
            narrations: m2.narrations || [],
          });
        }
        return json({ ok: false, error: "unsupported op" }, 400);
      }

      // POST /deck/background { deckPath, name, mime, base64?, sourcePath?, sourceUrl? } -> save an uploaded image into the deck asset dir (hash filename)
      if (p[0] === "deck" && p[1] === "background" && p.length === 2 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { deckPath?: unknown; name?: unknown; mime?: unknown; base64?: unknown; sourcePath?: unknown; sourceUrl?: unknown };
        const deckPath = typeof body?.deckPath === "string" ? body.deckPath : "";
        if (!isPptHtml(deckPath) || !existsSync(deckPath)) return json({ ok: false, error: "valid deckPath is required" }, 400);
        const IMG_MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
        let srcName = String(body?.name || "");
        const mime = String(body?.mime || "").toLowerCase();
        let buf: Buffer;
        if (typeof body?.sourcePath === "string" && body.sourcePath.trim() || typeof body?.sourceUrl === "string" && body.sourceUrl.trim()) {
          const resolved = await resolveFileSource({ path: body?.sourcePath, url: body?.sourceUrl, name: body?.name }, { maxBytes: 20 * 1024 * 1024, allowExt: Object.keys(IMG_MIME), kind: "binary", label: "背景图片" });
          if (!resolved.ok) return json({ ok: false, error: (resolved as any).error }, (resolved as any).status);
          buf = resolved.value.buf;
          srcName = resolved.value.name || srcName;
        } else {
          buf = typeof body?.base64 === "string" ? Buffer.from(body.base64, "base64") : Buffer.alloc(0);
          if (!buf.length) return json({ ok: false, error: "base64 image is required" }, 400);
          if (buf.length > 20 * 1024 * 1024) return json({ ok: false, error: "image must be under 20MB" }, 400);
        }
        let ext = (path.extname(srcName) || "").toLowerCase();
        if (!IMG_MIME[ext]) { const byMime = Object.entries(IMG_MIME).find(([, m]) => m === mime)?.[0]; if (byMime) ext = byMime; }
        if (!IMG_MIME[ext]) return json({ ok: false, error: `unsupported image type ${ext || mime}` }, 400);
        // Small images are inlined as data URLs; larger ones are stored hash-named in the deck asset dir.
        if (buf.length <= BACKGROUND_INLINE_MAX_BYTES) {
          const dataUrl = `data:${IMG_MIME[ext]};base64,${buf.toString("base64")}`;
          return json({ ok: true, inline: true, dataUrl, rel: dataUrl, bytes: buf.length });
        }
        const dir = ensureDeckAssetsDir(deckPath);
        const hash = createHash("sha1").update(buf).digest("hex").slice(0, 16);
        const fname = `bg-${hash}${ext}`;
        const abs = path.join(dir, fname);
        const existed = existsSync(abs);
        if (!existed) writeFileSync(abs, buf);
        const rel = `${path.basename(dir)}/${fname}`;
        return json({ ok: true, inline: false, rel, bytes: buf.length, deduped: existed });
      }

      // GET /deck/file?deckPath=...&rel=... -> serve a relative file inside the deck asset dir (preview background images)
      if (p[0] === "deck" && p[1] === "file" && p.length === 2 && req.method === "GET") {
        const url = new URL(req.url);
        const deckPath = url.searchParams.get("deckPath") || "";
        const rel = url.searchParams.get("rel") || "";
        if (!isPptHtml(deckPath) || !existsSync(deckPath)) return json({ ok: false, error: "valid deckPath is required" }, 400);
        const firstSeg = rel.replace(/^[./]+/, "").split("/")[0] || "";
        if (!/\.ppt\.assets$/i.test(firstSeg) || rel.includes("..")) return json({ ok: false, error: "rel must point inside the deck assets dir" }, 400);
        const deckDir = path.dirname(deckPath);
        const abs = path.resolve(deckDir, rel);
        if (!abs.startsWith(deckDir + path.sep) || !existsSync(abs) || !statSync(abs).isFile()) return json({ ok: false, error: "file not found" }, 404);
        const IMG_MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml" };
        const ext = path.extname(abs).toLowerCase();
        const ct = IMG_MIME[ext] || AUDIO_MIME[ext] || "application/octet-stream";
        return new Response(new Uint8Array(readFileSync(abs)), { headers: { "content-type": ct, "cache-control": "no-store" } });
      }

      // POST /deck/rename { path, name } -> rename deck file + move asset dir + rewrite internal asset references
      if (p[0] === "deck" && p[1] === "rename" && p.length === 2 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { path?: unknown; name?: unknown };
        const file = typeof body?.path === "string" ? body.path : "";
        if (!isPptHtml(file) || !existsSync(file)) return json({ ok: false, error: "valid deck path is required" }, 400);
        let name = typeof body?.name === "string" ? body.name.trim() : "";
        if (!name || /[\\/\u0000]/.test(name) || name.startsWith(".")) return json({ ok: false, error: "invalid file name" }, 400);
        if (!/\.ppt\.html$/i.test(name)) name = name.replace(/\.html?$/i, "") + ".ppt.html";
        const dir = path.dirname(file);
        const dst = path.join(dir, name);
        if (path.resolve(dst) === path.resolve(file)) return json({ ok: false, error: "same name" }, 400);
        if (existsSync(dst)) return json({ ok: false, error: "target already exists" }, 409);
        renameSync(file, dst);
        try { ensureDeckAssets(dst, ctx); } catch { /* asset migration best-effort */ }
        // sync elements after rename (title/paths don't change but keep consistent)
        await syncDeckFileElements(dst, ctx);
        const m2 = await indexDeckFile(dst, deckIndexDir(ctx));
        return json({ ok: true, path: dst, name, mtimeMs: m2.mtimeMs, slideCount: m2.slideCount });
      }

      // ---- player library: preset players + user-defined custom players (CRUD / clone) ----

      // GET /players -> { presets, custom } metadata summaries (omit full css/js; use GET /players/:id)
      if (p[0] === "players" && p.length === 1 && req.method === "GET") {
        const skill = resolveSkillDir();
        if (!skill) return json({ ok: false, error: "ppt-deck toolkit not found" }, 503);
        try {
          const mod = await loadPlayerModule(skill.dir);
          const presets = (typeof mod.listPlayers === "function" ? mod.listPlayers() : []).map((x: any) => ({ ...x, builtin: true }));
          const custom = readCustomPlayers(ctx).map((x: any) => {
            const { css: _css, js: _js, ...meta } = x;
            return { ...meta, builtin: false };
          });
          return json({ ok: true, presets, custom });
        } catch (e) {
          return json({ ok: false, error: (e as Error)?.message || String(e) }, 502);
        }
      }

      // GET /players/:id -> preset metadata or full custom definition
      if (p[0] === "players" && p.length === 2 && req.method === "GET") {
        const id = String(p[1] || "");
        if (!CUSTOM_PLAYER_ID_RE.test(id)) return json({ ok: false, error: "invalid player id" }, 400);
        const skill = resolveSkillDir();
        if (!skill) return json({ ok: false, error: "ppt-deck toolkit not found" }, 503);
        try {
          const mod = await loadPlayerModule(skill.dir);
          const preset = (typeof mod.listPlayers === "function" ? mod.listPlayers() : []).find((x: any) => x.id === id);
          if (preset) {
            const rendered = mod.renderPlayer({ player: id, slidesHtml: "", slideCount: 0, hasVoice: false });
            return json({ ok: true, player: { ...preset, builtin: true }, baseCss: rendered.css || "", baseJs: rendered.js || "" });
          }
          const custom = readCustomPlayers(ctx).find((x) => x.id === id);
          if (!custom) return json({ ok: false, error: "player not found" }, 404);
          let baseCss = "", baseJs = "";
          try {
            const baseId = custom.engine === "bespoke" ? "bespoke-" + (custom.theme || "midnight") : "classic";
            const rendered = mod.renderPlayer({ player: baseId, accent: custom.accent || undefined, config: custom.config || {}, slidesHtml: "", slideCount: 0, hasVoice: false });
            baseCss = rendered.css || ""; baseJs = rendered.js || "";
          } catch { /* keep empty base code for legacy/invalid entries */ }
          return json({ ok: true, player: { ...custom, builtin: false }, baseCss, baseJs });
        } catch (e) {
          return json({ ok: false, error: (e as Error)?.message || String(e) }, 502);
        }
      }

      // POST /players/base -> generate base CSS/JS for draft engine/theme/accent/config
      if (p[0] === "players" && p[1] === "base" && p.length === 2 && req.method === "POST") {
        const skill = resolveSkillDir();
        if (!skill) return json({ ok: false, error: "ppt-deck toolkit not found" }, 503);
        const body = (await req.json().catch(() => null)) as any;
        try {
          const mod = await loadPlayerModule(skill.dir);
          const spec = mod.normalizePlayerSpec({
            engine: body?.engine,
            theme: body?.theme,
            accent: body?.accent || undefined,
            config: body?.config || {},
          });
          const rendered = mod.renderPlayer({
            spec: { ...spec, css: "", js: "" },
            slidesHtml: "",
            slideCount: 0,
            hasVoice: false,
          });
          return json({ ok: true, css: String(rendered.css || ""), js: String(rendered.js || ""), engine: spec.engine, theme: spec.theme, accent: spec.accent });
        } catch (e) {
          return json({ ok: false, error: (e as Error)?.message || String(e) }, 400);
        }
      }

      // POST /players { name?, description?, engine?, theme?, accent?, config?, css?, js?, cloneFrom? }
      // css/js are complete replacement code; empty means use generated base. -> create/clone a custom player
      if (p[0] === "players" && p.length === 1 && req.method === "POST") {
        const skill = resolveSkillDir();
        if (!skill) return json({ ok: false, error: "ppt-deck toolkit not found" }, 503);
        const body = (await req.json().catch(() => null)) as any;
        try {
          const mod = await loadPlayerModule(skill.dir);
          let base: any = null;
          if (body && typeof body.cloneFrom === "string" && body.cloneFrom.trim()) {
            const srcId = body.cloneFrom.trim();
            const preset = (typeof mod.listPlayers === "function" ? mod.listPlayers() : []).find((x: any) => x.id === srcId);
            if (preset) {
              const resolved = mod.resolvePlayer(srcId);
              base = {
                name: (preset.nameZh || preset.name || srcId) + " 副本",
                description: preset.desc || "",
                engine: preset.engine,
                theme: preset.theme,
                accent: resolved.accent || "",
                config: {},
                css: "",
                js: "",
              };
            } else {
              const src = readCustomPlayers(ctx).find((x) => x.id === srcId);
              if (!src) return json({ ok: false, error: "clone source not found" }, 404);
              base = { ...src, name: (src.name || "播放器") + " 副本" };
            }
          }
          const id = "custom-" + randomUUID().slice(0, 8);
          const merged = pickPlayerFields(body, base || { name: body?.name || "我的播放器" });
          const player = await normalizeCustomPlayer(skill.dir, { ...merged, id }, null);
          const list = readCustomPlayers(ctx);
          list.unshift(player);
          writeCustomPlayers(ctx, list);
          return json({ ok: true, player });
        } catch (e) {
          return json({ ok: false, error: (e as Error)?.message || String(e) }, 400);
        }
      }

      // PUT /players/:id -> update a custom player (presets are read-only)
      if (p[0] === "players" && p.length === 2 && req.method === "PUT") {
        const id = String(p[1] || "");
        if (!CUSTOM_PLAYER_ID_RE.test(id)) return json({ ok: false, error: "invalid player id" }, 400);
        const skill = resolveSkillDir();
        if (!skill) return json({ ok: false, error: "ppt-deck toolkit not found" }, 503);
        const body = (await req.json().catch(() => null)) as any;
        try {
          const mod = await loadPlayerModule(skill.dir);
          if ((typeof mod.listPlayers === "function" ? mod.listPlayers() : []).some((x: any) => x.id === id)) {
            return json({ ok: false, error: "preset players are read-only; clone it first" }, 400);
          }
          const list = readCustomPlayers(ctx);
          const idx = list.findIndex((x) => x.id === id);
          if (idx < 0) return json({ ok: false, error: "player not found" }, 404);
          const merged = pickPlayerFields(body, list[idx]);
          const player = await normalizeCustomPlayer(skill.dir, merged, { ...list[idx], id });
          list[idx] = player;
          writeCustomPlayers(ctx, list);
          return json({ ok: true, player });
        } catch (e) {
          return json({ ok: false, error: (e as Error)?.message || String(e) }, 400);
        }
      }

      // DELETE /players/:id -> delete a custom player (presets are protected)
      if (p[0] === "players" && p.length === 2 && req.method === "DELETE") {
        const id = String(p[1] || "");
        if (!CUSTOM_PLAYER_ID_RE.test(id)) return json({ ok: false, error: "invalid player id" }, 400);
        const skill = resolveSkillDir();
        if (!skill) return json({ ok: false, error: "ppt-deck toolkit not found" }, 503);
        try {
          const mod = await loadPlayerModule(skill.dir);
          if ((typeof mod.listPlayers === "function" ? mod.listPlayers() : []).some((x: any) => x.id === id)) {
            return json({ ok: false, error: "preset players cannot be deleted" }, 400);
          }
          const list = readCustomPlayers(ctx);
          const next = list.filter((x) => x.id !== id);
          if (next.length === list.length) return json({ ok: false, error: "player not found" }, 404);
          writeCustomPlayers(ctx, next);
          return json({ ok: true, deleted: id });
        } catch (e) {
          return json({ ok: false, error: (e as Error)?.message || String(e) }, 500);
        }
      }

      // ---- template catalog (open-source HTML templates served on demand from aiti-docs) ----

      // GET /templates[?refresh=1] -> template catalog metadata (cached by ppt-deck)
      if (p[0] === "templates" && p.length === 1 && req.method === "GET") {
        const skill = resolveSkillDir();
        if (!skill) return json({ ok: false, error: "ppt-deck toolkit not found" }, 503);
        try {
          const mod = await loadTemplateModule(skill.dir);
          const refresh = ctx.searchParams.get("refresh") === "1";
          const r = await mod.readCatalog({ refresh, cacheDir: templateCacheRoot(ctx) });
          return json({
            ok: true,
            source: r.source,
            warning: r.warning || undefined,
            base: mod.templateBase(),
            template_count: r.catalog.template_count,
            templates: (r.catalog.templates || []).map((t: any) => ({
              id: t.id, name: t.name, nameEn: t.nameEn, description: t.description, descriptionEn: t.descriptionEn,
              tags: t.tags, tagsEn: t.tagsEn, scheme: t.scheme, palette: t.palette, fonts: t.fonts,
              slideCount: t.slideCount, layouts: t.layouts, source: t.source,
            })),
          });
        } catch (e) {
          return json({ ok: false, error: (e as Error)?.message || String(e) }, 502);
        }
      }

      // GET /templates/<id>/preview -> cached thumbnail (PNG) fetched on demand
      if (p[0] === "templates" && p.length === 3 && p[2] === "preview" && req.method === "GET") {
        const skill = resolveSkillDir();
        if (!skill) return json({ ok: false, error: "ppt-deck toolkit not found" }, 503);
        try {
          const mod = await loadTemplateModule(skill.dir);
          const lang = ctx.searchParams.get("lang") === "en" ? "en" : "zh";
          const r = await mod.getPreview(String(p[1]), { cacheDir: templateCacheRoot(ctx), lang });
          return new Response(new Uint8Array(r.bytes), {
            headers: { "content-type": "image/png", "cache-control": "public, max-age=3600" },
          });
        } catch (e) {
          const msg = (e as Error)?.message || String(e);
          return json({ ok: false, error: msg }, /invalid template id/.test(msg) ? 400 : 404);
        }
      }

      // POST /templates/create { templateId, cwd, name?, lang? } -> materialize <name>.ppt.html in cwd
      if (p[0] === "templates" && p[1] === "create" && p.length === 2 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { templateId?: unknown; cwd?: unknown; name?: unknown; lang?: unknown };
        const templateId = typeof body?.templateId === "string" ? body.templateId.trim() : "";
        const cwd = typeof body?.cwd === "string" ? body.cwd : "";
        const lang = body?.lang === "en" ? "en" : "zh";
        if (!templateId) return json({ ok: false, error: "templateId is required" }, 400);
        if (!cwd || !path.isAbsolute(cwd)) return json({ ok: false, error: "an absolute cwd is required" }, 400);
        try { if (!statSync(cwd).isDirectory()) return json({ ok: false, error: "cwd is not a directory" }, 400); } catch { return json({ ok: false, error: "cwd does not exist" }, 400); }
        const skill = resolveSkillDir();
        if (!skill) return json({ ok: false, error: "ppt-deck toolkit not found" }, 503);
        try {
          const mod = await loadTemplateModule(skill.dir);
          const tpl = await mod.getTemplate(templateId, { cacheDir: templateCacheRoot(ctx), lang });
          const rawName = typeof body?.name === "string" && body.name.trim() ? body.name : (lang === "en" ? (tpl.meta.nameEn || tpl.meta.name) : tpl.meta.name);
          const bare = rawName.replace(/\.ppt\.html$/i, "").replace(/\.html?$/i, "");
          const stem = bare.replace(/[^\w.\u4e00-\u9fff-]+/g, "-").replace(/^-+|-+$/g, "") || `deck-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}`;
          let file = path.join(cwd, stem + ".ppt.html");
          if (existsSync(file)) file = path.join(cwd, `${stem}-${Date.now()}.ppt.html`);
          writeFileSync(file, withDeckHeader(tpl.html));
          return json({
            ok: true,
            path: file,
            lang: tpl.lang || lang,
            template: {
              id: tpl.id, name: tpl.meta.name, nameEn: tpl.meta.nameEn,
              description: tpl.meta.description, descriptionEn: tpl.meta.descriptionEn,
              tags: tpl.meta.tags, tagsEn: tpl.meta.tagsEn,
            },
            htmlPath: tpl.htmlPath,
            designPath: tpl.designPath,
            source: tpl.source,
          });
        } catch (e) {
          const msg = (e as Error)?.message || String(e);
          return json({ ok: false, error: msg }, /invalid template id/.test(msg) ? 400 : 500);
        }
      }

      // GET /demo -> the bundled sample deck
      if (p[0] === "demo" && p.length === 1) {
        const skill = resolveSkillDir();
        const file = skill ? path.join(skill.dir, "demo", "slides.html") : "";
        if (!file || !existsSync(file)) return json({ ok: false, error: "demo deck not found" }, 404);
        return json({ ok: true, html: readFileSync(file, "utf8") });
      }

      // POST /export { html, mode?, selector?, width?, height?, template?: { name, base64 }, baseLayout?, lang?, outDir? }
      if (p[0] === "export" && p.length === 1 && req.method === "POST") {
        const lenHeader = Number(req.headers.get("content-length") || 0);
        if (lenHeader > 40 * 1024 * 1024) return json({ ok: false, error: "request too large (40MB limit)" }, 413);
        const body = (await req.json().catch(() => null)) as null | {
          html?: unknown; mode?: unknown; selector?: unknown; width?: unknown; height?: unknown; deckPath?: unknown;
          template?: { name?: unknown; base64?: unknown; sourcePath?: unknown; sourceUrl?: unknown }; baseLayout?: unknown; lang?: unknown; outDir?: unknown; sessionId?: unknown;
        };
        const html = typeof body?.html === "string" ? body.html : "";
        const deckPath = typeof body?.deckPath === "string" ? body.deckPath : "";
        const outDirPick = resolveOutDir(body?.outDir);
        if (outDirPick.error) return json({ ok: false, error: outDirPick.error }, 400);
        // Lazy decks export directly from their project file: no HTML round-trips through JSON.
        const useDeckPath = !html.trim() && isPptHtml(deckPath) && existsSync(deckPath);
        if (!html.trim() && !useDeckPath) return json({ ok: false, error: "html or deckPath is required" }, 400);
        const mode = body?.mode === "image" ? "image" : "editable";
        const skill = resolveSkillDir();
        if (!skill) return json({ ok: false, error: "ppt-deck toolkit not found (set AITI_PPT_SKILL_DIR or install skills/ppt-deck)" }, 503);
        if (!depVersion(skill.dir, "playwright") || !depVersion(skill.dir, "pptxgenjs")) return json({ ok: false, error: `dependencies missing in ${skill.dir}; run npm install there` }, 503);
        if (!existsSync(path.join(skill.dir, "vendor", "dom-to-pptx.bundle.js"))) return json({ ok: false, error: `vendored dom-to-pptx bundle missing in ${skill.dir}` }, 503);

        pruneArtifacts();
        const workDir = mkdtempSync(path.join(os.tmpdir(), "aiti-ppt-"));
        const htmlPath = useDeckPath ? deckPath : path.join(workDir, "deck.html");
        const outPath = path.join(workDir, "deck.pptx");
        if (!useDeckPath) writeFileSync(htmlPath, html);
        const args = [htmlPath, "-o", outPath, "--json"];
        if (mode === "image") args.push("--image");
        if (typeof body?.selector === "string" && body.selector.trim()) args.push("--selector", body.selector.trim());
        if (body?.width != null) args.push("--width", String(body.width));
        if (body?.height != null) args.push("--height", String(body.height));
        if (typeof body?.lang === "string" && body.lang.trim()) args.push("--lang", body.lang.trim());
        const tplIn = body?.template;
        const hasTpl = !!tplIn && (
          (typeof tplIn.base64 === "string" && !!tplIn.base64)
          || (typeof tplIn.sourcePath === "string" && !!tplIn.sourcePath.trim())
          || (typeof tplIn.sourceUrl === "string" && !!tplIn.sourceUrl.trim())
        );
        if (hasTpl && tplIn) {
          const tsrc = await resolveFileSource(
            { base64: tplIn.base64, path: tplIn.sourcePath, url: tplIn.sourceUrl, name: tplIn.name },
            { maxBytes: 30 * 1024 * 1024, allowExt: [".pptx"], kind: "binary", label: "PPTX 母版" },
          );
          if (!tsrc.ok) return json({ ok: false, error: (tsrc as any).error }, (tsrc as any).status);
          const tplPath = path.join(workDir, "template.pptx");
          writeFileSync(tplPath, tsrc.value.buf);
          args.push("--template", tplPath);
          if (typeof body.baseLayout === "string" && body.baseLayout.trim()) args.push("--base-layout", body.baseLayout.trim());
        }

        let run: ExportRun;
        try {
          run = await runScript(skill.dir, "export.mjs", args, 900_000, bodySessionId(body));
        } catch (e) {
          return json({ ok: false, error: "failed to start export: " + ((e as Error)?.message || e) }, 500);
        }
        const summary = parseSummary(run.stdout);
        if (run.code !== 0) {
          return json({ ok: false, error: (run.stderr || run.stdout || `export exited ${run.code}`).slice(-4000), summary }, 500);
        }
        const id = path.basename(workDir);
        const name = `deck-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}.pptx`;
        artifacts.set(id, { file: outPath, name, createdAt: Date.now(), contentType: ARTIFACT_MIME[".pptx"] });
        // Keep a project copy next to the deck (or in the chosen export folder) so the AI (and the user) can open it later.
        let savedPath: string | null = null;
        if (isPptHtml(deckPath) && existsSync(path.dirname(deckPath))) {
          const stem = path.basename(deckPath).replace(/\.ppt\.html$/i, "");
          savedPath = outDirPick.dir ? path.join(outDirPick.dir, stem + ".pptx") : deckPath.replace(/\.ppt\.html$/i, ".pptx");
          try { copyFileSync(outPath, savedPath); } catch { savedPath = null; }
        }
        return json({ ok: true, id, name, size: statSync(outPath).size, summary, skill: skill.source, savedPath, downloadUrl: `/download/${id}` });
      }

      // POST /source { deckPath, name?, base64 } -> keep the original PPTX next to the imported deck
      if (p[0] === "source" && p.length === 1 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { deckPath?: unknown; name?: unknown; base64?: unknown };
        const deckPath = typeof body?.deckPath === "string" ? body.deckPath : "";
        if (!isPptHtml(deckPath) || !existsSync(deckPath)) return json({ ok: false, error: "valid deckPath is required" }, 400);
        const buf = typeof body?.base64 === "string" ? Buffer.from(body.base64, "base64") : Buffer.alloc(0);
        if (!buf.length) return json({ ok: false, error: "base64 PPTX is required" }, 400);
        if (buf.length > 40 * 1024 * 1024) return json({ ok: false, error: "PPTX must be under 40MB" }, 400);
        const target = deckPath.replace(/\.ppt\.html$/i, ".source.pptx");
        writeFileSync(target, buf);
        return json({ ok: true, path: target });
      }

      // POST /import { base64? | sourcePath? | sourceUrl?, name?, cwd? } -> PPTX -> editable HTML deck file (returns path + manifest)
      if (p[0] === "import" && p.length === 1 && req.method === "POST") {
        const lenHeader = Number(req.headers.get("content-length") || 0);
        if (lenHeader > 60 * 1024 * 1024) return json({ ok: false, error: "request too large (60MB limit)" }, 413);
        const body = (await req.json().catch(() => null)) as null | { base64?: unknown; name?: unknown; cwd?: unknown; returnHtml?: unknown; sourcePath?: unknown; sourceUrl?: unknown };
        const resolved = await resolveFileSource(
          { base64: body?.base64, path: body?.sourcePath, url: body?.sourceUrl, name: body?.name },
          { maxBytes: 40 * 1024 * 1024, allowExt: [".pptx"], kind: "binary", label: "PPTX" },
        );
        if (!resolved.ok) return json({ ok: false, error: (resolved as any).error }, (resolved as any).status);
        const buf = resolved.value.buf;
        const skill = resolveSkillDir();
        if (!skill) return json({ ok: false, error: "ppt-deck toolkit not found (set AITI_PPT_SKILL_DIR or install skills/ppt-deck)" }, 503);
        const workDir = mkdtempSync(path.join(os.tmpdir(), "aiti-ppt-import-"));
        const pptxPath = path.join(workDir, "source.pptx");
        writeFileSync(pptxPath, buf);
        const rawName = typeof body?.name === "string" && body.name ? body.name : (resolved.value.name || "deck.pptx");
        const bare = rawName.replace(/\.pptx$/i, "").replace(/\.ppt\.html$/i, "").replace(/\.html?$/i, "");
        const stem = bare.replace(/[^\w.\u4e00-\u9fff-]+/g, "-").replace(/^-+|-+$/g, "") || "deck";
        const cwd = typeof body?.cwd === "string" ? body.cwd : "";
        let cwdOk = false;
        if (cwd && path.isAbsolute(cwd)) { try { cwdOk = statSync(cwd).isDirectory(); } catch { cwdOk = false; } }
        let target: string;
        if (cwdOk) {
          target = path.join(cwd, stem + ".ppt.html");
          if (existsSync(target)) target = path.join(cwd, `${stem}-${Date.now()}.ppt.html`);
        } else {
          const dir = path.join(deckIndexDir(ctx), "..", "imports");
          mkdirSync(dir, { recursive: true });
          target = path.join(dir, `${stem}-${randomUUID().slice(0, 8)}.ppt.html`);
        }
        let run: ExportRun;
        try {
          run = await runScript(skill.dir, "import.mjs", [pptxPath, "-o", target, "--json"]);
        } catch (e) {
          return json({ ok: false, error: "failed to start import: " + ((e as Error)?.message || e) }, 500);
        }
        const summary = parseSummary(run.stdout);
        if (run.code === 0) ensureDeckMarkerOnDisk(target);
        try { rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
        if (run.code !== 0) {
          return json({ ok: false, error: (run.stderr || run.stdout || `import exited ${run.code}`).slice(-4000) }, 500);
        }
        const manifest = await indexDeckFile(target, deckIndexDir(ctx));
        const out: Record<string, unknown> = {
          ok: true, path: target, name: rawName, summary,
          manifest: {
            path: manifest.path, bytes: manifest.bytes, mtimeMs: manifest.mtimeMs, slideCount: manifest.slideCount,
            notes: manifest.slides.map((s) => s.notes || ""), textBriefs: manifest.slides.map((s) => s.text || ""),
            narrations: manifest.narrations || [],
          },
        };
        if (body?.returnHtml === true) out.html = readFileSync(target, "utf8");
        return json(out);
      }

      // GET /download/<id>
      if (p[0] === "download" && p.length === 2 && req.method === "GET") {
        const id = String(p[1]);
        if (!ID_RE.test(id)) return json({ ok: false, error: "bad id" }, 400);
        const artifact = artifacts.get(id);
        if (!artifact || !existsSync(artifact.file)) return json({ ok: false, error: "artifact expired or missing; export again" }, 404);
        const buf = await readFileAsync(artifact.file);
        const type = artifact.contentType || artifactContentType(artifact.file, artifact.name);
        const asciiName = String(artifact.name || "download").replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
        return new Response(new Uint8Array(buf), {
          headers: {
            "content-type": type,
            "content-disposition": `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(artifact.name || "download")}`,
            "content-length": String(buf.length),
            "cache-control": "no-store",
          },
        });
      }

      // ---- deck project: one visible *.ppt.html file per project (no hidden directories) ----

      // POST /deck { html? | sourcePath? | sourceUrl?, cwd, name? } -> create <cwd>/<name>.ppt.html and return its path
      if (p[0] === "deck" && p.length === 1 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { html?: unknown; cwd?: unknown; name?: unknown; sourcePath?: unknown; sourceUrl?: unknown };
        let html = typeof body?.html === "string" ? body.html : "";
        const cwd = typeof body?.cwd === "string" ? body.cwd : "";
        if (!cwd || !path.isAbsolute(cwd)) return json({ ok: false, error: "html (or sourcePath/sourceUrl) and an absolute cwd are required" }, 400);
        try { if (!statSync(cwd).isDirectory()) return json({ ok: false, error: "cwd is not a directory" }, 400); } catch { return json({ ok: false, error: "cwd does not exist" }, 400); }
        let sourceName = "";
        if (!html.trim() && (typeof body?.sourcePath === "string" && body.sourcePath.trim() || typeof body?.sourceUrl === "string" && body.sourceUrl.trim())) {
          const resolved = await resolveFileSource({ path: body?.sourcePath, url: body?.sourceUrl, name: body?.name }, { maxBytes: 10 * 1024 * 1024, allowExt: [".html", ".htm"], kind: "text", label: "HTML" });
          if (!resolved.ok) return json({ ok: false, error: (resolved as any).error }, (resolved as any).status);
          html = resolved.value.text;
          sourceName = resolved.value.name || "";
        }
        if (!html.trim()) return json({ ok: false, error: "html (or sourcePath/sourceUrl) and an absolute cwd are required" }, 400);
        const raw = typeof body?.name === "string" && body.name ? body.name : sourceName;
        // Accept "deck", "deck.html" or "deck.ppt.html" and always land on *.ppt.html.
        const bare = raw.replace(/\.ppt\.html$/i, "").replace(/\.html?$/i, "");
        const stem = bare.replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "") || `deck-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}`;
        let file = path.join(cwd, stem + ".ppt.html");
        if (existsSync(file)) file = path.join(cwd, `${stem}-${Date.now()}.ppt.html`);
        writeFileSync(file, withDeckHeader(html));
        return json({ ok: true, path: file });
      }

      // POST /deck/read { path } -> read a project file (path in the body, never in the URL)
      if (p[0] === "deck" && p[1] === "read" && p.length === 2 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { path?: unknown };
        const file = typeof body?.path === "string" ? body.path : "";
        if (!isPptHtml(file)) return json({ ok: false, error: "path must be an absolute *.ppt.html file" }, 400);
        if (!existsSync(file)) return json({ ok: false, error: "not found" }, 404);
        try { ensureDeckAssets(file, ctx); } catch { /* best effort */ }
        return json({ ok: true, path: file, html: readFileSync(file, "utf8"), mtime: statSync(file).mtimeMs });
      }

      // POST /deck/manifest { path } -> lightweight metadata (no HTML payload)
      if (p[0] === "deck" && p[1] === "manifest" && p.length === 2 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { path?: unknown };
        const file = typeof body?.path === "string" ? body.path : "";
        if (!isPptHtml(file)) return json({ ok: false, error: "path must be an absolute *.ppt.html file" }, 400);
        if (!existsSync(file)) return json({ ok: false, error: "not found" }, 404);
        try { ensureDeckAssets(file, ctx); } catch { /* best effort */ }
        const m = await indexDeckFile(file, deckIndexDir(ctx));
        return json({
          ok: true,
          path: m.path,
          bytes: m.bytes,
          mtimeMs: m.mtimeMs,
          slideCount: m.slideCount,
          notes: m.slides.map((s) => s.notes || ""),
          textBriefs: m.slides.map((s) => s.text || ""),
          hidden: slideHiddenFlags(m),
          narrations: m.narrations || m.slides.map((s) => s.narration || null),
          hasVars: m.hasVars,
          indexMs: m.indexMs,
        });
      }

      // POST /deck/slides { path, from?, count?, indices?, lite?, withChrome? } -> slide HTML chunks (byte ranges only)
      if (p[0] === "deck" && p[1] === "slides" && p.length === 2 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { path?: unknown; from?: unknown; count?: unknown; withChrome?: unknown; lite?: unknown; indices?: unknown };
        const file = typeof body?.path === "string" ? body.path : "";
        if (!isPptHtml(file)) return json({ ok: false, error: "path must be an absolute *.ppt.html file" }, 400);
        if (!existsSync(file)) return json({ ok: false, error: "not found" }, 404);
        const m = await indexDeckFile(file, deckIndexDir(ctx));
        const lite = body?.lite === true;
        const varsCache = new Map<string, string>();
        const assets: DeckAsset[] = [];
        let idxs: number[];
        if (Array.isArray(body?.indices)) {
          idxs = [...new Set(body.indices.map((v) => Number(v)).filter((v) => Number.isInteger(v) && v >= 0 && v < m.slideCount))].sort((a, b) => a - b).slice(0, 64);
        } else {
          const fromRaw = Number.isFinite(Number(body?.from)) ? Math.floor(Number(body?.from)) : 0;
          const countRaw = Number.isFinite(Number(body?.count)) ? Math.floor(Number(body?.count)) : 3;
          const from = Math.max(0, Math.min(m.slideCount, fromRaw));
          const count = Math.max(1, Math.min(8, countRaw));
          idxs = Array.from({ length: Math.max(0, Math.min(count, m.slideCount - from)) }, (_, k) => from + k);
        }
        const slides: Array<{ i: number; html: string; notes: string }> = [];
        for (const i of idxs) {
          const sp = m.slides[i];
          let html = readDeckRange(file, sp.start, sp.end).toString("utf8");
          if (lite) {
            html = html.replace(DECK_DATA_URL_RE, "");
          } else {
            html = resolveSlideVars(html, m, varsCache);
            html = splitLargeAssets(html, i, assets);
          }
          slides.push({ i, html, notes: sp.notes || "" });
        }
        const withChrome = body?.withChrome !== false && !lite && !Array.isArray(body?.indices);
        const prefix = withChrome ? readDeckRegion(file, 0, m.prefixEnd, m.varSpans).toString("utf8") : undefined;
        const suffix = withChrome ? readDeckRegion(file, m.suffixStart, m.bytes, m.varSpans).toString("utf8") : undefined;
        return json({
          ok: true, path: file, bytes: m.bytes, mtimeMs: m.mtimeMs, slideCount: m.slideCount,
          slides, ...(assets.length ? { assets } : {}),
          ...(withChrome ? { prefix, suffix } : {}),
        });
      }

      // POST /deck/visual { path, index } -> raw slide HTML + deck <style> css + referenced image-vars css + hash
      if (p[0] === "deck" && p[1] === "visual" && p.length === 2 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { path?: unknown; index?: unknown };
        const file = typeof body?.path === "string" ? body.path : "";
        if (!isPptHtml(file)) return json({ ok: false, error: "path must be an absolute *.ppt.html file" }, 400);
        if (!existsSync(file)) return json({ ok: false, error: "not found" }, 404);
        const m = await indexDeckFile(file, deckIndexDir(ctx));
        const idx = Number(body?.index);
        if (!Number.isInteger(idx) || idx < 0 || idx >= m.slideCount) return json({ ok: false, error: "slide index out of range" }, 400);
        const html = readSlideRaw(file, m, idx);
        const prefix = readDeckRegion(file, 0, m.prefixEnd, m.varSpans).toString("utf8");
        const css = extractDeckCss(prefix);
        const varsCss = collectSlideVarsCss(html, m);
        const hash = slideHtmlHash(html);
        // Seed the history with the current disk content so future conflicts always have a base snapshot.
        try {
          if (!hasRevisionWithHash(ctx, file, idx, hash)) {
            recordRevision(ctx, { deckPath: file, index: idx, kind: "base", hash, localHtml: html });
          }
        } catch { /* history seeding is best-effort */ }
        return json({
          ok: true, path: file, index: idx, slideCount: m.slideCount, mtimeMs: m.mtimeMs,
          hidden: slideHiddenFlags(m),
          html, css, varsCss, hash,
        });
      }

      // POST /deck/slide-raw { path, index } -> raw slide HTML (with var() refs intact)
      if (p[0] === "deck" && p[1] === "slide-raw" && p.length === 2 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { path?: unknown; index?: unknown };
        const file = typeof body?.path === "string" ? body.path : "";
        if (!isPptHtml(file)) return json({ ok: false, error: "path must be an absolute *.ppt.html file" }, 400);
        if (!existsSync(file)) return json({ ok: false, error: "not found" }, 404);
        const m = await indexDeckFile(file, deckIndexDir(ctx));
        const idx = Number(body?.index);
        if (!Number.isInteger(idx) || idx < 0 || idx >= m.slideCount) return json({ ok: false, error: "slide index out of range" }, 400);
        const html = readSlideRaw(file, m, idx);
        return json({ ok: true, index: idx, html, hash: slideHtmlHash(html), slideCount: m.slideCount, mtimeMs: m.mtimeMs });
      }

      // POST /deck/slide { path, index, html, baseHash? } -> replace one slide's byte span (streamed, atomic)
      // When baseHash is provided and no longer matches the current slide, returns 409 conflict and stores a
      // three-way snapshot (base/local/remote) for AI-assisted resolution.
      if (p[0] === "deck" && p[1] === "slide" && p.length === 2 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { path?: unknown; index?: unknown; html?: unknown; baseHash?: unknown };
        const file = typeof body?.path === "string" ? body.path : "";
        if (!isPptHtml(file)) return json({ ok: false, error: "path must be an absolute *.ppt.html file" }, 400);
        if (!existsSync(file)) return json({ ok: false, error: "not found" }, 404);
        const idx = Number(body?.index);
        const html = typeof body?.html === "string" ? body.html : "";
        if (!html.trim()) return json({ ok: false, error: "html is required" }, 400);
        const baseHash = typeof body?.baseHash === "string" && /^[0-9a-f]{16}$/.test(body.baseHash) ? body.baseHash : "";
        const idxDir = deckIndexDir(ctx);
        const m = await indexDeckFile(file, idxDir);
        if (!Number.isInteger(idx) || idx < 0 || idx >= m.slideCount) return json({ ok: false, error: "slide index out of range" }, 400);
        const currentHtml = readSlideRaw(file, m, idx);
        const currentHash = slideHtmlHash(currentHtml);
        let newHash = slideHtmlHash(html);
        if (baseHash && baseHash !== currentHash) {
          const baseHtml = findBaseHtml(ctx, file, idx, baseHash);
          const rec = recordRevision(ctx, {
            deckPath: file, index: idx, kind: "conflict",
            baseHash, localHash: newHash, remoteHash: currentHash,
            ...(baseHtml !== undefined ? { baseHtml } : {}),
            localHtml: html, remoteHtml: currentHtml,
          });
          return json({
            ok: false, error: "conflict", path: file, index: idx, baseHash, currentHash,
            conflictId: rec.id, dir: rec.dir, files: rec.files, patchTool: patchToolPath(),
          }, 409);
        }
        patchDeckSlide(file, m, idx, html);
        await syncDeckFileElements(file, ctx);
        const m2 = await indexDeckFile(file, idxDir);
        let finalHtml = html;
        let finalHash = newHash;
        try {
          finalHtml = readSlideRaw(file, m2, idx);
          finalHash = slideHtmlHash(finalHtml);
        } catch { /* keep pre-sync values */ }
        recordRevision(ctx, {
          deckPath: file, index: idx, kind: "save",
          baseHash: baseHash || currentHash,
          baseHtml: currentHtml,
          localHash: finalHash, hash: finalHash, localHtml: finalHtml,
        });
        return json({ ok: true, path: file, index: idx, hash: finalHash, mtimeMs: m2.mtimeMs, bytes: m2.bytes, slideCount: m2.slideCount });
      }

      // ---- page-level operations (byte-splice + atomic rename; custom elements re-synced) ----

      if (p[0] === "deck" && p[1] === "page" && p.length === 3 && req.method === "POST" && (p[2] === "new" || p[2] === "duplicate" || p[2] === "delete" || p[2] === "visibility")) {
        const op = String(p[2]);
        const body = (await req.json().catch(() => null)) as null | { path?: unknown; index?: unknown; hidden?: unknown };
        const file = typeof body?.path === "string" ? body.path : "";
        if (!isPptHtml(file)) return json({ ok: false, error: "path must be an absolute *.ppt.html file" }, 400);
        if (!existsSync(file)) return json({ ok: false, error: "not found" }, 404);
        const idxDir = deckIndexDir(ctx);
        const m = await indexDeckFile(file, idxDir);
        if (op === "visibility") {
          const idx = Number(body?.index);
          if (!Number.isInteger(idx) || idx < 0 || idx >= m.slideCount) return json({ ok: false, error: "slide index out of range" }, 400);
          const hidden = body?.hidden === true;
          setDeckSlideHidden(file, m, idx, hidden);
          await syncDeckFileElements(file, ctx);
          const m2 = await indexDeckFile(file, idxDir);
          return json({ ok: true, path: file, index: idx, hidden: !!m2.slides[idx]?.hidden, slideCount: m2.slideCount, mtimeMs: m2.mtimeMs, hiddenFlags: slideHiddenFlags(m2) });
        }
        const idx = Number(body?.index);
        if (!Number.isInteger(idx) || idx < 0 || idx >= m.slideCount) return json({ ok: false, error: "slide index out of range" }, 400);
        if (op === "delete") {
          if (m.slideCount <= 1) return json({ ok: false, error: "at least one slide must remain" }, 400);
          deleteDeckSlide(file, m, idx);
          shiftHistoryForPageOp(ctx, file, "delete", idx);
          await syncDeckFileElements(file, ctx);
          const m2 = await indexDeckFile(file, idxDir);
          const nextIndex = Math.min(idx, m2.slideCount - 1);
          return json({
            ok: true, path: file, index: nextIndex, slideCount: m2.slideCount, mtimeMs: m2.mtimeMs,
            bytes: m2.bytes, hiddenFlags: slideHiddenFlags(m2),
            narrations: m2.narrations || [],
          });
        }
        // new / duplicate: insert after `idx`
        let slideHtml = op === "duplicate" ? readSlideRaw(file, m, idx) : BLANK_SLIDE_HTML;
        if (op === "new") {
          // New slides inherit the chrome elements (background/header/footer/page-number) of the source slide.
          try {
            const skill = resolveSkillDir();
            if (skill) {
              const mod = await loadElementsModule(skill.dir);
              const chrome = mod.extractChromeElements(readSlideRaw(file, m, idx));
              if (chrome) slideHtml = mod.insertChromeIntoSkeleton(slideHtml, chrome);
            }
          } catch { /* toolkit without elements support */ }
        }
        insertDeckSlide(file, m, idx, slideHtml);
        shiftHistoryForPageOp(ctx, file, "insert", idx);
        await syncDeckFileElements(file, ctx);
        const m2 = await indexDeckFile(file, idxDir);
        const newIndex = idx + 1;
        const newHtml = readSlideRaw(file, m2, newIndex);
        return json({
          ok: true, path: file, index: newIndex, slideCount: m2.slideCount, mtimeMs: m2.mtimeMs,
          bytes: m2.bytes, hash: slideHtmlHash(newHtml), hiddenFlags: slideHiddenFlags(m2),
          narrations: m2.narrations || [],
        });
      }

      // POST /deck/history/capture -> store client-supplied three-way snapshots (full-html mode conflicts)
      if (p[0] === "deck" && p[1] === "history" && p[2] === "capture" && p.length === 3 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { path?: unknown; index?: unknown; base?: unknown; local?: unknown; remote?: unknown };
        const file = typeof body?.path === "string" ? body.path : "";
        if (!isPptHtml(file)) return json({ ok: false, error: "path must be an absolute *.ppt.html file" }, 400);
        const idx = Number(body?.index);
        if (!Number.isInteger(idx) || idx < 0) return json({ ok: false, error: "index is required" }, 400);
        const localHtml = typeof body?.local === "string" ? body.local : "";
        const remoteHtml = typeof body?.remote === "string" ? body.remote : "";
        if (!localHtml || !remoteHtml) return json({ ok: false, error: "local and remote html are required" }, 400);
        const baseHtml = typeof body?.base === "string" ? body.base : undefined;
        const rec = recordRevision(ctx, {
          deckPath: file, index: idx, kind: "conflict",
          ...(baseHtml !== undefined ? { baseHtml, baseHash: slideHtmlHash(baseHtml) } : {}),
          localHtml, localHash: slideHtmlHash(localHtml),
          remoteHtml, remoteHash: slideHtmlHash(remoteHtml),
        });
        return json({ ok: true, conflictId: rec.id, dir: rec.dir, files: rec.files, patchTool: patchToolPath() });
      }

      // POST /deck/history/restore { path, index, id, baseHash? } -> restore one revision's html into the slide
      if (p[0] === "deck" && p[1] === "history" && p[2] === "restore" && p.length === 3 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { path?: unknown; index?: unknown; id?: unknown; baseHash?: unknown };
        const file = typeof body?.path === "string" ? body.path : "";
        if (!isPptHtml(file)) return json({ ok: false, error: "path must be an absolute *.ppt.html file" }, 400);
        if (!existsSync(file)) return json({ ok: false, error: "not found" }, 404);
        const idx = Number(body?.index);
        if (!Number.isInteger(idx) || idx < 0) return json({ ok: false, error: "index is required" }, 400);
        const id = typeof body?.id === "string" ? body.id : "";
        if (!id) return json({ ok: false, error: "id is required" }, 400);
        const baseHash = typeof body?.baseHash === "string" && /^[0-9a-f]{16}$/.test(body.baseHash) ? body.baseHash : "";
        const rev = getRevision(ctx, file, idx, id);
        if (!rev) return json({ ok: false, error: "revision not found" }, 404);
        const html = String(rev.localHtml || "");
        if (!html.trim()) return json({ ok: false, error: "revision has no restorable html" }, 400);
        const idxDir = deckIndexDir(ctx);
        const m = await indexDeckFile(file, idxDir);
        if (idx >= m.slideCount) return json({ ok: false, error: "slide index out of range" }, 400);
        const currentHtml = readSlideRaw(file, m, idx);
        const currentHash = slideHtmlHash(currentHtml);
        if (baseHash && baseHash !== currentHash) {
          return json({ ok: false, error: "conflict", currentHash, baseHash }, 409);
        }
        patchDeckSlide(file, m, idx, html);
        await syncDeckFileElements(file, ctx);
        const m2 = await indexDeckFile(file, idxDir);
        let restoredHtml = html;
        let newHash = slideHtmlHash(html);
        try { restoredHtml = readSlideRaw(file, m2, idx); newHash = slideHtmlHash(restoredHtml); } catch { /* keep */ }
        recordRevision(ctx, {
          deckPath: file, index: idx, kind: "restore",
          baseHash: baseHash || currentHash, baseHtml: currentHtml,
          localHash: newHash, hash: newHash, localHtml: restoredHtml,
        });
        return json({ ok: true, path: file, index: idx, hash: newHash, restoredFrom: id, mtimeMs: m2.mtimeMs, bytes: m2.bytes, slideCount: m2.slideCount });
      }

      // POST /deck/history { path, index?, limit? } -> list stored revisions (newest first)
      if (p[0] === "deck" && p[1] === "history" && p.length === 2 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { path?: unknown; index?: unknown; limit?: unknown };
        const file = typeof body?.path === "string" ? body.path : "";
        if (!isPptHtml(file)) return json({ ok: false, error: "path must be an absolute *.ppt.html file" }, 400);
        const idxRaw = body?.index;
        const idx = idxRaw === undefined || idxRaw === null || idxRaw === "" ? undefined : Number(idxRaw);
        if (idx !== undefined && (!Number.isInteger(idx) || idx < 0)) return json({ ok: false, error: "invalid index" }, 400);
        const limit = Number.isFinite(Number(body?.limit)) ? Number(body.limit) : 200;
        return json({ ok: true, entries: listHistory(ctx, file, idx as number | undefined, limit) });
      }

      // POST /deck/asset { path, index, hash } -> one split inline data URL for a slide (on demand)
      if (p[0] === "deck" && p[1] === "asset" && p.length === 2 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { path?: unknown; index?: unknown; hash?: unknown };
        const file = typeof body?.path === "string" ? body.path : "";
        if (!isPptHtml(file)) return json({ ok: false, error: "path must be an absolute *.ppt.html file" }, 400);
        if (!existsSync(file)) return json({ ok: false, error: "not found" }, 404);
        const idx = Number(body?.index);
        const hash = typeof body?.hash === "string" && /^[0-9a-f]{16}$/.test(body.hash) ? body.hash : "";
        if (!hash) return json({ ok: false, error: "hash is required" }, 400);
        const m = await indexDeckFile(file, deckIndexDir(ctx));
        if (!Number.isInteger(idx) || idx < 0 || idx >= m.slideCount) return json({ ok: false, error: "slide index out of range" }, 400);
        const sp = m.slides[idx];
        const html = resolveSlideVars(readDeckRange(file, sp.start, sp.end).toString("utf8"), m, new Map());
        let found: string | null = null;
        for (const u of html.match(DECK_DATA_URL_RE) || []) {
          if (u.length < DECK_ASSET_SPLIT_MIN) continue;
          if (createHash("sha1").update(u).digest("hex").slice(0, 16) === hash) { found = u; break; }
        }
        if (!found) return json({ ok: false, error: "asset not found" }, 404);
        return json({ ok: true, hash, dataUrl: found });
      }

      // POST /deck/narration { path, narration } -> write per-slide text/duration/subtitle into <ppt-narration>
      if (p[0] === "deck" && p[1] === "narration" && p.length === 2 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { path?: unknown; narration?: unknown };
        const file = typeof body?.path === "string" ? body.path : "";
        if (!isPptHtml(file)) return json({ ok: false, error: "path must be an absolute *.ppt.html file" }, 400);
        if (!existsSync(file)) return json({ ok: false, error: "not found" }, 404);
        if (!body?.narration || typeof body.narration !== "object") return json({ ok: false, error: "narration object is required" }, 400);
        const skill = resolveSkillDir();
        if (!skill) return json({ ok: false, error: "ppt-deck toolkit not found" }, 503);
        let mod: any;
        try { mod = await loadElementsModule(skill.dir); } catch (e) { return json({ ok: false, error: (e as Error)?.message || String(e) }, 503); }
        const idxDir = deckIndexDir(ctx);
        const m = await indexDeckFile(file, idxDir);
        const clean = sanitizeNarrationInput(body.narration);
        const raw = readFileSync(file, "utf8");
        const updates: any[] = (clean.slides || []).map((s: any, i: number) => ({
          index: i,
          text: s.text || "",
          duration: s.durationMs > 0 ? s.durationMs : null,
          subtitle: s.subtitle ? s.subtitle : null,
        }));
        const res = mod.applyNarrationUpdates(raw, updates, { filePath: file });
        if (res?.changed) atomicWriteText(file, String(res.html));
        const m2 = await indexDeckFile(file, idxDir);
        return json({ ok: true, path: file, mtimeMs: m2.mtimeMs, narrations: m2.narrations || [] });
      }

      // POST /deck/recording { path, op: "attach"|"clear"|"use-tts", index, ... }
      // Per-slide narration source element <ppt-narration source=... src=...>: attach saved clip,
      // clear/use-tts restore TTS; replaced audio files go to the OS trash (shared refs kept).
      if (p[0] === "deck" && p[1] === "recording" && p.length === 2 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as any;
        const file = typeof body?.path === "string" ? body.path : "";
        if (!isPptHtml(file)) return json({ ok: false, error: "path must be an absolute *.ppt.html file" }, 400);
        if (!existsSync(file)) return json({ ok: false, error: "not found" }, 404);
        const skill = resolveSkillDir();
        if (!skill) return json({ ok: false, error: "ppt-deck toolkit not found" }, 503);
        let mod: any;
        try { mod = await loadElementsModule(skill.dir); } catch (e) { return json({ ok: false, error: (e as Error)?.message || String(e) }, 503); }
        const idxDir = deckIndexDir(ctx);
        const m = await indexDeckFile(file, idxDir);
        const index = Number(body?.index);
        if (!Number.isInteger(index) || index < 0 || index >= m.slideCount) return json({ ok: false, error: "slide index out of range" }, 400);
        const op = String(body?.op || "");
        try { ensureDeckAssets(file, ctx); } catch { /* best effort */ }
        const raw = readFileSync(file, "utf8");
        const prevRecs: any[] = typeof mod.readNarrationElements === "function" ? mod.readNarrationElements(raw) : (m.narrations || []);
        const prev = prevRecs[index] || null;
        const applyOp = (elemsOp: any): string => {
          const res = mod.applyElementsOp(raw, elemsOp, { filePath: file });
          return String(res?.html || raw);
        };
        let nextHtml = raw;
        let extra: Record<string, unknown> = {};
        if (op === "attach") {
          let srcName = String(body?.name || "");
          let buf: Buffer;
          let srcMime = String(body?.mime || "").split(";")[0].trim().toLowerCase();
          if (typeof body?.sourcePath === "string" && body.sourcePath.trim() || typeof body?.sourceUrl === "string" && body.sourceUrl.trim()) {
            const resolved = await resolveFileSource({ path: body?.sourcePath, url: body?.sourceUrl, name: body?.name }, { maxBytes: MAX_RECORDING_BYTES, allowExt: Object.keys(AUDIO_MIME), kind: "binary", label: "音频" });
            if (!resolved.ok) return json({ ok: false, error: (resolved as any).error }, (resolved as any).status);
            buf = resolved.value.buf;
            srcName = resolved.value.name || srcName;
          } else {
            buf = typeof body?.base64 === "string" ? Buffer.from(body.base64, "base64") : Buffer.alloc(0);
            if (!buf.length) return json({ ok: false, error: "base64 audio is required" }, 400);
            if (buf.length > MAX_RECORDING_BYTES) return json({ ok: false, error: `audio must be under ${Math.round(MAX_RECORDING_BYTES / 1024 / 1024)}MB` }, 400);
          }
          const source = body?.source === "record" ? "record" : "upload";
          let ext = path.extname(srcName).toLowerCase();
          const mime = srcMime;
          if (!AUDIO_MIME[ext]) {
            const byMime = Object.entries(AUDIO_MIME).find(([, v]) => v === mime)?.[0];
            if (byMime) ext = byMime;
          }
          if (!AUDIO_MIME[ext]) return json({ ok: false, error: `unsupported audio type ${ext || mime}` }, 400);
          const dir = ensureDeckAssetsDir(file);
          const hash = createHash("sha1").update(buf).digest("hex").slice(0, 16);
          const fname = `narration-${hash}${ext}`;
          const abs = path.join(dir, fname);
          const existed = existsSync(abs);
          if (!existed) writeFileSync(abs, buf);
          const durationMs = Number(body?.durationMs);
          const rel = `${path.basename(dir)}/${fname}`;
          nextHtml = applyOp({
            op: "narration", index, source, src: rel,
            ...(Number.isFinite(durationMs) && durationMs > 0 ? { "audio-duration": Math.round(durationMs) } : {}),
            mime: AUDIO_MIME[ext],
            recorded: new Date().toISOString(),
          });
          extra = { rel, deduped: existed };
        } else if (op === "clear" || op === "use-tts") {
          // Keep the slide's narration text/timing/subtitle; only restore the TTS source.
          nextHtml = applyOp({
            op: "narration", index, source: "tts",
            src: null, "audio-duration": null, mime: null, recorded: null,
          });
        } else {
          return json({ ok: false, error: "unsupported op" }, 400);
        }
        if (nextHtml !== raw) atomicWriteText(file, nextHtml);
        const newRel = typeof extra.rel === "string" ? extra.rel : "";
        if (prev?.src && prev.src !== newRel && !nextHtml.includes(String(prev.src))) {
          await trashDeckAudio(file, String(prev.src), nextHtml);
        }
        const m2 = await indexDeckFile(file, idxDir);
        return json({
          ok: true, path: file, index,
          ...extra,
          narrations: m2.narrations || [],
          mtimeMs: m2.mtimeMs, bytes: m2.bytes, slideCount: m2.slideCount,
        });
      }

      // POST /deck/audio-export { deckPath, index, src? | text? + tts?, outDir? } -> save one page's narration audio
      // server-side (outDir) or register a downloadable artifact (no outDir).
      if (p[0] === "deck" && p[1] === "audio-export" && p.length === 2 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | {
          deckPath?: unknown; index?: unknown; src?: unknown; text?: unknown; tts?: Record<string, unknown>; outDir?: unknown;
        };
        const deckPath = typeof body?.deckPath === "string" ? body.deckPath : "";
        if (!isPptHtml(deckPath) || !existsSync(deckPath)) return json({ ok: false, error: "valid deckPath is required" }, 400);
        const outDirPick = resolveOutDir(body?.outDir);
        if (outDirPick.error) return json({ ok: false, error: outDirPick.error }, 400);
        const index = Number(body?.index);
        let buf: Buffer;
        let ext = ".mp3";
        const src = typeof body?.src === "string" ? body.src.trim() : "";
        if (src) {
          const abs = audioFileOf(deckPath, src);
          if (!abs || !existsSync(abs)) return json({ ok: false, error: "audio file not found" }, 404);
          buf = await readFileAsync(abs);
          ext = path.extname(abs).toLowerCase() || ".mp3";
        } else {
          const text = typeof body?.text === "string" ? body.text.trim() : "";
          if (!text) return json({ ok: false, error: "src or text is required" }, 400);
          const rawTts = body?.tts && typeof body.tts === "object" ? body.tts as Record<string, unknown> : {};
          const spoken = text.replace(/\[\[\s*pause[^\]]*\]\]/gi, "").trim();
          if (!spoken) return json({ ok: false, error: "text is required" }, 400);
          const cache = await writeTtsCache(ctx, deckPath, spoken, {
            ...(rawTts.engine != null ? { engine: rawTts.engine } : {}),
            ...(typeof rawTts.voice === "string" ? { voice: rawTts.voice } : {}),
            ...(typeof rawTts.localVoice === "string" ? { localVoice: rawTts.localVoice } : {}),
            ...(typeof rawTts.provider === "string" ? { provider: rawTts.provider } : {}),
            ...(typeof rawTts.rate === "string" ? { rate: rawTts.rate } : {}),
          });
          if (!cache.ok || !cache.buffer) return json({ ok: false, error: cache.error || "TTS failed" }, cache.status || 502);
          buf = cache.buffer;
          ext = cache.ext || ".mp3";
        }
        const stem = path.basename(deckPath).replace(/\.ppt\.html$/i, "");
        const name = `${stem}-slide-${Number.isInteger(index) ? index + 1 : "audio"}${ext}`;
        if (!outDirPick.dir) {
          const tmp = path.join(os.tmpdir(), `aiti-ppt-audio-${randomUUID().replace(/-/g, "").slice(0, 12)}${ext}`);
          writeFileSync(tmp, buf);
          const artifact = registerArtifact(tmp, name, AUDIO_MIME[ext]);
          return json({ ok: true, ...artifact, inline: true });
        }
        const outPath = path.join(outDirPick.dir, name);
        writeFileSync(outPath, buf);
        return json({ ok: true, path: outPath, name, size: buf.length, saved: true });
      }

      // PUT /deck { path, html, baseMtimeMs? } -> save a project file (optimistic mtime lock for auto-save)
      if (p[0] === "deck" && p.length === 1 && req.method === "PUT") {
        const body = (await req.json().catch(() => null)) as null | { path?: unknown; html?: unknown; baseMtimeMs?: unknown };
        const file = typeof body?.path === "string" ? body.path : "";
        const html = typeof body?.html === "string" ? body.html : "";
        if (!isPptHtml(file)) return json({ ok: false, error: "path must be an absolute *.ppt.html file" }, 400);
        if (!html.trim()) return json({ ok: false, error: "html is required" }, 400);
        if (body?.baseMtimeMs !== undefined && body?.baseMtimeMs !== null) {
          const base = Number(body.baseMtimeMs);
          let curMtime = 0;
          try { curMtime = statSync(file).mtimeMs; } catch { curMtime = 0; }
          if (!Number.isFinite(base) || Math.abs(curMtime - base) > 0.5) {
            return json({ ok: false, error: "conflict", mtimeMs: curMtime }, 409);
          }
        }
        const nextHtml = await syncDeckHtmlElements(withDeckHeader(html), file);
        writeFileSync(file, nextHtml);
        try { ensureDeckAssets(file, ctx); } catch { /* best effort */ }
        const next = statSync(file);
        return json({ ok: true, path: file, mtime: next.mtimeMs, mtimeMs: next.mtimeMs, bytes: next.size });
      }

      // POST /deck/watch-token { path } -> opaque token for the SSE URL
      if (p[0] === "deck" && p[1] === "watch-token" && p.length === 2 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { path?: unknown };
        const file = typeof body?.path === "string" ? body.path : "";
        if (!isPptHtml(file)) return json({ ok: false, error: "path must be an absolute *.ppt.html file" }, 400);
        if (!existsSync(file)) return json({ ok: false, error: "not found" }, 404);
        const token = randomUUID();
        watchTokens.set(token, { path: file, createdAt: Date.now() });
        for (const [k, v] of watchTokens) if (Date.now() - v.createdAt > WATCH_TOKEN_TTL_MS) watchTokens.delete(k);
        return json({ ok: true, token });
      }

      // GET /deck/events?token=... -> SSE: push the deck whenever the file changes (fs.watch)
      if (p[0] === "deck" && p[1] === "events" && p.length === 2 && req.method === "GET") {
        const entry = watchTokens.get(String(ctx.searchParams.get("token") || ""));
        if (!entry || !existsSync(entry.path)) return json({ ok: false, error: "watch token expired" }, 404);
        return fileWatchResponse(entry.path, deckIndexDir(ctx));
      }

      // ---- narration media + rendering helpers ----

      // GET /voices -> available TTS voices for the narration settings popup
      if (p[0] === "voices" && p.length === 1 && req.method === "GET") {
        const tts = ctx.services?.get?.("aiti-ai-speek.tts") as any;
        if (!tts) return json({ ok: false, error: "aiti-ai-speek.tts is not available" }, 503);
        try {
          if (typeof tts.edgeVoices === "function") {
            const r = await tts.edgeVoices();
            const list = (Array.isArray(r?.voices) ? r.voices : [])
              .map((v: any) => ({ id: String(v?.id || ""), label: String(v?.label || v?.id || ""), sample: v?.sample ? String(v.sample) : "" }))
              .filter((v: any) => v.id);
            return json({ ok: true, engine: "edge", voices: list });
          }
          if (typeof tts.voices === "function") {
            const r = await tts.voices();
            const list = (Array.isArray(r?.voices) ? r.voices : [])
              .map((v: any) => ({ id: String(v?.id || ""), label: String(v?.label || v?.id || "") }))
              .filter((v: any) => v.id);
            return json({ ok: true, engine: "local", voices: list });
          }
        } catch (e) {
          return json({ ok: false, error: "voices probe failed: " + ((e as Error)?.message || e) }, 502);
        }
        return json({ ok: true, voices: [] });
      }

      // POST /tts { text, engine? ("auto"|"edge"|"local"), voice?, localVoice?, provider?, rate? }
      // -> audio bytes; x-tts-engine reports which backend actually produced it.
      if (p[0] === "tts" && p.length === 1 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | {
          text?: unknown; engine?: unknown; voice?: unknown; localVoice?: unknown; provider?: unknown; rate?: unknown; deckPath?: unknown;
        };
        const deckPath = typeof body?.deckPath === "string" ? body.deckPath : "";
        const text = typeof body?.text === "string" ? body.text.trim() : "";
        if (deckPath && text && isPptHtml(deckPath) && existsSync(deckPath)) {
          const opts = { engine: body?.engine, voice: body?.voice, localVoice: body?.localVoice, provider: body?.provider, rate: body?.rate };
          const cached = await writeTtsCache(ctx, deckPath, text, opts);
          if (!cached.ok) return json({ ok: false, error: cached.error }, cached.status || 502);
          return new Response(new Uint8Array(cached.buffer), {
            headers: {
              "content-type": cached.mime || "audio/mpeg",
              "cache-control": "no-store",
              "x-tts-engine": cached.engine || "",
              "x-tts-rel": cached.rel || "",
              "x-tts-reused": cached.reused ? "1" : "0",
            },
          });
        }
        const r = await synthesizeSpeech(ctx, body || {});
        if (!r.ok) return json({ ok: false, error: r.error }, r.status);
        return new Response(new Uint8Array(r.buffer), {
          headers: {
            "content-type": r.contentType,
            "cache-control": "no-store",
            "x-tts-engine": r.engine,
          },
        });
      }

      // POST /narration/ai { slides:[{index,current,title,paragraphs,bullets,tables,notes}] }
      // -> AI-rewritten spoken narration (tables summarized, not read cell by cell)
      if (p[0] === "narration" && p[1] === "ai" && p.length === 2 && req.method === "POST") {
        const invoke = (ctx as any).invokeAI;
        if (typeof invoke !== "function") return json({ ok: false, error: "host AI 通道不可用（invokeAI 未提供）" }, 503);
        const body = (await req.json().catch(() => null)) as null | { slides?: unknown };
        const rawSlides = Array.isArray(body?.slides) ? (body!.slides as any[]).slice(0, 40) : [];
        if (!rawSlides.length) return json({ ok: false, error: "slides is required" }, 400);
        const clip = (v: unknown, n: number) => String(v ?? "").slice(0, n);
        const slides = rawSlides.map((s: any, i: number) => ({
          index: Number.isFinite(Number(s?.index)) ? Number(s.index) : i + 1,
          current: clip(s?.current, 2000),
          title: clip(s?.title, 400),
          paragraphs: (Array.isArray(s?.paragraphs) ? s.paragraphs : []).slice(0, 20).map((x: unknown) => clip(x, 600)),
          bullets: (Array.isArray(s?.bullets) ? s.bullets : []).slice(0, 30).map((x: unknown) => clip(x, 600)),
          tables: (Array.isArray(s?.tables) ? s.tables : []).slice(0, 5).map((t: any) =>
            (Array.isArray(t) ? t : []).slice(0, 15).map((row: any) =>
              (Array.isArray(row) ? row : []).slice(0, 12).map((c: unknown) => clip(c, 240)))),
          notes: clip(s?.notes, 1200),
        }));
        const system = [
          "你是演示文稿的演说词编辑，把每页的页面内容（标题、段落、要点、表格、演讲者备注）改写成可直接朗读的演讲解说词。",
          "要求：",
          "1. 语言与原页面/原解说词一致（中文页面用中文，英文页面用英文）。",
          "2. 口语化、自然、像真人在演讲；每页 1–3 句，约 40–180 字（英文按 20–90 words），按信息量调整。",
          "3. 遇到表格时不要逐格朗读或罗列单元格，要用一句顺畅的话归纳表格表达的结论、趋势或对比（例如“对比下来，A 更…，B 更…”）。",
          "4. 保留关键数字、专有名词和页面里的事实，不要编造未出现的信息。",
          "5. current 非空时视为用户原稿：保留原意和关键信息，润色、顺句、去除机械感；current 为空时依据 title/paragraphs/bullets/tables/notes 起草。",
          "6. 不要输出标题、页码、编号、Markdown、列表或任何解释；只返回严格 JSON。",
          '返回格式：{"slides":[{"index":1,"text":"..."}]}；index 必须与输入 slides[].index 一致，且每个输入页恰好返回一条。',
        ].join("\n");
        const parseAiNarration = (rawText: string) => {
          const raw = String(rawText || "").trim();
          const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
          let parsed: any = null;
          try { parsed = JSON.parse(cleaned); } catch {
            const m = cleaned.match(/\{[\s\S]*\}/);
            if (m) { try { parsed = JSON.parse(m[0]); } catch { /* fall through */ } }
          }
          const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.slides) ? parsed.slides : [];
          return list
            .map((it: any) => ({ index: Number(it?.index), text: typeof it?.text === "string" ? it.text.trim() : "" }))
            .filter((it: any) => Number.isFinite(it.index) && it.index > 0 && it.text);
        };
        // The core invokeAI default can pick a plan-scoped model that cannot serve
        // one-shot completions; use the host model picker's default + ok models as retry candidates.
        let candidates: Array<{ provider?: string; modelId?: string }> = [];
        try {
          const mr = await fetch(apiBase(req) + "/api/models", {
            method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(5000),
          });
          const md: any = await mr.json().catch(() => null);
          const addCand = (provider: unknown, modelId: unknown) => {
            if (typeof provider !== "string" || !provider || typeof modelId !== "string" || !modelId) return;
            if (/combo/i.test(provider)) return;
            if (candidates.some((c) => c.provider === provider && c.modelId === modelId)) return;
            candidates.push({ provider, modelId });
          };
          if (md?.defaultModel) addCand(md.defaultModel.provider, md.defaultModel.modelId);
          for (const m of Array.isArray(md?.modelList) ? md.modelList : []) {
            if (candidates.length >= 8) break;
            if (m?.avail !== "ok") continue;
            addCand(m.provider, m.id);
          }
        } catch { /* fall back to invokeAI default */ }
        if (!candidates.length) candidates = [{}];
        let chosen: { r: any; out: any[] } | null = null;
        let lastErr = "";
        for (const cand of candidates.slice(0, 5)) {
          let timer: any = null;
          try {
            const r: any = await Promise.race([
              Promise.resolve().then(() => invoke({
                ...(cand.provider ? { provider: cand.provider, modelId: cand.modelId } : {}),
                system,
                messages: [{ role: "user", content: JSON.stringify({ slides }, null, 2) }],
                maxTokens: Math.min(4000, 400 + slides.length * 300),
                temperature: 0.6,
                reasoning: "off",
                caller: "aiti-ppt/narration-ai",
              })),
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("AI 请求超时（30s）")), 30_000);
              }),
            ]);
            const raw = String(r?.text || "").trim();
            const out = parseAiNarration(raw);
            if (out.length) { chosen = { r, out }; break; }
            lastErr = raw ? "AI 返回格式无法解析：" + raw.slice(0, 160) : `模型 ${cand.provider || "default"}/${cand.modelId || ""} 返回空内容`;
          } catch (e) {
            lastErr = (e as Error)?.message || String(e);
          } finally {
            if (timer) clearTimeout(timer);
          }
        }
        if (!chosen) return json({ ok: false, error: "AI 优化失败：" + (lastErr || "没有可用模型") }, 502);
        return json({ ok: true, slides: chosen.out, provider: chosen.r?.provider || null, model: chosen.r?.model || null });
      }

      // POST /asr { deckPath, rel, language? } -> { text } (aiti-ai-input.asr)
      if (p[0] === "asr" && p.length === 1 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { deckPath?: unknown; rel?: unknown; language?: unknown };
        const file = audioFileOf(String(body?.deckPath || ""), String(body?.rel || ""));
        if (!file || !existsSync(file)) return json({ ok: false, error: "audio not found" }, 404);
        const asr = ctx.services?.get?.("aiti-ai-input.asr") as any;
        if (!asr || typeof asr.transcribe !== "function") return json({ ok: false, error: "aiti-ai-input.asr is not available" }, 503);
        const bytes = readFileSync(file);
        const r = await asr.transcribe({ audio: new Uint8Array(bytes), filename: path.basename(file), mime: AUDIO_MIME[path.extname(file).toLowerCase()] || "audio/mpeg", ...(typeof body?.language === "string" ? { language: body.language } : {}) });
        if (!r || !r.ok) return json({ ok: false, error: (r && r.error) || "ASR failed", provider: r?.provider }, 502);
        return json({ ok: true, text: r.text, provider: r.provider, label: r.label });
      }

      // POST /video { deckPath } -> render MP4 through Video Studio
      if (p[0] === "video" && p.length === 1 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { deckPath?: unknown; outDir?: unknown; sessionId?: unknown };
        const deckPath = typeof body?.deckPath === "string" ? body.deckPath : "";
        if (!isPptHtml(deckPath) || !existsSync(deckPath)) return json({ ok: false, error: "valid deckPath is required" }, 400);
        const outDirPick = resolveOutDir(body?.outDir);
        if (outDirPick.error) return json({ ok: false, error: outDirPick.error }, 400);
        const skill = resolveSkillDir();
        if (!skill) return json({ ok: false, error: "ppt-deck toolkit not found" }, 503);
        const stem = path.basename(deckPath).replace(/\.ppt\.html$/i, "");
        const videoPath = outDirPick.dir ? path.join(outDirPick.dir, stem + ".mp4") : deckPath.replace(/\.ppt\.html$/i, ".mp4");
        const vsApi = apiBase(req) + "/api/extensions/aiti-video-studio";
        // video.mjs syncs elements and reads per-slide <ppt-narration> (recorded audio wins;
        // missing narration text is auto-drafted from slide content for TTS).
        let run: ExportRun = { code: -1, stdout: "", stderr: "" };
        let summary: any = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          run = await runScript(skill.dir, "video.mjs", [deckPath, "--out", videoPath, "--vs-api", vsApi, "--json"], 1_200_000, bodySessionId(body));
          summary = parseSummary(run.stdout);
          if (run.code === 0) break;
          if (!/tts produced no audio/i.test(run.stderr || run.stdout)) break;
        }
        if (run.code !== 0) return json({ ok: false, error: (run.stderr || run.stdout).slice(-4000), summary }, 500);
        if (summary && typeof summary === "object" && "deck" in summary) summary.deck = deckPath;
        const artifact = registerArtifact(videoPath, path.basename(videoPath), ARTIFACT_MIME[".mp4"]);
        return json({ ok: true, video: videoPath, summary, id: artifact.id, name: artifact.name, size: artifact.size, downloadUrl: artifact.downloadUrl });
      }

      // POST /export-pdf { deckPath, mode? ("formatted"|"image"), outDir? } -> write <stem>.pdf next to the deck or into outDir
      if (p[0] === "export-pdf" && p.length === 1 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { deckPath?: unknown; mode?: unknown; outDir?: unknown; sessionId?: unknown };
        const deckPath = typeof body?.deckPath === "string" ? body.deckPath : "";
        if (!isPptHtml(deckPath) || !existsSync(deckPath)) return json({ ok: false, error: "valid deckPath is required" }, 400);
        const outDirPick = resolveOutDir(body?.outDir);
        if (outDirPick.error) return json({ ok: false, error: outDirPick.error }, 400);
        const mode = body?.mode === "image" ? "image" : "formatted";
        const skill = resolveSkillDir();
        if (!skill) return json({ ok: false, error: "ppt-deck toolkit not found" }, 503);
        if (!depVersion(skill.dir, "playwright")) return json({ ok: false, error: `playwright dependency missing in ${skill.dir}; run npm install there` }, 503);
        const stem = path.basename(deckPath).replace(/\.ppt\.html$/i, "");
        const outPath = outDirPick.dir ? path.join(outDirPick.dir, stem + ".pdf") : deckPath.replace(/\.ppt\.html$/i, ".pdf");
        let run: ExportRun;
        try {
          run = await runScript(skill.dir, "export-pdf.mjs", [deckPath, "-o", outPath, "--mode", mode, "--json"], 900_000, bodySessionId(body));
        } catch (e) {
          return json({ ok: false, error: "failed to start PDF export: " + ((e as Error)?.message || e) }, 500);
        }
        const summary = parseSummary(run.stdout);
        if (run.code !== 0) return json({ ok: false, error: (run.stderr || run.stdout || `pdf export exited ${run.code}`).slice(-4000), summary }, 500);
        const artifact = registerArtifact(outPath, path.basename(outPath), ARTIFACT_MIME[".pdf"]);
        return json({ ok: true, path: outPath, output: outPath, mode, size: statSync(outPath).size, summary, id: artifact.id, name: artifact.name, downloadUrl: artifact.downloadUrl });
      }

      // POST /publish { deckPath, target, deploy?, repo?, voice?: boolean, tts?: {...}, outDir?: string, player?: string, playerAccent?: string, playerTheme?: string }
      // -> static site (+ optional push/deploy). voice=true (default) synthesizes missing
      // narration audio into the deck assets so the published site carries its own speech;
      // voice=false builds a silent site (no audio copied, player speech disabled).
      if (p[0] === "publish" && p.length === 1 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | {
          deckPath?: unknown; target?: unknown; deploy?: unknown; repo?: unknown; voice?: unknown; tts?: unknown; outDir?: unknown;
          player?: unknown; playerAccent?: unknown; playerTheme?: unknown; playerConfig?: unknown;
          inlineAssets?: unknown; sessionId?: unknown; browser?: unknown;
        };
        const deckPath = typeof body?.deckPath === "string" ? body.deckPath : "";
        if (!isPptHtml(deckPath) || !existsSync(deckPath)) return json({ ok: false, error: "valid deckPath is required" }, 400);
        const skill = resolveSkillDir();
        if (!skill) return json({ ok: false, error: "ppt-deck toolkit not found" }, 503);
        const target = body?.target === "github-pages" || body?.target === "edgeone" ? body.target : "local";
        const outDirPick = resolveOutDir(body?.outDir);
        if (outDirPick.error) return json({ ok: false, error: outDirPick.error }, 400);
        const withVoice = body?.voice !== false;
        const rawTts = body?.tts && typeof body.tts === "object" ? body.tts as Record<string, unknown> : {};
        const ttsOpts = {
          ...(rawTts.engine != null ? { engine: rawTts.engine } : {}),
          ...(typeof rawTts.voice === "string" ? { voice: rawTts.voice } : {}),
          ...(typeof rawTts.localVoice === "string" ? { localVoice: rawTts.localVoice } : {}),
          ...(typeof rawTts.provider === "string" ? { provider: rawTts.provider } : {}),
          ...(typeof rawTts.rate === "string" ? { rate: rawTts.rate } : {}),
        };
        const deckDir = path.dirname(deckPath);
        const stem = path.basename(deckPath).replace(/\.ppt\.html$/i, "");
        const outDir = path.join(outDirPick.dir || deckDir, `publish-${stem}`);
        let runDeck = deckPath;
        let tempDeck = "";
        let tempPlayerSpec = "";
        let generated = 0, reused = 0;
        const failed: number[] = [];
        const warnings: string[] = [];
        if (!withVoice) {
          // publish.mjs handles --no-voice itself; nothing to synthesize.
        } else {
          try {
            const narMod = await import(pathToFileURL(path.join(skill.dir, "scripts", "narration.mjs")).href) as any;
            const elemsMod = await loadElementsModule(skill.dir);
            const rawHtml = readFileSync(deckPath, "utf8");
            const syncedHtml = typeof elemsMod.syncDeckElements === "function"
              ? String(elemsMod.syncDeckElements(rawHtml, { filePath: deckPath }).html)
              : rawHtml;
            const m0 = await indexDeckFile(deckPath, deckIndexDir(ctx));
            const slideCount = m0.slideCount;
            const hiddenFlags = m0.slides.map((s) => !!s.hidden);
            const narrations: any[] = typeof elemsMod.readNarrationElements === "function" ? elemsMod.readNarrationElements(syncedHtml) : [];
            const autoSlides: any[] = typeof narMod.autoNarrationSlides === "function" ? narMod.autoNarrationSlides(syncedHtml) : [];
            const stripPauses = (v: unknown): string => typeof narMod.stripPauses === "function"
              ? String(narMod.stripPauses(String(v || "")))
              : String(v || "").replace(/\[\[\s*pause[^\]]*\]\]/gi, "");
            const updates: any[] = [];
            let ttsUnavailable = false;
            for (let i = 0; i < slideCount; i++) {
              if (hiddenFlags[i]) continue;
              const rec = narrations[i];
              let missingRecording = false;
              if (rec && rec.src && (rec.source === "record" || rec.source === "upload")) {
                const audioAbs = audioFileOf(deckPath, String(rec.src));
                if (audioAbs && existsSync(audioAbs)) { reused++; continue; }
                missingRecording = true;
                warnings.push(`第 ${i + 1} 页录音文件不存在，已回退 TTS`);
              }
              const text = String((missingRecording ? (rec?.text || autoSlides[i]?.text) : (rec ? rec.text : autoSlides[i]?.text)) || "").trim();
              if (!text) continue;
              const base: Record<string, unknown> = {
                index: i, source: "tts", text,
                ...(rec?.duration ? { duration: rec.duration } : {}),
                ...(rec?.subtitle ? { subtitle: rec.subtitle } : {}),
              };
              const spoken = stripPauses(text);
              if (!spoken) continue;
              if (!ttsUnavailable) {
                const cache = await writeTtsCache(ctx, deckPath, spoken, ttsOpts);
                if (cache.ok) {
                  if (cache.reused) reused++; else generated++;
                  updates.push({ ...base, src: cache.rel, ...(cache.mime ? { mime: cache.mime } : {}), recorded: null, "audio-duration": null });
                  continue;
                }
                failed.push(i + 1);
                if (cache.status === 503 || /not available/i.test(String(cache.error || ""))) {
                  warnings.push("TTS 服务不可用，站点语音未生成（播放时回退浏览器朗读）");
                  ttsUnavailable = true;
                }
              }
              // TTS unavailable/failed: keep the text element so players can fall back to browser speech.
              updates.push({ ...base, src: null, mime: null, recorded: null, "audio-duration": null });
            }
            if (updates.length && typeof elemsMod.applyNarrationUpdates === "function") {
              const res = elemsMod.applyNarrationUpdates(syncedHtml, updates, { filePath: deckPath });
              const nextHtml = String(res?.html || syncedHtml);
              if (nextHtml !== rawHtml) {
                tempDeck = path.join(deckDir, `.${stem}.${randomUUID().slice(0, 8)}.site.ppt.html`);
                writeFileSync(tempDeck, nextHtml);
                runDeck = tempDeck;
              }
            }
          } catch (e) {
            warnings.push("语音生成失败：" + String((e as Error)?.message || e));
          }
        }
        const runArgs = [runDeck, "--out", outDir, "--target", target];
        if (typeof body?.player === "string" && body.player.trim()) {
          const pid = body.player.trim();
          const custom = readCustomPlayers(ctx).find((x) => x.id === pid);
          if (custom) {
            tempPlayerSpec = path.join(os.tmpdir(), `aiti-ppt-player-${randomUUID()}.json`);
            writeFileSync(tempPlayerSpec, JSON.stringify({ ...custom, id: pid }));
            runArgs.push("--player-spec", "@" + tempPlayerSpec);
          } else {
            runArgs.push("--player", pid);
          }
        }
        if (typeof body?.playerAccent === "string" && /^#[0-9a-fA-F]{3,8}$/.test(body.playerAccent.trim())) runArgs.push("--player-accent", body.playerAccent.trim());
        if (typeof body?.playerTheme === "string" && body.playerTheme.trim()) runArgs.push("--player-theme", body.playerTheme.trim());
        if (body?.playerConfig && typeof body.playerConfig === "object" && !Array.isArray(body.playerConfig)) runArgs.push("--player-config", JSON.stringify(body.playerConfig));
        if (!withVoice) runArgs.push("--no-voice");
        if (body?.inlineAssets === true) runArgs.push("--inline-assets");
        if (body?.deploy) {
          if (target === "github-pages") {
            let repo = typeof body?.repo === "string" ? body.repo : "";
            if (!repo) {
              try { repo = execFileSync("git", ["-C", deckDir, "remote", "get-url", "origin"], { encoding: "utf8" }).trim(); } catch { /* no remote */ }
            }
            if (!repo) return json({ ok: false, error: "no git remote origin; pass repo explicitly" }, 400);
            runArgs.push("--push", "--repo", repo);
          } else if (target === "edgeone") runArgs.push("--deploy");
        }
        try {
          const run = await runScript(skill.dir, "publish.mjs", runArgs, 900_000, bodySessionId(body));
          if (run.code !== 0) return json({ ok: false, error: (run.stderr || run.stdout).slice(-4000) }, 500);
          if (runDeck !== deckPath) {
            try {
              const mf = path.join(outDir, "manifest.json");
              const m = JSON.parse(readFileSync(mf, "utf8"));
              m.source = deckPath;
              writeFileSync(mf, JSON.stringify(m, null, 2));
            } catch { /* best effort */ }
          }
          const out = [...warnings];
          if (failed.length) out.push(`语音生成失败：第 ${failed.join("、")} 页`);
          prunePublishedSites();
          const siteToken = randomUUID().replace(/-/g, "").slice(0, 20);
          publishedSites.set(siteToken, { dir: outDir, createdAt: Date.now() });
          let zipMeta: ReturnType<typeof registerArtifact> | null = null;
          if (body?.browser === true) {
            const zipPath = path.join(os.tmpdir(), `aiti-ppt-site-${randomUUID().replace(/-/g, "").slice(0, 12)}.zip`);
            await writeZipFromDir(outDir, zipPath);
            zipMeta = registerArtifact(zipPath, `publish-${stem}.zip`, ARTIFACT_MIME[".zip"]);
          }
          return json({
            ok: true, dir: outDir, target, deployed: !!body?.deploy, siteToken,
            ...(withVoice ? { voice: { generated, reused, failed } } : {}),
            ...(out.length ? { warnings: out } : {}),
            ...(zipMeta ? { zip: zipMeta, id: zipMeta.id, downloadUrl: zipMeta.downloadUrl } : {}),
            log: run.stdout.slice(-4000),
          });
        } finally {
          if (tempDeck) { try { rmSync(tempDeck, { force: true }); } catch { /* ignore */ } }
          if (tempPlayerSpec) { try { rmSync(tempPlayerSpec, { force: true }); } catch { /* ignore */ } }
        }
      }

      // ---- workspace / deck library (mirrors Video Studio's workspace list) ----

      const wsFile = path.join(String((ctx as any).stateDir || (ctx as any).configDir || os.tmpdir()), "workspaces.json");
      const readWs = (): string[] => {
        try { const a = JSON.parse(readFileSync(wsFile, "utf8")); return Array.isArray(a) ? a.filter((x) => typeof x === "string") : []; } catch { return []; }
      };
      const writeWs = (a: string[]) => {
        try { mkdirSync(path.dirname(wsFile), { recursive: true }); writeFileSync(wsFile, JSON.stringify([...new Set(a)].slice(0, 20), null, 2)); } catch { /* best effort */ }
      };

      // POST /workspaces/list { current? } -> remembered workspaces (current first)
      if (p[0] === "workspaces" && p[1] === "list" && p.length === 2 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { current?: unknown };
        const current = typeof body?.current === "string" && path.isAbsolute(body.current) ? body.current : "";
        const dirs = [...new Set([...(current ? [current] : []), ...readWs()])].filter((d) => { try { return statSync(d).isDirectory(); } catch { return false; } });
        return json({ ok: true, dirs });
      }

      // POST /workspaces { dir } -> remember a workspace
      if (p[0] === "workspaces" && p.length === 1 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { dir?: unknown };
        const dir = typeof body?.dir === "string" ? body.dir : "";
        if (!dir || !path.isAbsolute(dir)) return json({ ok: false, error: "absolute dir required" }, 400);
        try { if (!statSync(dir).isDirectory()) return json({ ok: false, error: "not a directory" }, 400); } catch { return json({ ok: false, error: "dir does not exist" }, 400); }
        const next = [dir, ...readWs().filter((d) => d !== dir)];
        writeWs(next);
        return json({ ok: true, dirs: next });
      }

      // POST /workspaces/remove { dir }
      if (p[0] === "workspaces" && p[1] === "remove" && p.length === 2 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { dir?: unknown };
        const dir = typeof body?.dir === "string" ? body.dir : "";
        const next = readWs().filter((d) => d !== dir);
        writeWs(next);
        return json({ ok: true, dirs: next });
      }

      // POST /library { dir } -> *.ppt.html files under a workspace
      if (p[0] === "library" && p.length === 1 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { dir?: unknown };
        const dir = typeof body?.dir === "string" ? body.dir : "";
        if (!dir || !path.isAbsolute(dir)) return json({ ok: false, error: "absolute dir required" }, 400);
        try { if (!statSync(dir).isDirectory()) return json({ ok: false, error: "not a directory" }, 400); } catch { return json({ ok: false, error: "dir does not exist" }, 400); }
        return json({ ok: true, dir, decks: await listDecks(dir, deckIndexDir(ctx)) });
      }

      // GET /capabilities -> what this machine can actually do right now
      if (p[0] === "capabilities" && p.length === 1 && req.method === "GET") {
        const which = (bin: string) => { try { execFileSync("which", [bin], { stdio: ["ignore", "ignore", "ignore"] }); return true; } catch { return false; } };
        let videoStudio = false;
        try {
          // cli-info is the authoritative "Video Studio can render" probe: it answers fast
          // (health runs environment detection and can exceed any short capability timeout).
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 5000);
          try {
            const r = await fetch(apiBase(req) + "/api/extensions/aiti-video-studio/cli-info", { signal: ctrl.signal, cache: "no-store" });
            const d = (await r.json().catch(() => null)) as { ok?: boolean; available?: boolean } | null;
            videoStudio = !!(r.ok && d && d.ok && d.available);
          } finally {
            clearTimeout(timer);
          }
        } catch { /* not running / not installed / older extension without cli-info */ }
        const skill = resolveSkillDir();
        // Chromium is ready only when a system/custom/Playwright browser is actually installed;
        // downloads are user-triggered from the session environment browser dialog.
        const chrome = await chromiumReady(skill);
        return json({
          ok: true,
          toolkit: !!skill,
          tts: !!ctx.services?.get?.("aiti-ai-speek.tts"),
          asr: !!ctx.services?.get?.("aiti-ai-input.asr"),
          chrome,
          ffmpeg: which("ffmpeg"),
          videoStudio,
          edgeone: which("edgeone"),
          gh: which("gh"),
        });
      }

      // POST /export-batch { deckPaths, outDir? } -> export every deck to <deck>.pptx (or outDir/<stem>.pptx)
      if (p[0] === "export-batch" && p.length === 1 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { deckPaths?: unknown; outDir?: unknown; sessionId?: unknown; browser?: unknown };
        const deckPaths = Array.isArray(body?.deckPaths) ? body.deckPaths.map(String).filter((d) => isPptHtml(d)) : [];
        if (!deckPaths.length) return json({ ok: false, error: "deckPaths required" }, 400);
        const outDirPick = resolveOutDir(body?.outDir);
        if (outDirPick.error) return json({ ok: false, error: outDirPick.error }, 400);
        const skill = resolveSkillDir();
        if (!skill) return json({ ok: false, error: "ppt-deck toolkit not found" }, 503);
        const results = [];
        for (const deckPath of deckPaths.slice(0, 50)) {
          if (!existsSync(deckPath)) { results.push({ path: deckPath, ok: false, error: "not found" }); continue; }
          const stem = path.basename(deckPath).replace(/\.ppt\.html$/i, "");
          const outPath = outDirPick.dir ? path.join(outDirPick.dir, stem + ".pptx") : deckPath.replace(/\.ppt\.html$/i, ".pptx");
          const run = await runScript(skill.dir, "export.mjs", [deckPath, "-o", outPath, "--json"], 900_000, bodySessionId(body));
          results.push({ path: deckPath, ok: run.code === 0, output: outPath, summary: parseSummary(run.stdout), error: run.code === 0 ? undefined : (run.stderr || run.stdout).slice(-800) });
        }
        let zipMeta: ReturnType<typeof registerArtifact> | null = null;
        if (body?.browser === true) {
          const files = results.filter((r) => r.ok && r.output && existsSync(r.output)).map((r) => ({ file: r.output, name: path.basename(r.output) }));
          if (files.length) {
            const zipPath = path.join(os.tmpdir(), `aiti-ppt-batch-${randomUUID().replace(/-/g, "").slice(0, 12)}.zip`);
            await writeZipFromFiles(files, zipPath);
            zipMeta = registerArtifact(zipPath, `aiti-ppt-batch-${new Date().toISOString().slice(0, 10)}.zip`, ARTIFACT_MIME[".zip"]);
          }
        }
        return json({ ok: results.every((r) => r.ok), results, ...(zipMeta ? { zip: zipMeta, id: zipMeta.id, downloadUrl: zipMeta.downloadUrl } : {}) });
      }

      // GET /site/<token>/<rel...> -> serve a published static site (index.html + assets)
      if (p[0] === "site" && p.length >= 3 && req.method === "GET") {
        prunePublishedSites();
        const token = String(p[1] || "");
        const site = publishedSites.get(token);
        if (!site || !existsSync(site.dir)) return json({ ok: false, error: "site not found or expired" }, 404);
        const rel = p.slice(2).map((seg) => {
          const raw = String(seg || "");
          try { return decodeURIComponent(raw); } catch { return raw; }
        }).join("/");
        const root = path.resolve(site.dir);
        const abs = path.resolve(root, rel);
        if (abs !== root && !abs.startsWith(root + path.sep)) return json({ ok: false, error: "forbidden" }, 403);
        try {
          if (!statSync(abs).isFile()) return json({ ok: false, error: "not found" }, 404);
          const ext = path.extname(abs).toLowerCase();
          const buf = readFileSync(abs);
          const headers: Record<string, string> = {
            "content-type": SITE_MIME[ext] || "application/octet-stream",
            "cache-control": "no-store",
            "accept-ranges": "bytes",
          };
          let body: Buffer = buf;
          let status = 200;
          const range = req.headers.get("range");
          const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
          if (m) {
            const size = buf.length;
            let start = m[1] ? Number(m[1]) : NaN;
            let end = m[2] ? Number(m[2]) : NaN;
            if (!Number.isFinite(start) && Number.isFinite(end)) { start = Math.max(0, size - end); end = size - 1; }
            if (!Number.isFinite(start)) start = 0;
            if (!Number.isFinite(end) || end >= size) end = size - 1;
            if (start > end || start >= size) return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
            body = buf.subarray(start, end + 1);
            status = 206;
            headers["content-range"] = `bytes ${start}-${end}/${size}`;
          }
          headers["content-length"] = String(body.length);
          return new Response(new Uint8Array(body), { status, headers });
        } catch {
          return json({ ok: false, error: "not found" }, 404);
        }
      }

      return json({ ok: false, error: "not found" }, 404);
    },
  },
};
