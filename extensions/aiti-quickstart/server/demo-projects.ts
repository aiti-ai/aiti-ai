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
import { homedir } from "node:os";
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
  state: "created" | "existing";
  version?: string;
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

async function loadManifest(env: NodeJS.ProcessEnv, cfg: SourceConfig): Promise<{ manifest: DemoManifest; base: string }> {
  const sources = [baseUrl(env, cfg), mirrorUrl(env, cfg)].filter((v, i, all) => v && all.indexOf(v) === i);
  const errors: string[] = [];
  for (const base of sources) {
    const url = `${base}/manifest.json?t=${Date.now()}`;
    try {
      const raw = (await fetchJson(url, MANIFEST_TIMEOUT_MS)) as DemoManifest;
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
  demos: Record<string, { version?: string; sha256: string; dir: string; releasedAt: number; source?: string }>;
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

const README = `# aiti-projects · 内置 demo 项目

这个目录由 aiti-agent 的「快速上手」释放，包含两套 demo。

## 1. gomoku-vue-demo（演示 aiti-devtools）

Vue 3 + Vite 写的五子棋，页面里注入了 aiti-devtools 调试器：

\`\`\`bash
cd gomoku-vue-demo
npm install
npm run dev
\`\`\`

- 打开终端里的地址（默认 http://localhost:5173）。
- 你执黑先手，页面电脑执白自动应手；也可以把右侧「给 AI 的说明」用页面角落的准星（Inspect）选中发给 AI，让 AI 代表你和页面对弈。
- AI 窗默认指向 http://127.0.0.1:30141；工作台在别的端口时用 \`AITI_AI_URL=http://127.0.0.1:<端口> npm run dev\`。
- 需要 Node.js 22+，并先启动工作台（dev server 启动时会把 MCP 端注册给本机 agent）。

## 2. aiti-extension-demo（演示 aiti-ai 扩展体系）

扩展样板间（一个包两个扩展：demo 全插槽自检 + 能力矩阵 / demo-lazy 按需加载）。

\`\`\`bash
# 生产实例
cp -r aiti-extension-demo ~/.pi/web/extensions/
# 开发实例（如使用）
cp -r aiti-extension-demo ~/.pi/web-dev/extensions/
\`\`\`

然后在工作台里刷新页面（或 POST /api/extensions/reload）。打开左侧「扩展」面板应能看到 Demo / Lazy 两个条目；
点击 ⚛️ 打开自检面板，里面有「能力矩阵」逐项列出本 demo 覆盖的扩展点。

> 目录名任意（扩展身份来自 package.json 的 piWeb manifest）。不要再从扩展管理器装同一个包，避免同 id 双副本。

更详细的说明见 https://aiti.pw/guide/demo-projects.html
`;

export interface ReleaseResult {
  ok: boolean;
  root: string;
  documents: string;
  items: DemoItemState[];
  manifest?: { base: string; generatedAt?: string };
  docsUrl: string;
}

/** Find or release: existing folders are reused verbatim; only missing ones are downloaded. */
export async function releaseDemos(ctx: ExtApiCtx): Promise<ReleaseResult> {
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

  // Fast path: both demos are already on disk → reuse without touching the network.
  const knownIds = [...new Set([...DEFAULT_DEMO_IDS, ...Object.keys(stored.demos)])];
  if (knownIds.every((id) => fs.existsSync(join(root, safeDirName(id))))) {
    const items: DemoItemState[] = knownIds.map((id) => {
      const dir = safeDirName(id);
      return {
        id, name: id, dir, path: join(root, dir), state: "existing",
        ...(stored.demos[id]?.version ? { version: stored.demos[id].version } : {}),
      };
    });
    const readme = join(root, "README.md");
    if (!fs.existsSync(readme)) {
      try { fs.writeFileSync(readme, README, "utf8"); } catch { /* best-effort */ }
    }
    for (const item of items) {
      try {
        appendHistory(ctx, { id: `local:${item.path}`, source: "local", root: item.path, name: item.dir, time: Date.now() });
      } catch { /* best-effort */ }
    }
    return { ok: true, root, documents, items, docsUrl: DOCS_PAGE };
  }

  const { manifest, base: resolvedBase } = await loadManifest(env, sourceConfig);
  const items: DemoItemState[] = [];

  for (const spec of manifest.demos) {
    const id = spec.id;
    const dir = safeDirName(id);
    const final = join(root, dir);
    if (fs.existsSync(final)) {
      items.push({
        id, name: spec.name || id, dir, path: final, state: "existing",
        ...(stored.demos[id]?.version ? { version: stored.demos[id].version } : {}),
      });
      continue;
    }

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
      items.push({ id, name: spec.name || id, dir, path: final, state: "created", ...(spec.version ? { version: spec.version } : {}) });
      stored.demos[id] = {
        ...(spec.version ? { version: spec.version } : {}),
        sha256: spec.sha256,
        dir,
        releasedAt: Date.now(),
        ...(manifest.source?.commit ? { source: manifest.source.commit } : {}),
      };
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  // Root README only when absent (never overwrite user notes).
  const readme = join(root, "README.md");
  if (!fs.existsSync(readme)) {
    try { fs.writeFileSync(readme, README, "utf8"); } catch { /* best-effort */ }
  }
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

export function demoErrorMessage(e: unknown): string {
  return String((e as Error)?.message ?? e);
}
