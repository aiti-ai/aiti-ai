/**
 * aiti-quickstart · built-in demo projects (five-in-a-row / extension showcase).
 *
 * Click flow: find first, release only what is missing.
 *   - documents dir: AITI_DEMO_ROOT override → win32 Documents (OneDrive fallback)
 *     → darwin Documents → linux XDG user-dirs → <home>/Documents
 *   - manifest + zips: built by the docs CI into https://aiti.pw/demos/
 *     (manifest.json + one zip per demo, sha256 pinned). Downloads race through
 *     the local `justget` CLI when present, then fall back to plain fetch.
 *   - extraction: yauzl with zip-slip guards; staging dir + rename so an existing
 *     folder is never overwritten (find-or-create semantics).
 */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { createWriteStream } from "node:fs";
import { basename, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { whichBin } from "@aiti-ai/ext-shared/exec-async";
import type { ExtApiCtx } from "./types.ts";
import { appendHistory } from "./clone.ts";

const require_ = createRequire(import.meta.url);

const DEFAULT_BASE = "https://aiti.pw/demos";
const DEFAULT_MIRROR = "https://www-gh.aiti.pw/demos";
const DOCS_PAGE = "https://aiti.pw/guide/demo-projects.html";
export const DEMO_ROOT_NAME = "aiti-projects";
/** Ids shipped by this release; used for the offline find-first path. */
export const DEFAULT_DEMO_IDS = ["gomoku-vue-demo", "aiti-extension-demo"];

/** Bytes/entries caps for extraction (our zips are a few hundred KB). */
const MAX_EXTRACT_BYTES = 256 * 1024 * 1024;
const MAX_ENTRIES = 5000;
const MANIFEST_TIMEOUT_MS = 25_000;
const DOWNLOAD_TIMEOUT_MS = 180_000;

export interface DemoManifestItem {
  id: string;
  name?: string;
  file: string;
  size?: number;
  sha256: string;
  version?: string;
}

export interface DemoManifest {
  schema: number;
  generatedAt?: string;
  source?: { commit?: string; dirty?: boolean };
  demos: DemoManifestItem[];
}

export interface DemoItemState {
  id: string;
  name: string;
  dir: string;
  path: string;
  /** blocked = a newer release exists but the folder has local changes (force replaces it). */
  state: "created" | "existing" | "updated" | "blocked";
  version?: string;
  /** Version the manifest offers (present when an update exists). */
  availableVersion?: string;
  /** Why an update was not applied: local edits, or the folder was not released by us. */
  blockedReason?: "modified" | "unowned";
}

export interface DemoStatus {
  ok: boolean;
  root: string;
  documents: string;
  items: Array<{ id: string; name: string; dir: string; path: string; exists: boolean; version?: string }>;
  docsUrl: string;
}

class DemoError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

function expandHome(value: string, home: string): string {
  if (value === "~") return home;
  if (/^~[\\/]/.test(value)) return join(home, value.slice(2));
  return value;
}

function readTextFile(file: string): string | null {
  try { return fs.readFileSync(file, "utf8"); } catch { return null; }
}

/** Documents directory per OS (pure enough to unit-test with injected platform/env/home). */
export function documentsDir(opts: {
  platform?: NodeJS.Platform;
  home?: string;
  env?: NodeJS.ProcessEnv;
  readText?: (path: string) => string | null;
  exists?: (path: string) => boolean;
} = {}): string {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const readText = opts.readText ?? readTextFile;
  const exists = opts.exists ?? fs.existsSync;

  const override = String(env.AITI_DEMO_ROOT || "").trim();
  if (override) return resolve(expandHome(override, home));

  if (platform === "win32") {
    const homeDocs = join(home, "Documents");
    const oneDrive = String(env.OneDrive || "").trim();
    if (oneDrive) {
      const oneDriveDocs = join(oneDrive, "Documents");
      if (exists(oneDriveDocs)) return oneDriveDocs;
    }
    return homeDocs;
  }
  if (platform === "darwin") return join(home, "Documents");

  // Linux and other unixes: respect a localized XDG documents dir.
  const configHome = String(env.XDG_CONFIG_HOME || "").trim() || join(home, ".config");
  const text = readText(join(configHome, "user-dirs.dirs"));
  if (text) {
    const match = text.match(/^\s*XDG_DOCUMENTS_DIR\s*=\s*"([^"]*)"/m);
    if (match?.[1]) {
      const value = match[1].replace(/^\$HOME/, home);
      if (value.startsWith("/")) return value;
    }
  }
  return join(home, "Documents");
}

