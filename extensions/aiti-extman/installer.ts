/**
 * aiti-extman installer —— git / npm / 本地路径 → 用户扩展根（~/.pi/web/extensions/<id>）。
 *
 * 与宿主解耦（扩展不能 import pi-web 内部模块）：目录约定与入口探测逻辑内联自
 * pi-web 的 lib/ext/data-dir.ts / loader.ts。只做文件级安装（clone / pack+解包 /
 * 拷贝），不执行任何扩展代码；装载由 registry.loadAll 在随后的 reload 里完成。
 * 运行时依赖：npm 来源的 tgz 不含 node_modules，安装后由 shared-deps.ts 把扩展
 * package.json 声明的依赖 reconcile 进共享根 <webRoot>/node_modules（jiti 从扩展
 * 入口向上解析自动命中）；扩展也可自带 node_modules（就近优先）。
 *
 * 来源语法（与 pi 插件 install 对齐）：
 *   git:https://github.com/owner/repo[#branch]   git@host:owner/repo.git
 *   https://github.com/owner/repo                （.git / github 链接自动识别）
 *   npm:@scope/pkg[@version]                     @scope/pkg / pkg
 *   /absolute/path/to/ext · ./relative · ../relative（本地目录拷贝）
 */
import { execFile } from "child_process";
import { promisify } from "util";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir, homedir } from "os";
import { basename, dirname, join, resolve } from "path";

const execPath = process.execPath;

const execFileAsync = promisify(execFile);

// -- client TS-residue lint (layer 2, see docs/aiti-ext-client-hardening-plan.md §4.2) --
// The shared check-client lives in @aiti-ai/ext-shared (single source; no more
// sibling copies). Rules are high-confidence "parses as JS but blows up at
// runtime" patterns; FAIL aborts the install (old version stays in place —
// removal happens only after a successful install).
import { lintExtensionDir } from "@aiti-ai/ext-shared/check-client";
// Local copy: the deployed/npm layout has no extensions/_shared (see the file header).
import { hostCompatInfo } from "./host-compat.mjs";

import { webRoot as sharedWebRoot } from "@aiti-ai/ext-shared/paths";

function checkEntryClient(entryDir: string): void {
  const { files, violations } = lintExtensionDir(entryDir);
  const fails = violations.filter((v) => v.level === "FAIL");
  if (!fails.length) return;
  const lines = fails
    .map((v) => `  ${v.file.replace(entryDir, "")}:${v.line} [${v.rule}] ${v.text}`)
    .join("\n");
  throw new Error(
    `client 检查未通过：${files} 个文件中 ${fails.length} 处 TS 残留（.mjs 里是合法 JS，语法检查不报，运行时必炸），已中止安装（旧版本保留）：\n${lines}\n` +
      `修复后重装，或在该行加注释 // check-client:allow 豁免。`,
  );
}

// ── host-version requirement preflight ──
// An extension declares the pi-web host it needs in package.json ("piWeb.host" range +
// optional "piWeb.hostFeatures" map). The check runs on the freshly fetched/unpacked copy,
// BEFORE the installed directory is replaced: a rejected install leaves the old version in place.
// Plan: docs/pi-web-ext-host-version-requirement-plan.md (canonical matcher: _shared/host-compat.mjs).

export interface HostCompatCheck {
  state: "ok" | "host_too_old" | "host_too_new" | "invalid" | "missing" | "unknown";
  declared: string | null;
  current: string | null;
  effectiveMin: string | null;
  min: string | null;
  minExclusive: boolean;
  max: string | null;
  maxExclusive: boolean;
  features: Array<{ name: string; since: string }>;
  detail?: string;
}

export interface InstallOptions {
  /** Version of the running pi-web (caller resolves it; null = unknown → no blocking). */
  hostVersion?: string | null;
  /** Explicit user override: install although the host is below the declared minimum. */
  allowIncompatibleHost?: boolean;
}