/** Root that holds both demos: <documents>/aiti-projects (AITI_DEMO_ROOT wins). */
export function demoRoot(opts: Parameters<typeof documentsDir>[0] = {}): string {
  const env = opts.env ?? process.env;
  const override = String(env.AITI_DEMO_ROOT || "").trim();
  if (override) return resolve(expandHome(override, opts.home ?? homedir()));
  return join(documentsDir(opts), DEMO_ROOT_NAME);
}

interface SourceConfig { base?: string; mirror?: string }

/** Optional per-instance override: <configDir>/demo-source.json { base, mirror }. */
function readSourceConfig(configDir: string): SourceConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(join(configDir, "demo-source.json"), "utf8")) as SourceConfig;
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

function baseUrl(env: NodeJS.ProcessEnv, cfg: SourceConfig = {}): string {
  return String(env.AITI_DEMOS_BASE || cfg.base || DEFAULT_BASE).replace(/\/+$/, "");
}

function mirrorUrl(env: NodeJS.ProcessEnv, cfg: SourceConfig = {}): string {
  return String(env.AITI_DEMOS_MIRROR || cfg.mirror || DEFAULT_MIRROR).replace(/\/+$/, "");
}

function safeDirName(id: string): string {
  const name = id.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^\.+/, "");
  if (!name) throw new DemoError("非法的 demo id", 500);
  return name;
}

function safeZipFile(file: string): string {
  const name = String(file || "");
  if (!name || name !== basename(name) || !/^[A-Za-z0-9._-]+\.zip$/.test(name)) {
    throw new DemoError(`manifest 里的 zip 文件名非法：${file}`, 502);
  }
  return name;
}

async function fetchJson(url: string, timeoutMs: number): Promise<unknown> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: "application/json", "cache-control": "no-cache" },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.json();
}

async function loadManifest(env: NodeJS.ProcessEnv, cfg: SourceConfig, timeoutMs = MANIFEST_TIMEOUT_MS): Promise<{ manifest: DemoManifest; base: string }> {
  const sources = [baseUrl(env, cfg), mirrorUrl(env, cfg)].filter((v, i, all) => v && all.indexOf(v) === i);
  const errors: string[] = [];
  for (const base of sources) {
    const url = `${base}/manifest.json?t=${Date.now()}`;
    try {
      const raw = (await fetchJson(url, timeoutMs)) as DemoManifest;
      if (!raw || raw.schema !== 1 || !Array.isArray(raw.demos) || raw.demos.length === 0) {
        throw new Error("manifest schema mismatch");
      }
      const demos = raw.demos.filter((item): item is DemoManifestItem =>
        item && typeof item.id === "string" && typeof item.sha256 === "string" && typeof item.file === "string");
      if (!demos.length) throw new Error("manifest has no usable demo entries");
      for (const item of demos) safeZipFile(item.file);
      return { manifest: { ...raw, demos }, base };
    } catch (e) {
      errors.push(`${url}: ${String((e as Error)?.message ?? e)}`);
    }
  }
  throw new DemoError(`无法获取 demo 清单（${errors.join(" | ")}）`, 502);
}

/* ── downloads (justget first, plain fetch fallback) ── */

function findJustget(): { cmd: string; pre: string[] } | null {
  const explicit = String(process.env.JUSTGET_BIN || "").trim();
  const candidates = [
    explicit,
    join(homedir(), "workspace", "justget", "dist", "cli.js"),
    join(homedir(), "workspace", "justget", "justget.mjs"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return candidate.endsWith(".js") || candidate.endsWith(".mjs")
          ? { cmd: process.execPath, pre: [candidate] }
          : { cmd: candidate, pre: [] };
      }
    } catch { /* keep looking */ }
  }
  const onPath = whichBin("justget");
  return onPath ? { cmd: onPath, pre: [] } : null;
}

function runProcess(cmd: string, args: string[], timeoutMs: number): Promise<{ code: number | null; tail: string }> {
  return new Promise((done) => {
    const child = spawn(cmd, args, { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let tail = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      done({ code, tail });
    };
    timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      finish(null);
    }, timeoutMs);
    timer.unref?.();
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => { tail = (tail + chunk).slice(-1500); });
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code));
  });
}

function sha256File(file: string): string {
  const hash = createHash("sha256");
  hash.update(fs.readFileSync(file));
  return hash.digest("hex");
}

async function fetchToFile(url: string, dest: string): Promise<void> {
  const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS), redirect: "follow" });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  await fsp.mkdir(join(dest, ".."), { recursive: true });
  const handle = await fsp.open(dest, "w");
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      await handle.write(chunk);
    }
  } finally {
    await handle.close();
  }
}

/** Download one demo zip into the cache (sha256 verified), race through justget when available. */
async function ensureZip(item: DemoManifestItem, base: string, mirror: string, cacheDir: string): Promise<string> {
  const sha = String(item.sha256 || "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new DemoError(`manifest 缺少合法的 sha256（${item.id}）`, 502);
  const file = join(cacheDir, `${safeDirName(item.id)}-${sha.slice(0, 12)}.zip`);
  if (fs.existsSync(file) && sha256File(file) === sha) return file;

  await fsp.mkdir(cacheDir, { recursive: true });
  const tmp = `${file}.part-${process.pid}-${Date.now()}`;
  const zipName = safeZipFile(item.file);
  const primary = `${base}/${zipName}`;
  const mirrorZip = `${mirror}/${zipName}`;
  const errors: string[] = [];

  const justget = findJustget();
  if (justget) {
    const args = [...justget.pre, primary, "-o", tmp, "-q", "--timeout", String(DOWNLOAD_TIMEOUT_MS), "--connect-timeout", "10000"];
    if (mirror && mirror !== base) args.push("-m", mirrorZip);
    args.push("--checksum", sha, "--checksum-algo", "sha256");
    const run = await runProcess(justget.cmd, args, DOWNLOAD_TIMEOUT_MS + 20_000);
    if (run.code === 0 && fs.existsSync(tmp) && sha256File(tmp) === sha) {
      fs.renameSync(tmp, file);
      return file;
    }
    errors.push(`justget exit=${run.code ?? "timeout"}${run.tail ? ` (${run.tail.trim().split(/\r?\n/).pop()})` : ""}`);
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }

  for (const url of [primary, mirrorZip].filter((v, i, all) => v && all.indexOf(v) === i)) {
    try {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      await fetchToFile(url, tmp);
      if (sha256File(tmp) !== sha) throw new Error("sha256 mismatch");
      fs.renameSync(tmp, file);
      return file;
    } catch (e) {
      errors.push(`${url}: ${String((e as Error)?.message ?? e)}`);
    }
  }
  await fsp.rm(tmp, { force: true }).catch(() => {});
  throw new DemoError(`下载失败（${item.id}）：${errors.join(" | ")}`, 502);
}

/* ── zip extraction (yauzl, zip-slip guarded) ── */

export function sanitizeZipPath(raw: string): string[] | null {
  const p = String(raw || "").replace(/\\/g, "/");
  if (p.startsWith("/") || /^[A-Za-z]:/.test(p)) return null;
  const parts = p.split("/").filter(Boolean);
  if (!parts.length) return null;
  if (parts.some((s) => s === "." || s === "..")) return null;
  if (parts.some((s) => /^[A-Za-z]:$/.test(s))) return null;
  return parts;
}

function isJunkPath(parts: string[]): boolean {
  if (parts[0] === "__MACOSX") return true;
  const last = parts[parts.length - 1];
  return last === ".DS_Store" || last.startsWith("._");
}

function zipEntryIsDir(entry: { fileName?: unknown; externalFileAttributes?: unknown }): boolean {
  const name = String(entry.fileName ?? "");
  if (name.endsWith("/")) return true;
  const attrs = Number(entry.externalFileAttributes ?? 0);
  if (!Number.isFinite(attrs) || attrs === 0) return false;
  if (((attrs >>> 16) & 0o170000) === 0o040000) return true;
  if ((attrs & 0x10) !== 0) return true;
  return false;
}

function zipEntryIsSymlink(entry: { externalFileAttributes?: unknown }): boolean {
  const attrs = Number(entry.externalFileAttributes ?? 0);
  return Number.isFinite(attrs) && ((attrs >>> 16) & 0o170000) === 0o120000;
}

async function extractZip(file: string, dest: string): Promise<{ entries: number; bytes: number }> {
  const yauzl = require_("yauzl");
  return new Promise((resolvePromise, reject) => {
    yauzl.open(file, { lazyEntries: true, autoClose: true, decodeStrings: true }, (err: Error | null, zip: any) => {
      if (err || !zip) return reject(new DemoError("zip 打开失败（文件损坏？）", 502));
      let failed = false;
      let entries = 0;
      let bytes = 0;
      const fail = (e: unknown) => {
        if (failed) return;
        failed = true;
        if (e instanceof DemoError) return reject(e);
        const msg = String((e as Error)?.message ?? e);
        if (/invalid (relative|absolute) path/i.test(msg)) return reject(new DemoError("zip 含非法路径（拒绝解压）", 502));
        console.error("[aiti-quickstart] demo zip extract failed:", msg);
        reject(new DemoError("zip 解压失败", 502));
      };
      zip.on("error", fail);
      zip.on("end", () => { if (!failed) resolvePromise({ entries, bytes }); });
      zip.on("entry", (entry: any) => {
        if (failed) return;
        entries += 1;
        if (entries > MAX_ENTRIES) return fail(new DemoError("zip 条目过多（拒绝解压）", 502));
        const raw = String(entry.fileName);
        const parts = sanitizeZipPath(raw);
        if (!parts) return fail(new DemoError(`zip 含非法路径（拒绝解压）：${raw}`, 502));
        if (isJunkPath(parts)) return zip.readEntry();
        if (zipEntryIsDir(entry) || zipEntryIsSymlink(entry)) return zip.readEntry();
        const target = join(dest, ...parts);
        bytes += Number(entry.uncompressedSize ?? 0);
        if (bytes > MAX_EXTRACT_BYTES) return fail(new DemoError("zip 解压内容超过上限（疑似 zip bomb）", 502));
        zip.openReadStream(entry, (e: Error | null, rs: NodeJS.ReadableStream | null) => {
          if (failed) return;
          if (e || !rs) return fail(e ?? new Error(`zip 条目读取失败：${raw}`));
          fsp.mkdir(join(dest, ...parts.slice(0, -1)), { recursive: true }).then(() => {
            if (failed) return;
            const ws = createWriteStream(target);
            rs.on("error", fail);
            ws.on("error", (we: NodeJS.ErrnoException) => {
              if (we.code === "EISDIR") return fail(new DemoError(`zip 内路径冲突：${raw}`, 502));
              fail(we);
            });
            ws.on("finish", () => { if (!failed) zip.readEntry(); });
            rs.pipe(ws);
          }).catch(fail);
        });
      });
      zip.readEntry();
    });
  });
}

/* ── state + release ── */

interface StoredManifest {
  schema: number;
  updatedAt?: number;
  demos: Record<string, {
    version?: string;
    sha256: string;
    dir: string;
    releasedAt: number;
    source?: string;
    /** Content hash of the released tree: equal afterwards means the user did not edit it. */
    tree?: string;
  }>;
}

function readStored(root: string): StoredManifest {
  try {
    const raw = JSON.parse(fs.readFileSync(join(root, ".aiti-demo.json"), "utf8")) as StoredManifest;
    if (raw && raw.schema === 1 && raw.demos && typeof raw.demos === "object") return raw;
  } catch { /* first run / damaged file */ }
  return { schema: 1, demos: {} };
}

function writeStored(root: string, data: StoredManifest): void {
  try {
    fs.mkdirSync(root, { recursive: true });
    const file = join(root, ".aiti-demo.json");
    const tmp = `${file}.tmp-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify({ ...data, updatedAt: Date.now() }, null, 2), "utf8");
    fs.renameSync(tmp, file);
  } catch { /* best-effort */ }
}

function demoItems(manifest: DemoManifest): Array<{ id: string; name: string; dir: string; version?: string }> {
  return manifest.demos.map((item) => ({
    id: item.id,
    name: item.name || item.id,
    dir: safeDirName(item.id),
    version: item.version,
  }));
}

/** Find-only status (no network): which demo folders already exist. */
export function demoStatus(ctx: ExtApiCtx): DemoStatus {
  const root = demoRoot();
  const stored = readStored(root);
  const documents = documentsDir();
  // Known ids without a manifest: use the ids from a previous release, else the defaults.
  const known = Object.keys(stored.demos).length
    ? Object.keys(stored.demos)
    : ["gomoku-vue-demo", "aiti-extension-demo"];
  const items = known.map((id) => {
    const dir = safeDirName(id);
    const path = join(root, dir);
    return {
      id,
      name: id,
      dir,
      path,
      exists: fs.existsSync(path),
      ...(stored.demos[id]?.version ? { version: stored.demos[id].version } : {}),
    };
  });
  return { ok: true, root, documents, items, docsUrl: DOCS_PAGE };
}

/**
 * Generated root READMEs. Two files (English + Chinese), never merged.
 * The marker carries a version so an outdated generated README is refreshed,
 * while a file the user edited (marker stripped) is left untouched.
 */
export const README_VERSION = 2;
const README_MARKER = `<!-- aiti-projects-readme:${README_VERSION} -->`;

const README_EN = `${README_MARKER}
# aiti-projects · built-in demo projects

Released by aiti-agent quickstart step 6. Full guide: <https://aiti.pw/guide/demo-projects.html>
中文说明见 [README.zh-CN.md](./README.zh-CN.md).

## 1. gomoku-vue-demo — aiti-devtools

A 15×15 gomoku board built with Vue 3 + Vite, with aiti-devtools injected into the page. Play black (first) or white (second) — switch at the bottom — and the page computer answers automatically. You can also hand the brief on the right to an AI (crosshair Inspect in the page corner) and let it play on your behalf.

\`\`\`bash
cd gomoku-vue-demo
npm install
npm run dev        # open the printed address (default http://localhost:5173)
\`\`\`

- Requires Node.js 20+ and a running aiti-agent workbench (default \`http://127.0.0.1:30141\`); point it elsewhere with \`AITI_AI_URL=http://127.0.0.1:<port> npm run dev\`.
- Start the dev server before opening a workbench session: at boot it registers this page's MCP endpoint with the installed agents.
- The page ships English, 简体中文, 繁體中文 and 한국어.

## 2. aiti-extension-demo — aiti-ai extensions

The extension showcase: two extensions in one package — \`demo\` (full-slot self-check + capability matrix + feature flags) and \`demo-lazy\` (on-demand loading).

\`\`\`bash
# production instance
cp -r aiti-extension-demo ~/.pi/web/extensions/
# dev instance, when applicable
cp -r aiti-extension-demo ~/.pi/web-dev/extensions/
\`\`\`

After reloading (or \`POST /api/extensions/reload\`) the Extensions panel lists Demo and Lazy; click ⚛️ for the self-check panel and its capability matrix. The folder name does not matter (identity comes from the \`piWeb\` manifest); do not install the same package from the extension manager as well.

## Updating

Clicking step 6 again checks for updates: demo folders you did not touch are replaced with the latest version (the previous copy stays next to it as \`.prev-<name>\`); locally modified folders are left alone.
`;

const README_ZH = `${README_MARKER}
# aiti-projects · 内置 demo 项目

由 aiti-agent 的「快速上手」第 6 项释放。完整说明：<https://aiti.pw/guide/demo-projects.html>
English version: [README.md](./README.md).

## 1. gomoku-vue-demo —— aiti-devtools

Vue 3 + Vite 写的 15×15 五子棋，页面里注入了 aiti-devtools 调试器。你执黑先手或执白后手（页面下方切换），页面电脑执另一色自动应手；也可以把右侧「给 AI 的说明」用页面角落的准星（Inspect）选中发给 AI，让 AI 代表你和页面对弈。

\`\`\`bash
cd gomoku-vue-demo
npm install
npm run dev        # 打开终端里显示的地址（默认 http://localhost:5173）
\`\`\`

- 需要 Node.js 20+，并先启动 aiti-agent 工作台（默认 \`http://127.0.0.1:30141\`）；工作台在别的端口时用 \`AITI_AI_URL=http://127.0.0.1:<端口> npm run dev\`。
- 先起 dev server，再在工作台开新会话：它启动时会把本页的 MCP 端点注册给已安装的 agent。
- 界面支持中/英/繁/韩四种语言。

## 2. aiti-extension-demo —— aiti-ai 扩展体系

扩展样板间：一个包两个扩展 —— \`demo\`（全插槽自检 + 能力矩阵 + feature 开关）与 \`demo-lazy\`（按需加载）。

\`\`\`bash
# 生产实例
cp -r aiti-extension-demo ~/.pi/web/extensions/
# 开发实例（如使用）
cp -r aiti-extension-demo ~/.pi/web-dev/extensions/
\`\`\`

刷新工作台（或 \`POST /api/extensions/reload\`）后，左侧「扩展」面板应出现 Demo / Lazy 两个条目；点 ⚛️ 打开自检面板，其中的「能力矩阵」逐项列出覆盖的扩展点。目录名任意（扩展身份来自 \`package.json\` 的 \`piWeb\` manifest）；不要再从扩展管理器装同一个包，避免同 id 双副本。

## 更新

再次点击第 6 项即检查更新：你未改动过的 demo 目录会被替换为最新版本（旧目录留在同级 \`.prev-<name>\`）；改动过的目录不会被触碰。
`;

/** Write the two generated READMEs when missing, or refresh ours when the marker is outdated. */
function writeRootReadmes(root: string): void {
  for (const [file, content] of [["README.md", README_EN], ["README.zh-CN.md", README_ZH]] as const) {
    const target = join(root, file);
    try {
      let existing: string | null = null;
      try { existing = fs.readFileSync(target, "utf8"); } catch { existing = null; }
      if (existing === null) { fs.writeFileSync(target, content, "utf8"); continue; }
      const marker = existing.match(/^<!-- aiti-projects-readme:(\d+) -->/);
      if (marker) {
        if (Number(marker[1]) < README_VERSION) fs.writeFileSync(target, content, "utf8");
        continue;
      }
      // Legacy release (before markers existed): our generated file starts with this heading.
      if (/^# aiti-projects[ ·]/.test(existing) && existing.includes("aiti-agent")) {
        fs.writeFileSync(target, content, "utf8");
        continue;
      }
      // Anything else is a user-owned file: never touch.
    } catch { /* best-effort */ }
  }
}

/** Content hash of a released tree (relpath + file hash); null when too large to hash. */
function treeHash(dir: string, limit = 4000): string | null {
  const hash = createHash("sha256");
  let count = 0;
  const walk = (current: string): boolean => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return true; }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const abs = join(current, entry.name);
      const rel = abs.slice(dir.length + 1).replace(/\\/g, "/");
      if (entry.isDirectory()) {
        hash.update(`d:${rel}\0`);
        if (!walk(abs)) return false;
      } else if (entry.isFile()) {
        count += 1;
        if (count > limit) return false;
        hash.update(`f:${rel}\0`);
        try { hash.update(createHash("sha256").update(fs.readFileSync(abs)).digest("hex")); } catch { return true; }
      }
    }
    return true;
  };
  return walk(dir) ? hash.digest("hex") : null;
}