/** Install refused because the extension requires a different pi-web host version. */
export class HostIncompatibleError extends Error {
  readonly code = "host_incompatible";
  readonly id: string;
  readonly check: HostCompatCheck;

  constructor(id: string, check: HostCompatCheck) {
    super(
      check.state === "host_too_new"
        ? `扩展 ${id} 不支持当前 pi-web ${check.current ?? "?"}（声明范围 ${check.declared ?? "?"}）`
        : `扩展 ${id} 需要 pi-web ≥ ${check.effectiveMin ?? check.declared ?? "?"}，当前为 ${check.current ?? "?"}`,
    );
    this.name = "HostIncompatibleError";
    this.id = id;
    this.check = check;
  }
}

function readPackageJsonOf(dirs: string[]): unknown {
  for (const dir of dirs) {
    try {
      return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as unknown;
    } catch {
      // try the next candidate (nested package layout: entry dir != package root)
    }
  }
  return null;
}

/**
 * Adjudicate `<dir>/package.json` against the running host. Throws HostIncompatibleError for
 * host_too_old / host_too_new unless the caller passed allowIncompatibleHost: true.
 * invalid / missing / unknown never block here (invalid is an authoring bug; it is warned about
 * in the result and refused by publish gates).
 */
export function preflightHostCompat(dir: string, id: string, opts: InstallOptions = {}, fallbackDirs: string[] = []): HostCompatCheck {
  const check = hostCompatInfo(readPackageJsonOf([dir, ...fallbackDirs]), opts.hostVersion ?? null) as HostCompatCheck;
  if ((check.state === "host_too_old" || check.state === "host_too_new") && opts.allowIncompatibleHost !== true) {
    throw new HostIncompatibleError(id, check);
  }
  return check;
}

// yauzl：纯 JS zip 读取（npm 依赖，扩展目录自带 node_modules；勿用系统 unzip）。
// CJS 依赖：jiti 加载时 require 可用（与 aiti-cmd 的 node-pty 同模式）。
function requireYauzl(): { fromBuffer(buf: Buffer, opts?: { lazyEntries?: boolean; autoClose?: boolean; decodeStrings?: boolean }, cb?: (err: Error | null, zip: {
  readEntry: (entry?: unknown) => void;
  on: (ev: string, cb: (...args: never[]) => void) => void;
  openReadStream: (entry: unknown, cb: (err: Error | null, rs: NodeJS.ReadableStream) => void) => void;
  once: (ev: string, cb: () => void) => void;
} | null) => void) } {
  // jiti interop：扩展目录/node_modules/yauzl（CJS）
  const req = typeof require === "function" ? require : undefined;
  if (!req) throw new Error("yauzl 不可用（无 require 环境）");
  return req("yauzl");
}

// ── 目录约定（内联自 pi-web lib/ext/data-dir.ts；env 覆盖优先） ──

function webRoot(): string {
  return sharedWebRoot();
}

function extensionsRoot(): string {
  return process.env.PI_WEB_EXTENSIONS_DIR || join(webRoot(), "extensions");
}

// ── 入口探测（内联自 pi-web lib/ext/loader.ts） ──

const ENTRY_NAMES = ["index.ts", "index.mjs", "index.js", "index.cjs"];

function resolveExtensionEntry(dir: string): string | null {
  for (const name of ENTRY_NAMES) {
    const p = join(dir, name);
    if (existsSync(p) && statSync(p).isFile()) return p;
  }
  // 单文件布局：目录里恰好一个 .ts/.js/.mjs 文件。
  const files = readdirSync(dir).filter((f) => /\.(ts|mjs|js|cjs)$/.test(f) && !f.startsWith("."));
  if (files.length === 1) return join(dir, files[0]);
  return null;
}

/**
 * 读扩展入口源码里 default export 声明的 id（host 强制目录名 = entry id，声明值是权威推导源）。
 * npm 包名不能用来推：@aiti-ai/aiti-service-tunnels 剥 scope 后是 aiti-service-tunnels，
 * 而扩展真 id 是 service-tunnels——装错目录名会被宿主拒（entry id does not match）。
 * 解析失败返回 null，调用方回退原推导（行首锚定取第一个匹配，同 withDisabledDeps 手法）。
 */
function declaredExtensionId(dir: string): string | null {
  const entry = resolveExtensionEntry(dir);
  if (!entry) return null;
  try {
    const src = readFileSync(entry, "utf8");
    const m = src.match(/^\s*id\s*:\s*["'`]([^"'`\s]+)["'`]/m);
    const id = m?.[1]?.trim();
    return id && ID_RE.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** 在一层子目录里找扩展入口（npm 包常见嵌套布局：package/<id>/index.ts）。 */
function findNestedEntry(dir: string): string | null {
  const entries = readdirSync(dir)
    .filter((name) => !name.startsWith(".") && name !== "node_modules")
    .map((name) => join(dir, name))
    .filter((p) => {
      try {
        return statSync(p).isDirectory();
      } catch {
        return false;
      }
    });
  for (const sub of entries) {
    if (resolveExtensionEntry(sub)) return sub;
  }
  return null;
}

// ── npm pack 调用（不走 shell；优先宿主 node 自带 npm-cli.js） ──

function findNpmCli(): string | null {
  const nodeDir = dirname(execPath);
  const candidates = [
    join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"), // Windows MSI 布局
    join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"), // Unix 布局
  ];
  for (const p of candidates) {
    try {
      if (existsSync(p)) return p;
    } catch {
      // ignore
    }
  }
  return null;
}

export async function runNpm(
  args: string[],
  cwd?: string,
  options?: { env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ stdout: string; stderr: string }> {
  const npmCli = findNpmCli();
  const { command, commandArgs } = npmCli
    ? { command: execPath, commandArgs: [npmCli, ...args] }
    : { command: "npm", commandArgs: args };
  return execFileAsync(command, commandArgs, {
    windowsHide: true,
    timeout: options?.timeoutMs ?? 180_000,
    cwd,
    maxBuffer: 16 * 1024 * 1024,
    ...(options?.env ? { env: options.env } : {}),
  });
}

// ── Install source metadata ──
// Persisted beside the installed code so update checks can inspect git installs
// (the deployed package.json alone cannot tell where the code came from).
// Overwritten on every (re)install; removed with the directory on uninstall.

export interface InstallMeta {
  schemaVersion: 1;
  id: string;
  /** Raw install source as typed by the user (e.g. "npm:@scope/pkg@1.2.3"). */
  source: string;
  kind: InstallKind;
  /** npm spec / git url / local path. */
  ref: string;
  branch?: string;
  /** Version recorded at install time (from the installed package.json). */
  version: string | null;
  /** True when the user installed despite the extension requiring a different host version (support trace). */
  hostCompatOverride?: boolean;
  installedAt: string;
}

const INSTALL_META_FILE = ".aiti-extman.json";

/**
 * Compare the local git HEAD with the origin ref it tracks (or origin/HEAD).
 * Used by update checks for git-installed extensions; `remote` is null when the
 * remote cannot be resolved (offline, no origin, private repo without creds).
 */
export async function gitUpdateInfo(
  dir: string,
  options?: { env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ head: string; remote: string | null } | null> {
  const timeout = options?.timeoutMs ?? 12_000;
  const env = options?.env ?? { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  const cwd = dir;
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], {
 windowsHide: true, cwd, env, timeout });
    const head = stdout.trim();
    if (!head) return null;
    let ref = "HEAD";
    try {
      const { stdout: up } = await execFileAsync("git", ["rev-parse", "--abbrev-ref", "@{upstream}"], {
 windowsHide: true, cwd, env, timeout });
      const name = up.trim();
      if (name.startsWith("origin/")) ref = `refs/heads/${name.slice("origin/".length)}`;
    } catch {
      // No upstream configured: fall back to origin/HEAD.
    }
    const { stdout: remoteOut } = await execFileAsync("git", ["ls-remote", "origin", ref], {
 windowsHide: true, cwd, env, timeout });
    const match = /^([0-9a-f]{40,64})\s+/m.exec(remoteOut);
    return { head, remote: match?.[1] ?? null };
  } catch {
    return null;
  }
}

export function readInstallMeta(dir: string): InstallMeta | null {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, INSTALL_META_FILE), "utf8")) as Partial<InstallMeta>;
    if (!parsed || parsed.schemaVersion !== 1) return null;
    if (typeof parsed.source !== "string" || typeof parsed.kind !== "string") return null;
    return {
      schemaVersion: 1,
      id: typeof parsed.id === "string" ? parsed.id : "",
      source: parsed.source,
      kind: parsed.kind as InstallKind,
      ref: typeof parsed.ref === "string" ? parsed.ref : "",
      ...(typeof parsed.branch === "string" ? { branch: parsed.branch } : {}),
      version: typeof parsed.version === "string" ? parsed.version : null,
      ...(parsed.hostCompatOverride === true ? { hostCompatOverride: true } : {}),
      installedAt: typeof parsed.installedAt === "string" ? parsed.installedAt : "",
    };
  } catch {
    return null;
  }
}

function writeInstallMeta(dir: string, meta: Omit<InstallMeta, "schemaVersion" | "installedAt" | "version">): void {
  let version: string | null = null;
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version?: unknown };
    version = typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    version = null;
  }
  const payload: InstallMeta = {
    schemaVersion: 1,
    ...meta,
    version,
    installedAt: new Date().toISOString(),
  };
  writeFileSync(join(dir, INSTALL_META_FILE), JSON.stringify(payload, null, 2) + "\n");
}

// ── 来源解析 ──

export type InstallKind = "git" | "npm" | "path" | "zip";

export interface InstallPlan {
  kind: InstallKind;
  /** git url / npm spec / 本地绝对路径。 */
  ref: string;
  branch?: string;
  id: string;
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const NPM_NAME_RE = /^(@[A-Za-z0-9-*][A-Za-z0-9-._*]*\/)?[A-Za-z0-9][A-Za-z0-9-._]*(@[^/]+)?$/;

/** Trailing path-separator trim without `/[\\/]+$/` — the regex's end-anchor
 *  rescan is quadratic on separator-heavy inputs. */
function trimTrailingSeparators(path: string): string {
  let end = path.length;
  while (end > 0 && (path.charAt(end - 1) === "/" || path.charAt(end - 1) === "\\")) end--;
  return path.slice(0, end);
}

function idFromGitUrl(url: string): string {
  const clean = trimTrailingSeparators(url).replace(/\.git$/, "");
  const tail = clean.split(/[\\/]/).pop() ?? clean;
  return tail.replace(/[^A-Za-z0-9._-]/g, "-");
}

function idFromNpmSpec(spec: string): string {
  let name = spec;
  if (name.startsWith("@")) {
    const idx = name.indexOf("@", 1);
    if (idx > 0) name = name.slice(0, idx);
  } else {
    const idx = name.lastIndexOf("@");
    if (idx > 0) name = name.slice(0, idx);
  }
  return name.split("/").pop() ?? name;
}

/** 解析安装来源；无法识别返回 null（调用方 400）。 */
export function parseInstallSource(source: string): InstallPlan | null {
  const s = source.trim();
  if (!s) return null;

  const gitPrefix = s.match(/^git:(.+?)(?:#([^#]+))?$/);
  if (gitPrefix) return { kind: "git", ref: gitPrefix[1], branch: gitPrefix[2], id: idFromGitUrl(gitPrefix[1]) };
  if (/^git@[\w.-]+:/.test(s)) return { kind: "git", ref: s, id: idFromGitUrl(s) };
  if (/^https?:\/\//i.test(s) && (/\.git(?:#|$|\/)/.test(s) || /github\.com\//i.test(s) || /gitlab\.com\//i.test(s))) {
    const hash = s.indexOf("#");
    const url = hash > 0 ? s.slice(0, hash) : s;
    const branch = hash > 0 ? s.slice(hash + 1) : undefined;
    return { kind: "git", ref: url, branch, id: idFromGitUrl(url) };
  }
  const npmSpec = s.startsWith("npm:") ? s.slice(4) : null;
  if (npmSpec) return { kind: "npm", ref: npmSpec, id: idFromNpmSpec(npmSpec) };
  if (
    NPM_NAME_RE.test(s) &&
    !s.startsWith("/") && !s.startsWith("./") && !s.startsWith("../") &&
    !/^[A-Za-z]:[\\/]/.test(s)
  ) {
    return { kind: "npm", ref: s, id: idFromNpmSpec(s) };
  }
  if (s.startsWith("/") || s.startsWith("./") || s.startsWith("../") || /^[A-Za-z]:[\\/]/.test(s)) {
    const abs = resolve(s);
    return { kind: "path", ref: abs, id: basename(abs) };
  }
  return null;
}

// ── 安装 / 卸载 ──

export interface InstallResult {
  id: string;
  dir: string;
  kind: InstallKind;
  /** 已存在并覆盖更新（旧代码目录被替换；数据目录不受影响）。 */
  replaced: boolean;
  /** Host-version requirement adjudication of the installed package (missing = legacy). */
  hostCompat?: HostCompatCheck;
  /** True when the user explicitly installed despite an incompatible host version. */
  hostCompatOverride?: boolean;
}

/** 把解析出的发行者写进扩展目录的 package.json（存在则合并字段，不存在则新建）。 */
export function writePublisher(
  dir: string,
  p: { name?: string | null; url?: string; source?: string; email?: string },
): void {
  const pj = join(dir, "package.json");
  let pkg: Record<string, unknown> = {};
  try {
    pkg = JSON.parse(readFileSync(pj, "utf8")) as Record<string, unknown>;
  } catch {
    pkg = {};
  }
  pkg.publisher = {
    name: p.name ?? null,
    ...(p.url ? { url: p.url } : {}),
    ...(p.source ? { source: p.source } : {}),
    ...(p.email ? { email: p.email } : {}),
  };
  writeFileSync(pj, JSON.stringify(pkg, null, 2) + "\n");
}

/** 把来源/文档地址写进扩展目录的 package.json homepage（存在则合并字段，不存在则新建）。 */
function writeHomepage(dir: string, url: string): void {
  const p = join(dir, "package.json");
  let pkg: Record<string, unknown> = {};
  try {
    pkg = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
  } catch {
    pkg = {};
  }
  pkg.homepage = url;
  writeFileSync(p, JSON.stringify(pkg, null, 2) + "\n");
}

// ── zip 解包（yauzl，纯 JS；无系统 unzip 依赖）──

/** 读 zip 全部文件条目到内存（解包目录级很小；排除 node_modules 与 mac 垃圾）。 */
async function readZipEntries(buf: Buffer): Promise<Array<{ name: string; data: Buffer }>> {
  const yauzl = requireYauzl();
  return new Promise((resolveP, reject) => {
    yauzl.fromBuffer(buf, { lazyEntries: true, autoClose: true, decodeStrings: true }, (err, zip) => {
      if (err || !zip) return reject(err ?? new Error("zip 打开失败"));
      const out: Array<{ name: string; data: Buffer }> = [];
      zip.on("error", reject);
      zip.once("end", () => resolveP(out));
      zip.on("entry", (entry: { fileName: string }) => {
        const name = entry.fileName.replace(/\\/g, "/");
        if (name.endsWith("/") || name.split("/").some((p) => p === "node_modules" || p === "__MACOSX" || p === ".git")) {
          zip.readEntry();
          return;
        }
        zip.openReadStream(entry, (e, rs) => {
          if (e || !rs) return reject(e ?? new Error(`zip 条目读取失败：${name}`));
          const chunks: Buffer[] = [];
          rs.on("data", (c: Buffer) => chunks.push(c));
          rs.on("error", reject);
          rs.on("end", () => {
            out.push({ name, data: Buffer.concat(chunks) });
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
}

/** 解包 zip 到目录（递归建目录；条目路径不得逃逸目标目录）。 */
async function extractZipTo(buf: Buffer, dest: string): Promise<void> {
  for (const entry of await readZipEntries(buf)) {
    // 防穿越：规范化后必须仍在 dest 内；拒绝绝对路径与盘符。
    const rel = entry.name.split("/").filter((p) => p && p !== "." && !/^[A-Za-z]:$/.test(p));
    if (rel.includes("..")) throw new Error(`zip 含非法路径：${entry.name}`);
    if (rel.length === 0) continue;
    const target = join(dest, ...rel);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, entry.data);
  }
}

/** 解包 zip 到临时目录（发行者解析/预检用），返回目录；调用方负责 rmSync 清理。 */
export async function extractZipToTemp(buf: Buffer): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-ext-zip-resolve-"));
  await extractZipTo(buf, dir);
  return dir;
}

/** 安装（或覆盖更新）一个扩展到用户扩展根。docsUrl：来源/文档地址，写入 package.json homepage。 */
export async function installExtension(source: string, explicitId?: string, docsUrl?: string, opts: InstallOptions = {}): Promise<InstallResult> {
  const plan = parseInstallSource(source);
  if (!plan) throw new Error(`无法识别的扩展来源：${source}`);

  const root = extensionsRoot();
  mkdirSync(root, { recursive: true });
  const tmp = mkdtempSync(join(tmpdir(), "pi-web-ext-"));
  try {
    let srcDir: string;
    if (plan.kind === "git") {
      srcDir = join(tmp, "src");
      const args = ["clone", "--depth", "1"];
      if (plan.branch) args.push("--branch", plan.branch);
      args.push(plan.ref, srcDir);
      await execFileAsync("git", args, {
 windowsHide: true, timeout: 180_000 });
    } else if (plan.kind === "npm") {
      await runNpm(["pack", plan.ref, "--json", "--pack-destination", tmp], tmp);
      const tgz = readdirSync(tmp).find((f) => f.endsWith(".tgz"));
      if (!tgz) throw new Error(`npm pack 未产出 tarball（${plan.ref}）`);
      const extract = join(tmp, "pkg");
      mkdirSync(extract);
      await execFileAsync("tar", ["-xzf", join(tmp, tgz), "-C", extract, "--strip-components", "1"], {
 windowsHide: true, timeout: 60_000 });
      srcDir = extract;
    } else {
      if (!existsSync(plan.ref) || !statSync(plan.ref).isDirectory()) {
        throw new Error(`目录不存在：${plan.ref}`);
      }
      srcDir = join(tmp, "src");
      cpSync(plan.ref, srcDir, { recursive: true });
    }

    // 入口检查：根目录优先，其次一层子目录（嵌套布局）。
    const entryDir = resolveExtensionEntry(srcDir) ? srcDir : findNestedEntry(srcDir);
    if (!entryDir) throw new Error("未找到扩展入口（index.ts 或单文件 .ts/.mjs/.js）");
    checkEntryClient(entryDir); // 层 2：client TS 残留检查，FAIL 在删旧版之前中止

    // id：显式指定 > 入口声明（权威，见 declaredExtensionId）> 来源推导（npm 剥 scope / git 尾段）。
    const id = explicitId?.trim() || declaredExtensionId(entryDir) || plan.id;
    if (!ID_RE.test(id)) throw new Error(`非法扩展 id："${id}"（仅限字母数字 . _ -）`);

    // Host-version requirement: screen the fresh copy before the installed directory is touched.
    // Throws HostIncompatibleError (host_too_old / host_too_new) unless the user overrode it.
    const hostCompat = preflightHostCompat(entryDir, id, opts, [srcDir]);
    const hostCompatOverride = hostCompat.state === "host_too_old" || hostCompat.state === "host_too_new";

    const target = join(root, id);
    const replaced = existsSync(target);
    if (replaced) rmSync(target, { recursive: true, force: true });
    cpSync(entryDir, target, { recursive: true });
    if (docsUrl && /^https?:\/\//.test(docsUrl)) writeHomepage(target, docsUrl);
    writeInstallMeta(target, {
      id,
      source: source.trim(),
      kind: plan.kind,
      ref: plan.ref,
      ...(plan.branch ? { branch: plan.branch } : {}),
      ...(hostCompatOverride ? { hostCompatOverride: true } : {}),
    });
    return { id, dir: target, kind: plan.kind, replaced, hostCompat, ...(hostCompatOverride ? { hostCompatOverride: true } : {}) };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** 从 zip 包内容安装（浏览器上传，纯 JS 解包无系统依赖）：入口探测（根/嵌套一层）→ 拷贝到用户根。 */
export async function installFromZipBuffer(buf: Buffer, explicitId?: string, docsUrl?: string, opts: InstallOptions = {}): Promise<InstallResult> {
  const root = extensionsRoot();
  mkdirSync(root, { recursive: true });
  const tmp = mkdtempSync(join(tmpdir(), "pi-web-ext-zip-"));
  try {
    const extract = join(tmp, "ext");
    mkdirSync(extract);
    await extractZipTo(buf, extract);

    // 入口探测：解包根优先，其次一层子目录（单层包裹：<pkg>/index.ts）。
    const entryDir = resolveExtensionEntry(extract) ? extract : findNestedEntry(extract);
    if (!entryDir) throw new Error("zip 内未找到扩展入口（index.ts 或单文件 .ts/.mjs/.js，且不含 node_modules）");
    checkEntryClient(entryDir); // 层 2：client TS 残留检查，FAIL 在删旧版之前中止

    // id：显式指定 > 入口声明（权威）> 嵌套目录名（嵌套布局）> uploaded-ext（根布局）。
    const defaultId = declaredExtensionId(entryDir) || (entryDir === extract ? "uploaded-ext" : basename(entryDir));
    const id = explicitId?.trim() || defaultId;
    if (!ID_RE.test(id)) throw new Error(`非法扩展 id："${id}"（仅限字母数字 . _ -）`);

    // Same pre-install screen as installExtension (old directory stays in place on refusal).
    const hostCompat = preflightHostCompat(entryDir, id, opts, [extract]);
    const hostCompatOverride = hostCompat.state === "host_too_old" || hostCompat.state === "host_too_new";

    const target = join(root, id);
    const replaced = existsSync(target);
    if (replaced) rmSync(target, { recursive: true, force: true });
    cpSync(entryDir, target, { recursive: true });
    if (docsUrl && /^https?:\/\//.test(docsUrl)) writeHomepage(target, docsUrl);
    writeInstallMeta(target, { id, source: "zip", kind: "zip", ref: "", ...(hostCompatOverride ? { hostCompatOverride: true } : {}) });
    return { id, dir: target, kind: "zip", replaced, hostCompat, ...(hostCompatOverride ? { hostCompatOverride: true } : {}) };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** 卸载：只允许删用户扩展根里的目录（extra/dev/bundled 不可删）。 */
export function removeExtension(id: string): string {
  if (!ID_RE.test(id)) throw new Error(`非法扩展 id："${id}"`);
  const dir = join(extensionsRoot(), id);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(`扩展 "${id}" 不在用户扩展根（${extensionsRoot()}），无法卸载`);
  }
  rmSync(dir, { recursive: true, force: true });
  return dir;
}