export interface ReleaseResult {
  ok: boolean;
  root: string;
  documents: string;
  items: DemoItemState[];
  manifest?: { base: string; generatedAt?: string };
  docsUrl: string;
}

/** Tree hash of a zip's contents (used to recognize folders released before tree hashes existed). */
async function treeHashOfZip(zipFile: string): Promise<string | null> {
  const tmp = join(tmpdir(), `aiti-demo-tree-${process.pid}-${Date.now()}`);
  try {
    fs.mkdirSync(tmp, { recursive: true });
    await extractZip(zipFile, tmp);
    const top = fs.readdirSync(tmp).filter((name) => !name.startsWith("."));
    if (top.length !== 1) return null;
    return treeHash(join(tmp, top[0]));
  } catch {
    return null;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export interface ReleaseOptions {
  /** Force-replace these ids even when the folder has local changes (default: none). */
  force?: string[];
}

/** Find or release: existing folders are reused, untouched ones upgraded, edited ones blocked. */
export async function releaseDemos(ctx: ExtApiCtx, options: ReleaseOptions = {}): Promise<ReleaseResult> {
  const forceAll = (options.force ?? []).includes("*");
  // Fix: `typeof id !== "*"` was always true (typeof never returns "*"), so the wildcard
  // leaked into forceIds; compare the value instead.
  const forceIds = new Set((options.force ?? []).filter((id) => id !== "*"));
  const env = process.env;
  const root = demoRoot();
  const documents = documentsDir();
  try {
    fs.mkdirSync(root, { recursive: true });
  } catch (e) {
    throw new DemoError(`无法创建目录 ${root}：${(e as Error).message}`, 400);
  }

  const stored = readStored(root);
  const cacheDir = join(ctx.cacheDir ?? join(ctx.configDir, "cache"), "demos");
  const sourceConfig = readSourceConfig(ctx.configDir);
  const mirror = mirrorUrl(env, sourceConfig);

  // Offline-friendly fast path: everything is already on disk → reuse it. A short manifest
  // probe is still attempted so untouched folders can pick up a newer release.
  const knownIds = [...new Set([...DEFAULT_DEMO_IDS, ...Object.keys(stored.demos)])];
  const haveAll = knownIds.every((id) => fs.existsSync(join(root, safeDirName(id))));
  if (haveAll) {
    let probe: { manifest: DemoManifest; base: string } | null = null;
    try {
      probe = await loadManifest(env, sourceConfig, 6000);
    } catch { /* offline: reuse what is on disk */ }
    if (!probe) {
      const items: DemoItemState[] = knownIds.map((id) => {
        const dir = safeDirName(id);
        return {
          id, name: id, dir, path: join(root, dir), state: "existing",
          ...(stored.demos[id]?.version ? { version: stored.demos[id].version } : {}),
        };
      });
      writeRootReadmes(root);
      for (const item of items) {
        try {
          appendHistory(ctx, { id: `local:${item.path}`, source: "local", root: item.path, name: item.dir, time: Date.now() });
        } catch { /* best-effort */ }
      }
      return { ok: true, root, documents, items, docsUrl: DOCS_PAGE };
    }
  }

  const { manifest, base: resolvedBase } = await loadManifest(env, sourceConfig);
  const items: DemoItemState[] = [];

  for (const spec of manifest.demos) {
    const id = spec.id;
    const dir = safeDirName(id);
    const final = join(root, dir);
    const record = stored.demos[id];
    const force = forceAll || forceIds.has(id);

    if (!fs.existsSync(final)) {
      const zip = await ensureZip(spec, resolvedBase, mirror, cacheDir);
      const staging = join(root, `.staging-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
      fs.mkdirSync(staging, { recursive: true });
      try {
        await extractZip(zip, staging);
        const top = fs.readdirSync(staging).filter((name) => !name.startsWith("."));
        if (top.length !== 1) throw new DemoError(`zip 结构异常（顶层应只有 1 个目录，实际 ${top.length} 个）`, 502);
        const inner = join(staging, top[0]);
        if (!fs.statSync(inner).isDirectory()) throw new DemoError("zip 顶层不是目录", 502);
        if (fs.existsSync(final)) {
          items.push({ id, name: spec.name || id, dir, path: final, state: "existing" });
          continue;
        }
        fs.renameSync(inner, final);
        const tree = treeHash(final) ?? undefined;
        items.push({ id, name: spec.name || id, dir, path: final, state: "created", ...(spec.version ? { version: spec.version } : {}) });
        stored.demos[id] = {
          ...(spec.version ? { version: spec.version } : {}),
          sha256: spec.sha256,
          dir,
          releasedAt: Date.now(),
          ...(tree ? { tree } : {}),
          ...(manifest.source?.commit ? { source: manifest.source.commit } : {}),
        };
      } finally {
        fs.rmSync(staging, { recursive: true, force: true });
      }
      continue;
    }

    // Older releases recorded no tree hash. Recognize an untouched folder by comparing it
    // with the zip we still have cached under that release's sha256; equal → adopt the hash.
    if (record && !record.tree) {
      const cached = join(cacheDir, `${dir}-${String(record.sha256).slice(0, 12)}.zip`);
      if (fs.existsSync(cached)) {
        const expected = await treeHashOfZip(cached);
        const current = treeHash(final);
        if (expected && current && expected === current) record.tree = current;
      }
    }

    const sameRelease = record?.sha256 === spec.sha256;
    if (sameRelease) {
      items.push({
        id, name: spec.name || id, dir, path: final, state: "existing",
        ...(record?.version ? { version: record.version } : {}),
      });
      continue;
    }

    const unchanged = !!record?.tree && treeHash(final) === record.tree;
    const reason: "modified" | "unowned" = record ? "modified" : "unowned";
    if (!unchanged && !force) {
      // A newer release exists but the folder carries local changes: report it, replace nothing.
      items.push({
        id, name: spec.name || id, dir, path: final, state: "blocked",
        ...(record?.version ? { version: record.version } : {}),
        ...(spec.version ? { availableVersion: spec.version } : {}),
        blockedReason: reason,
      });
      continue;
    }

    // Update (or force-replace): previous copy stays as .prev-<dir>.
    const zip = await ensureZip(spec, resolvedBase, mirror, cacheDir);
    const staging = join(root, `.staging-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(staging, { recursive: true });
    try {
      await extractZip(zip, staging);
      const top = fs.readdirSync(staging).filter((name) => !name.startsWith("."));
      if (top.length !== 1) throw new DemoError(`zip 结构异常（顶层应只有 1 个目录，实际 ${top.length} 个）`, 502);
      const inner = join(staging, top[0]);
      if (!fs.statSync(inner).isDirectory()) throw new DemoError("zip 顶层不是目录", 502);
      const prev = join(root, `.prev-${dir}`);
      fs.rmSync(prev, { recursive: true, force: true });
      fs.renameSync(final, prev);
      fs.renameSync(inner, final);
      const tree = treeHash(final) ?? undefined;
      stored.demos[id] = {
        ...(spec.version ? { version: spec.version } : {}),
        sha256: spec.sha256,
        dir,
        releasedAt: Date.now(),
        ...(tree ? { tree } : {}),
        ...(manifest.source?.commit ? { source: manifest.source.commit } : {}),
      };
      items.push({
        id, name: spec.name || id, dir, path: final, state: "updated",
        ...(spec.version ? { version: spec.version } : {}),
      });
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  // Generated root READMEs (English + Chinese): refreshed only when ours and outdated.
  writeRootReadmes(root);

  writeStored(root, stored);

  // Recent-workspace history: one record per demo folder (source "local").
  for (const item of items) {
    try {
      appendHistory(ctx, {
        id: `local:${item.path}`,
        source: "local",
        root: item.path,
        name: item.dir,
        time: Date.now(),
      });
    } catch { /* best-effort */ }
  }

  return {
    ok: true,
    root,
    documents,
    items,
    manifest: { base: resolvedBase, generatedAt: manifest.generatedAt },
    docsUrl: DOCS_PAGE,
  };
}

export function demoErrorStatus(e: unknown): number {
  return e instanceof DemoError ? e.status : 500;
}

export function demoErrorMessage(_e: unknown): string {
  // Never return the exception text: only the server log keeps the details.
  return "demo action failed (internal error, see server log)";
}
