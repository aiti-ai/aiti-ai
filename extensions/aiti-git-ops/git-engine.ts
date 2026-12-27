/**
 * aiti-git-ops · git 写引擎核心（方案 docs/aiti-git-ops-shared-plan.md §1）
 *
 * 设计要点：
 * - 白名单子命令 + 每入口手写参数拼装，不经手用户原始 args（杜绝 --exec/--upload-pack 注入面）；
 * - ref 形参数一律先过基础校验（拒前置 "-"/控制字符/空白）+ rev-parse --verify --end-of-options
 *   解析（旧 git 无该标志时自动回退）/ check-ref-format 原生校验（分支/tag 名，unicode 合法名放行）；
 * - checkout 家族永不传 -f；reset 仅 --mixed；clean 不在白名单（untracked 走隔离区）；
 * - 路径输出一律 -z（NUL 分隔、永不引号化——中文/空格/引号/换行文件名原样透传；
 *   porcelain v1 默认 core.quotePath=true 会把非 ASCII 路径打成八进制转义，v1 行解析不可救）；
 * - 同仓写操作 + 预检读全部经 queueRepo 串行（§1.7）；
 * - 全部 execFileAsync（数组参数、无 shell——Windows 兼容天然合规，见 docs/windows-compat-lessons.md §0）；
 * - 审计 jsonl（state 层 5MB 滚动）+ 事件 onChanged 回调（index.ts 接 event-bus topic）。
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, cp, appendFile, stat } from "node:fs/promises";
import { dirname, join, isAbsolute, relative, resolve as pathResolve } from "node:path";
import { execFileAsync, queueRepo } from "@aiti-ai/ext-shared/exec-async";

// ── 结构化错误 ───────────────────────────────────────────────────────────────

export interface GitOpsFail extends Error {
  status: number;
  conflict?: boolean;
  files?: string[];
  detail?: string;
}

export function fail(status: number, message: string, extra: Partial<GitOpsFail> = {}): never {
  const e = new Error(message) as GitOpsFail;
  e.status = status;
  Object.assign(e, extra);
  throw e;
}

const gitErr = (e: unknown, fallback: string, suffix = ""): never => {
  const err = e as { stderr?: string; message?: string };
  const detail = err?.stderr ? "：" + redactUrl(String(err.stderr)).split("\n").filter(Boolean).slice(0, 3).join("；")
    : err?.message ? "：" + redactUrl(err.message) : "";
  fail(500, fallback + detail + suffix);
};

/** git 旧版本不认识新子命令/开关时的错误特征（restore 2.23 / stash push 2.13 / --end-of-options 2.24） */
const looksLikeUnknownOption = (e: unknown): boolean => {
  const s = String((e as { stderr?: string })?.stderr || "") + String((e as Error)?.message || "");
  return /unknown (option|switch)|unrecognized|unknown argument|^usage: /im.test(s);
};

// ── 引擎配置（index.ts startup 注入；state/cache 目录分层） ──────────────────

let stateDir = "";
let cacheDir = "";
let onChanged: ((repo: string, kind: string, summary: string) => void) | null = null;
let auditSource = "unknown";

export function initGitEngine(opts: {
  stateDir: string;
  cacheDir: string;
  onChanged?: (repo: string, kind: string, summary: string) => void;
  source?: string;
}) {
  stateDir = opts.stateDir;
  cacheDir = opts.cacheDir;
  onChanged = opts.onChanged ?? null;
  auditSource = opts.source ?? "unknown";
}

// 数据分层：审计（state，不可再生）→ <stateDir>/aiti-git-ops/git-ops.jsonl；
// 隔离区（cache，可整体 rm -rf 自愈）→ <cacheDir>/aiti-git-ops/discarded/<ts>/<rel>
const auditFile = () => join(stateDir, "aiti-git-ops", "git-ops.jsonl");
const quarantineRoot = () => join(cacheDir, "aiti-git-ops", "discarded");
const AUDIT_MAX_BYTES = 5 * 1024 * 1024;

async function audit(entry: Record<string, unknown>) {
  if (!stateDir) return;
  try {
    await mkdir(dirname(auditFile()), { recursive: true });
    const f = auditFile();
    try {
      const s = await stat(f);
      if (s.size > AUDIT_MAX_BYTES) await rename(f, f + ".1"); // 滚动（保留一代）
    } catch { /* 不存在 */ }
    await appendFile(f, JSON.stringify({ ts: new Date().toISOString(), source: auditSource, ...entry }) + "\n");
  } catch { /* 审计失败不阻断操作 */ }
}

const changed = (repo: string, kind: string, summary: string) => {
  try { abCache.delete(repo); } catch { /* 缓存失效失败不阻断 */ } // commit/sync 后 ahead-behind 立即新鲜
  try { onChanged?.(repo, kind, summary); } catch { /* 事件失败不阻断 */
  }
};

// ahead-behind 60s 内存 TTL（freshness 数据无需重启存续；§1.4 的 cache/ 磁盘缓存留 M2 按需）。
// ⚠ 声明须先于 changed() 引用之外的可读位置——运行时经 changed() 失效。
const abCache = new Map<string, { v: [number, number] | null; at: number }>();
const AB_TTL_MS = 60_000;

export const repoTopic = (repo: string) => "aiti-git-ops:changed:" + createHash("sha1").update(repo).digest("hex").slice(0, 12);

// ── 基础工具 ────────────────────────────────────────────────────────────────

/** 仓库根解析：cwd 必须是绝对路径且落在 git 仓内；返回 toplevel */
export async function repoRoot(cwd: string): Promise<string> {
  if (!cwd || typeof cwd !== "string" || !isAbsolute(cwd)) fail(400, "cwd 必须是绝对路径");
  try {
    const out = await execFileAsync("git", ["rev-parse", "--show-toplevel"], {
 windowsHide: true, cwd, timeoutMs: 15_000 });
    const root = out.trim();
    if (!root) fail(400, "不是 git 仓库: " + cwd);
    return root;
  } catch (e) {
    const first = String((e as { stderr?: string })?.stderr || "").split("\n").filter(Boolean)[0];
    fail(400, "不是 git 仓库: " + cwd + (first ? `（${first}）` : ""));
  }
}

const run = (repo: string, args: string[], timeoutMs = 120_000) =>
  execFileAsync("git", args, {
 windowsHide: true, cwd: repo, timeoutMs });

/** 路径穿越防护（拷自 aiti-git-review 生产验证实现） */
export function safeRel(base: string, target: string): string {
  const abs = pathResolve(base, target);
  const rel = relative(pathResolve(base), abs);
  // 不得用 pathResolve(rel)===abs 兜底——cwd 恰为 repo 根时会误判穿越
  if (rel.startsWith("..") || rel.startsWith("/") || isAbsolute(rel)) throw new Error("path outside repo: " + target);
  return rel === "" ? "." : rel;
}

/** ref 形参基础校验：拒前置 "-"（选项注入）、控制字符、空白、超长。
 *  unicode 分支名（如「分支-01」）是 git 合法 ref，放行——选项注入面已由
 *  「无 shell + 数组参数 + 值位拼装 + rev-parse --end-of-options」挡死，字符集不再人为收窄。 */
const CTL_RE = /[\u0000-\u001f\u007f]/;
export function assertSafeRef(ref: string, what = "ref"): string {
  if (typeof ref !== "string" || !ref || ref.length > 200 || ref.startsWith("-") || CTL_RE.test(ref) || /\s/.test(ref)) {
    fail(400, `非法 ${what}: ${JSON.stringify(ref)}`);
  }
  return ref;
}

/** Remote URL guard: array-args + `--` already stop option injection; this additionally rejects
 *  transport-helper syntax (`ext::`, `fd::`, …) which makes git execute an arbitrary command. */
export function assertRemoteUrl(url: string): string {
  if (typeof url !== "string" || !url.trim() || url.length > 2048 || url.startsWith("-") || CTL_RE.test(url)) {
    fail(400, `非法 remote URL: ${JSON.stringify(redactUrl(url))}`);
  }
  if (/^[A-Za-z0-9.-]+::/.test(url)) fail(400, "不允许 transport helper URL（如 ext::）: " + redactUrl(url));
  return url;
}

/** Mask the password/token part of a URL's userinfo before it reaches audit logs or the UI.
 *  Linear scan: the equivalent regex `([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/@\s]+)@` is polynomial
 *  on adversarial input (CodeQL js/polynomial-redos). */
export function redactUrl(url: string): string {
  const s = String(url || "");
  const isSchemeChar = (c: string) => /[A-Za-z0-9+.-]/.test(c);
  let out = "";
  let i = 0;
  while (i < s.length) {
    const schemeEnd = s.indexOf("://", i);
    if (schemeEnd < 0) { out += s.slice(i); break; }
    let nameStart = schemeEnd;
    while (nameStart > i && isSchemeChar(s[nameStart - 1])) nameStart--;
    while (nameStart < schemeEnd && !/[A-Za-z]/.test(s[nameStart])) nameStart++;
    if (nameStart === schemeEnd) { out += s.slice(i, schemeEnd + 3); i = schemeEnd + 3; continue; }
    let at = -1;
    for (let j = schemeEnd + 3; j < s.length; j++) {
      const c = s[j];
      if (c === "@") { at = j; break; }
      if (c === "/" || /\s/.test(c)) break;
    }
    if (at < 0) { out += s.slice(i, schemeEnd + 3); i = schemeEnd + 3; continue; }
    const userinfo = s.slice(schemeEnd + 3, at);
    const user = userinfo.includes(":") ? userinfo.slice(0, userinfo.indexOf(":")) : "";
    out += s.slice(i, schemeEnd + 3) + (user ? user + ":***" : "***") + "@";
    i = at + 1;
  }
  return out;
}

/** Strip trailing `/` (and `\\`-normalized path separators) without a backtracking regex. */
function stripTrailingSlashes(value: string): string {
  const s = String(value || "");
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return s.slice(0, end);
}

/** Parse `git remote -v`. Exported for unit tests (CRLF output is normalized: Windows git may emit it). */
export function parseRemoteV(out: string): { name: string; fetchUrls: string[]; pushUrls: string[] }[] {
  const map = new Map<string, { name: string; fetchUrls: string[]; pushUrls: string[] }>();
  for (const raw of String(out || "").split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (!line) continue;
    const m = /^(\S+)\t(.+) \((fetch|push)\)$/.exec(line);
    if (!m) continue;
    const [, name, url, kind] = m;
    const cur = map.get(name) ?? { name, fetchUrls: [], pushUrls: [] };
    const list = kind === "fetch" ? cur.fetchUrls : cur.pushUrls;
    if (!list.includes(url)) list.push(url);
    map.set(name, cur);
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** 分支/tag 名校验：基础校验 + git 原生 check-ref-format（全量规则：..、.lock、@{ 等由 git 拒） */
export async function assertBranchName(repo: string, name: string, kind: "branch" | "tag" = "branch") {
  assertSafeRef(name, kind === "tag" ? "tag 名" : "分支名");
  const args = kind === "tag" ? ["check-ref-format", `refs/tags/${name}`] : ["check-ref-format", "--branch", name];
  try {
    await run(repo, args, 15_000);
  } catch {
    fail(400, `非法${kind === "tag" ? " tag" : "分支"}名: ${JSON.stringify(name)}`);
  }
  return name;
}

/** 任意 ref → commit sha（存在性 + 注入双验证；旧 git 无 --end-of-options 自动回退） */
export async function resolveCommit(repo: string, ref: string): Promise<string> {
  assertSafeRef(ref);
  const tryParse = (flag: boolean) =>
    run(repo, flag ? ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`] : ["rev-parse", "--verify", `${ref}^{commit}`], 15_000);
  try {
    return (await tryParse(true)).trim();
  } catch (e) {
    if (looksLikeUnknownOption(e)) {
      try { return (await tryParse(false)).trim(); } catch { /* 落到 404 */ }
    }
    fail(404, "ref 不存在或不是 commit: " + ref);
  }
}

async function headSha(repo: string): Promise<string> {
  try {
    return (await run(repo, ["rev-parse", "HEAD"], 15_000)).trim();
  } catch (e) {
    gitErr(e, "无 HEAD（空仓库？）");
  }
}

// ── status / diff 路径解析（一律 -z：NUL 分隔、不引号化，全文件名形态安全） ───

export interface StatusEntry { xy: string; path: string }

/**
 * `git status --porcelain -z` parsing. Record shapes:
 *   `XY <path>\0`; rename/copy is `XY <to>\0<from>\0` (with -z, to comes first).
 * `path` is the TO side (rename coverage follows the new path); with -uall untracked content
 * is listed per file, and only directories git refuses to recurse into (nested repos) keep
 * the `dir/` trailing slash - consumers must handle directory entries.
 */
export function parseStatusZ(out: string): StatusEntry[] {
  const entries: StatusEntry[] = [];
  const toks = out.split("\0");
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (!t) continue;
    const xy = t.slice(0, 2);
    const p = t.slice(3);
    if (xy[0] === "R" || xy[0] === "C") i++; // 跳过 FROM 路径（下一 token）
    entries.push({ xy, path: p });
  }
  return entries;
}

async function statusEntries(repo: string): Promise<StatusEntry[]> {
  // Read-only: `--no-optional-locks` keeps the index stat refresh (index.lock)
  // out of .git, so probes do not wake directory watchers (aiti-folder loops).
  // -uall: an untracked directory must not collapse into one opaque `dir/` entry -
  // the changes UI opens every row as a file (stage/diff/discard are per file).
  // Same form as the host /api/git/status scan (git-changes.ts readStatusEntries).
  return parseStatusZ(await run(repo, ["--no-optional-locks", "status", "--porcelain", "-z", "--untracked-files=all"], 15_000));
}

// ── in-progress operations & conflict resolution ────────────────────────────

/** A multi-step git operation that can stop on conflicts (merge/rebase/pull/cherry-pick/revert/am). */
export type RepoOperation = "merge" | "rebase" | "cherry-pick" | "revert" | "am" | null;

/** Whether a porcelain xy pair is unmerged (conflict). */
export const isUnmergedXy = (xy: string): boolean => xy.includes("U") || xy === "DD" || xy === "AA";

/** Absolute path of the repository's git dir (worktree-aware: linked worktrees point at their own dir). */
async function gitDirOf(repo: string): Promise<string> {
  try {
    const abs = (await run(repo, ["rev-parse", "--absolute-git-dir"], 15_000)).trim();
    if (abs) return abs;
  } catch { /* very old git */ }
  const raw = (await run(repo, ["rev-parse", "--git-dir"], 15_000)).trim();
  return isAbsolute(raw) ? raw : pathResolve(repo, raw);
}

/** Current in-progress operation, read from git's state markers (read-only, worktree-aware). */
async function currentOperation(repo: string): Promise<RepoOperation> {
  let gitDir = "";
  try { gitDir = await gitDirOf(repo); } catch { return null; }
  const has = (name: string) => existsSync(join(gitDir, name));
  if (has("rebase-merge")) return "rebase";
  if (has("rebase-apply")) return has("rebase-apply/applying") ? "am" : "rebase";
  if (has("MERGE_HEAD")) return "merge";
  if (has("CHERRY_PICK_HEAD")) return "cherry-pick";
  if (has("REVERT_HEAD")) return "revert";
  return null;
}

/** Unmerged (conflict) paths from `git ls-files -u -z` (stage 1/2/3 rows deduped, raw git paths). */
async function unmergedPaths(repo: string): Promise<string[]> {
  const out = await run(repo, ["ls-files", "-u", "-z"], 30_000);
  const seen = new Set<string>();
  for (const tok of out.split("\0")) {
    if (!tok) continue;
    const tab = tok.indexOf("\t");
    if (tab >= 0) seen.add(tok.slice(tab + 1));
  }
  return [...seen];
}

// ── checkout 预检管道（§1.3） ────────────────────────────────────────────────

/**
 * dirty ∩ affected 预检。返回冲突文件列表；空数组 = 放行。
 * 豁免：目标 commit 与当前 HEAD 相同（必然无文件变化）。
 */
export async function precheckConflict(repo: string, targetSha: string): Promise<string[]> {
  const head = await headSha(repo);
  if (head === targetSha) return [];
  const dirty = (await statusEntries(repo)).map((e) => e.path);
  const affected = (await run(repo, ["diff", "--name-only", "--no-renames", "-z", "HEAD", targetSha], 30_000))
    .split("\0").filter(Boolean);
  const aff = new Set(affected);
  return dirty.filter((p) => aff.has(p) || aff.has(p.replace(/\/$/, "")));
}

// ── API 实现（每个入口手写参数拼装） ─────────────────────────────────────────

export interface Refs {
  repo: string;
  current: string | null;
  detached: boolean;
  /** HEAD 全 sha（detached 时为该 commit；空仓库 null）——plan baseHEAD/回滚用 */
  head: string | null;
  branches: string[];
  remotes: string[];
  tags: string[];
  /** Per-ref last-commit metadata (branch-row-menu plan §3.1): sha = tip commit (annotated tags take the peeled commit), ts = committer date unix seconds, up = upstream short name ("" = none). Keyed by refname:short across heads/remotes/tags. */
  branchMeta: Record<string, { sha: string; ts: number; up: string }>;
  aheadBehind: [number, number] | null;
  dirtyCount: number;
  dirtyFiles: { xy: string; path: string }[];
  /** In-progress multi-step operation (merge/rebase/cherry-pick/revert/am), null when idle. */
  operation: RepoOperation;
  /** Unmerged (conflict) paths, uncapped — drives the conflict bucket and continue/abort flow. */
  conflicts: string[];
}

// ahead-behind 60s 内存 TTL（freshness 数据无需重启存续；§1.4 的 cache/ 磁盘缓存留 M2 按需）

export async function gitRefs(cwd: string): Promise<Refs> {
  const repo = await repoRoot(cwd);
  // Branch-row metadata (branch-row-menu plan §3.1): the same for-each-ref call extends the format with hash/time/upstream.
  // committerdate:raw ("<unix> <tz>") instead of :unix — :raw works on ancient git (mac Apple Git 2.24). branches/remotes/tags
  // stay plain string arrays (backward compatible); meta is an additive field. Peeled sha (%(*objectname)) wins for annotated tags.
  const REF_FMT = "%(refname:short)%09%(objectname:short)%09%(*objectname:short)%09%(committerdate:raw)%09%(upstream:short)";
  const eachRef = async (pattern: string, cap: number) => {
    const names: string[] = [];
    const meta: Record<string, { sha: string; ts: number; up: string }> = {};
    for (const line of (await run(repo, ["for-each-ref", `--format=${REF_FMT}`, `--count=${cap}`, pattern], 30_000)).split("\n")) {
      if (!line) continue;
      const [name, sha, peeled, ts, up] = line.split("\t");
      const key = (name || "").trim();
      if (!key) continue;
      names.push(key);
      meta[key] = { sha: (peeled || sha || "").trim(), ts: Number((ts || "").split(" ")[0]) || 0, up: (up || "").trim() };
    }
    return { names, meta };
  };
  let current: string | null = null;
  let detached = false;
  try {
    current = (await run(repo, ["symbolic-ref", "--short", "HEAD"], 15_000)).trim();
  } catch {
    detached = true;
    current = (await headSha(repo)).slice(0, 12);
  }
  let ab = abCache.get(repo);
  if (!ab || Date.now() - ab.at > AB_TTL_MS) {
    let v: [number, number] | null = null;
    try {
      const parts = (await run(repo, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], 30_000)).trim().split(/\s+/);
      if (parts.length === 2) v = [Number(parts[0]), Number(parts[1])];
    } catch { /* 无 upstream */ }
    ab = { v, at: Date.now() };
    abCache.set(repo, ab);
  }
  const dirty = await statusEntries(repo);
  // Unmerged entries (merge/rebase conflicts) are what the UI must surface first: keep them
  // ahead of the cap so a large dirty tree can never drop a conflict row from dirtyFiles.
  const unmerged = dirty.filter((e) => isUnmergedXy(e.xy));
  const merged = dirty.filter((e) => !isUnmergedXy(e.xy));
  let operation: RepoOperation = null;
  try { operation = await currentOperation(repo); } catch { operation = null; }
  let conflicts: string[] = [];
  try { conflicts = await unmergedPaths(repo); } catch { conflicts = unmerged.map((e) => e.path); }
  let head: string | null = null;
  try {
    head = (await run(repo, ["rev-parse", "HEAD"], 15_000)).trim() || null;
  } catch { /* 空仓库无 HEAD */ }
  const [bRefs, rRefs, tRefs] = await Promise.all([eachRef("refs/heads", 500), eachRef("refs/remotes", 200), eachRef("refs/tags", 200)]);
  return {
    repo, current, detached, head,
    branches: bRefs.names,
    remotes: rRefs.names,
    tags: tRefs.names,
    branchMeta: { ...bRefs.meta, ...rRefs.meta, ...tRefs.meta },
    aheadBehind: ab.v,
    dirtyCount: dirty.length,
    // Partial staging pick list (cap 200 to bound huge dirty trees; xy drives staged/?? in the UI).
    // Conflicts stay in front so the UI always sees every unmerged path.
    dirtyFiles: [...unmerged, ...merged.slice(0, Math.max(0, 200 - unmerged.length))].map((e) => ({ xy: e.xy, path: e.path })),
    operation,
    conflicts,
  };
}

/**
 * stash 条目文件清单（部分提取勾选用）：tracked = diff name-only（该 stash 的已跟踪改动）；
 * untracked = ls-tree 第三父（仅 -u 入 stash 的条目有）。条目保留不 drop 的提取语义见 stashApply。
 */
export async function stashFiles(cwd: string, index: number): Promise<{ tracked: string[]; untracked: string[] }> {
  const repo = await repoRoot(cwd);
  const ref = stashRef(index);
  let tracked: string[] = [];
  try {
    tracked = (await run(repo, ["diff", "--name-only", "--no-renames", "-z", `${ref}^`, ref], 30_000)).split("\0").filter(Boolean);
  } catch (e) {
    gitErr(e, "stash 文件清单失败");
  }
  let untracked: string[] = [];
  try {
    untracked = (await run(repo, ["ls-tree", "-r", "-z", "--name-only", `${ref}^3`], 30_000)).split("\0").filter(Boolean);
  } catch { /* 该 stash 无未跟踪部分 */ }
  return { tracked, untracked };
}

/**
 * 图谱分页。注意：`git log --graph` 与 `--skip` 不兼容（静默返回空，实测 git 2.48），
 * 改为 --max-count=(skip+count+1) 后本地切片；是否还有下一页用 rev-list --count 判断。
 * ref (optional, graph-view branch filter): defaults to HEAD; --decorate=short always on so the client can draw ref badges.
 */
export async function gitLog(cwd: string, cursor: number, count = 50, ref?: string): Promise<{ lines: string[]; nextCursor: number | null }> {
  const repo = await repoRoot(cwd);
  const wanted = typeof ref === "string" ? ref.trim() : "";
  const rev = wanted && wanted !== "HEAD" ? wanted : "HEAD";
  if (rev !== "HEAD") assertSafeRef(rev, "ref");
  const skip = Number.isInteger(cursor) && cursor > 0 ? cursor : 0;
  const out = await run(repo, ["log", "--graph", "--oneline", "--date-order", "--decorate=short", `--max-count=${skip + count + 1}`, rev], 60_000);
  const all = out.split("\n");
  if (all[all.length - 1] === "") all.pop();
  const lines = all.slice(skip, skip + count);
  let nextCursor: number | null = null;
  if (lines.length === count) {
    try {
      const total = Number((await run(repo, ["rev-list", "--count", rev], 30_000)).trim());
      if (skip + count < total) nextCursor = skip + count;
    } catch { /* 空仓库 */ }
  }
  return { lines, nextCursor };
}

/** checkout 家族统一入口（永不 -f；mode=stash-then-switch 时先 stash 后切） */
export async function gitCheckout(cwd: string, ref: string, mode?: string): Promise<{ ok: true; branch: string }> {
  const repo = await repoRoot(cwd);
  assertSafeRef(ref, "ref");
  return queueRepo(repo, async () => {
    const sha = await resolveCommit(repo, ref);
    // mode=stash-then-switch 是 409 三选一里用户确认后的重入——不再拦，直接 stash 后切
    if (mode !== "stash-then-switch") {
      const conflict = await precheckConflict(repo, sha);
      if (conflict.length > 0) fail(409, "脏文件与目标分支改动重叠", { conflict: true, files: conflict });
    } else {
      try {
        await run(repo, ["stash", "push", "--include-untracked", "-m", "aiti-git-ops: switch to " + ref]);
      } catch (e) {
        gitErr(e, "stash 失败（切换中止，工作区未动）");
      }
    }
    try {
      await run(repo, ["checkout", ref]);
    } catch (e) {
      gitErr(e, "checkout 失败");
    }
    await audit({ repo, cmd: "checkout", ref, mode: mode ?? "direct" });
    changed(repo, "branch", "checkout " + ref);
    return { ok: true as const, branch: ref };
  });
}

export async function gitBranchCreate(cwd: string, name: string, from?: string, checkout = true): Promise<{ ok: true; branch: string }> {
  const repo = await repoRoot(cwd);
  await assertBranchName(repo, name);
  return queueRepo(repo, async () => {
    const fromSha = await resolveCommit(repo, from || "HEAD");
    // 预检豁免（v2）：from === 当前 HEAD 时建并检出永不改文件
    if (checkout && fromSha !== (await headSha(repo))) {
      const conflict = await precheckConflict(repo, fromSha);
      if (conflict.length > 0) fail(409, "脏文件与起点 commit 改动重叠", { conflict: true, files: conflict });
    }
    try {
      if (checkout) await run(repo, ["checkout", "-b", name, fromSha]);
      else await run(repo, ["branch", name, fromSha]);
    } catch (e) {
      gitErr(e, "建分支失败");
    }
    await audit({ repo, cmd: "branch-create", name, from: fromSha, checkout });
    changed(repo, "branch", "create " + name);
    return { ok: true as const, branch: name };
  });
}

export async function gitBranchDelete(cwd: string, name: string, force = false): Promise<{ ok: true }> {
  const repo = await repoRoot(cwd);
  await assertBranchName(repo, name);
  return queueRepo(repo, async () => {
    try {
      await run(repo, force ? ["branch", "-D", name] : ["branch", "-d", name]);
    } catch (e) {
      gitErr(e, force ? "删除失败" : "删除失败（-d 安全删：未合并的分支会被 git 拒绝，可改用强制删除）");
    }
    await audit({ repo, cmd: "branch-delete", name });
    changed(repo, "branch", "delete " + name);
    return { ok: true as const };
  });
}

/** branch -m rename (branch-row-menu plan §3.1): the new name goes through ref-format validation; the old branch must exist. */
export async function gitBranchRename(cwd: string, oldName: string, newName: string): Promise<{ ok: true; branch: string }> {
  const repo = await repoRoot(cwd);
  await assertBranchName(repo, newName);
  return queueRepo(repo, async () => {
    try {
      await run(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${oldName}`]);
    } catch {
      fail(404, `branch not found: ${oldName}`);
    }
    try {
      await run(repo, ["branch", "-m", oldName, newName]);
    } catch (e) {
      gitErr(e, "重命名失败");
    }
    await audit({ repo, cmd: "branch-rename", from: oldName, to: newName });
    changed(repo, "branch", `rename ${oldName} -> ${newName}`);
    return { ok: true as const, branch: newName };
  });
}

/** Read-only merge-base (branch-row-menu plan §3.1): review baseline lookup; every ref passes assertSafeRef. */
export async function gitMergeBase(cwd: string, refs: string[]): Promise<{ sha: string }> {
  const repo = await repoRoot(cwd);
  const list = (Array.isArray(refs) ? refs : [])
    .filter((r) => typeof r === "string" && r.trim())
    .map((r) => assertSafeRef(r.trim(), "ref"));
  if (list.length < 2) fail(400, "merge-base needs at least two refs");
  let sha = "";
  try {
    sha = (await run(repo, ["merge-base", ...list], 30_000)).trim();
  } catch (e) {
    gitErr(e, "merge-base 失败");
  }
  return { sha };
}

export async function gitTags(cwd: string): Promise<{ tags: { name: string; type: string; date: string }[] }> {
  const repo = await repoRoot(cwd);
  const out = await run(repo, ["for-each-ref", "--count=200", "--format=%(refname:short)%09%(objecttype)%09%(creatordate:iso8601)", "refs/tags"], 30_000);
  const tags = out.split("\n").filter(Boolean).map((l) => {
    const [name, type, date] = l.split("\t");
    return { name, type, date };
  });
  return { tags };
}

export async function gitTagCreate(cwd: string, name: string, ref?: string, opts?: { annotate?: boolean; message?: string }): Promise<{ ok: true }> {
  const repo = await repoRoot(cwd);
  await assertBranchName(repo, name, "tag");
  return queueRepo(repo, async () => {
    const args = ["tag"];
    if (opts?.annotate || opts?.message) args.push("-a", "-m", opts?.message || name);
    args.push(name);
    if (ref) args.push(await resolveCommit(repo, ref));
    try {
      await run(repo, args);
    } catch (e) {
      gitErr(e, "建 tag 失败");
    }
    await audit({ repo, cmd: "tag-create", name, ref: ref || "HEAD" });
    changed(repo, "branch", "tag " + name);
    return { ok: true as const };
  });
}

// ── commit 详情 / cherry-pick（图谱 commit 卡，方案 docs/aiti-git-ops-commit-card-plan.md）──

export interface CommitFile { path: string; oldPath?: string; status: string; additions: number; deletions: number }

export interface CommitInfo {
  sha: string;
  author: string;
  email: string;
  date: string;
  subject: string;
  body: string;
  parents: string[];
  /** merge commit（files = 与第一父的 diff） */
  merge: boolean;
  files: CommitFile[];
  additions: number;
  deletions: number;
}

/** 空树 sha（root commit 的 diff base；对象不必存在于 odb，git 特判。sha256 仓库不同——极端边界，报错透出） */
const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

async function commitParents(repo: string, sha: string): Promise<string[]> {
  try {
    return (await run(repo, ["rev-list", "--parents", "-n", "1", sha], 15_000)).trim().split(/\s+/).slice(1).filter(Boolean);
  } catch (e) {
    gitErr(e, "读取 parent 失败");
  }
}

/**
 * commit 文件清单：name-status（状态 + old/new）× numstat（增删行数）两路合并。
 * `-z` rename 记录 token 序（2026-09-19 git 2.48 fixture 实测钉死，勿凭文档记忆改）：
 *   name-status = `R100\0<old>\0<new>\0`；numstat = `<add>\t<del>\t\0<old>\0<new>\0`（path 位空）。
 */
async function commitFileList(repo: string, base: string, sha: string): Promise<CommitFile[]> {
  const statusOut = await run(repo, ["diff", "--name-status", "-z", "-M", base, sha], 30_000).catch((e) => gitErr(e, "读取 commit 状态失败"));
  const numOut = await run(repo, ["diff", "--numstat", "-z", "-M", base, sha], 30_000).catch((e) => gitErr(e, "读取 commit 文件清单失败"));
  const ns: { status: string; path: string; oldPath?: string }[] = [];
  {
    const toks = statusOut.split("\0");
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i];
      if (!t) continue;
      const letter = t[0] || "?";
      const first = toks[++i] ?? "";
      if (letter === "R" || letter === "C") {
        const second = toks[++i] ?? "";
        ns.push({ status: letter, path: second || first, oldPath: second ? first : undefined });
      } else {
        ns.push({ status: letter, path: first });
      }
    }
  }
  const counts = new Map<string, { a: number; d: number }>();
  {
    const toks = numOut.split("\0");
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i];
      if (!t) continue;
      const i1 = t.indexOf("\t");
      const i2 = i1 >= 0 ? t.indexOf("\t", i1 + 1) : -1;
      if (i1 < 0 || i2 < 0) continue; // 防御：畸形记录跳过
      const rec = { a: Number(t.slice(0, i1)) || 0, d: Number(t.slice(i1 + 1, i2)) || 0 };
      const pathPart = t.slice(i2 + 1);
      if (pathPart === "") {
        const oldP = toks[++i] ?? "";
        const newP = toks[++i] ?? "";
        counts.set(oldP, rec);
        counts.set(newP, rec);
      } else {
        counts.set(pathPart, rec);
      }
    }
  }
  return ns.map((e) => {
    const c = counts.get(e.path) ?? counts.get(e.oldPath ?? "") ?? { a: 0, d: 0 };
    return { path: e.path, oldPath: e.oldPath, status: e.status, additions: c.a, deletions: c.d };
  });
}

/** commit 元信息 + 变更文件清单（merge 取第一父 diff——与 GitHub 一致；root commit 对空树） */
export async function gitCommitShow(cwd: string, ref: string): Promise<CommitInfo> {
  const repo = await repoRoot(cwd);
  const sha = await resolveCommit(repo, ref);
  // 字段分隔用 %x1f（单元分隔符）：subject/body 可含 \t 与任意可打印字符
  const meta = await run(repo, ["show", "-s", "--format=%x1f%H%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%b%x1f%P", sha], 15_000).catch((e) => gitErr(e, "读取 commit 失败"));
  const f = meta.split("\x1f");
  const parents = (f[7] ?? "").split(/\s+/).filter(Boolean);
  const base = parents[0] || EMPTY_TREE_SHA;
  const files = await commitFileList(repo, base, sha);
  return {
    sha,
    author: f[2] ?? "",
    email: f[3] ?? "",
    date: f[4] ?? "",
    subject: f[5] ?? "",
    body: (f[6] ?? "").replace(/\n$/, ""),
    parents,
    merge: parents.length > 1,
    files,
    additions: files.reduce((s, x) => s + x.additions, 0),
    deletions: files.reduce((s, x) => s + x.deletions, 0),
  };
}

/** 单文件 patch 面板内嵌查看上限（截断在行边界；完整审阅引导跳 aiti-git-review） */
const COMMIT_DIFF_MAX_BYTES = 400 * 1024;

export async function gitCommitDiff(cwd: string, ref: string, paths: unknown): Promise<{ patch: string; truncated: boolean }> {
  const repo = await repoRoot(cwd);
  const sha = await resolveCommit(repo, ref);
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > 4) fail(400, "paths 必须是 1-4 个文件路径（rename 传 [新路径, 旧路径]）");
  const rels = paths.map((p) => {
    if (typeof p !== "string" || !p) fail(400, "path 必须是非空字符串");
    try {
      return safeRel(repo, p);
    } catch {
      fail(400, "路径越界: " + p);
    }
  });
  const parents = await commitParents(repo, sha);
  const base = parents[0] || EMPTY_TREE_SHA;
  let out = "";
  try {
    out = await run(repo, ["diff", base, sha, "--", ...rels], 60_000);
  } catch (e) {
    gitErr(e, "读取 diff 失败");
  }
  const buf = Buffer.from(out, "utf8");
  if (buf.length <= COMMIT_DIFF_MAX_BYTES) return { patch: out, truncated: false };
  const cut = buf.subarray(0, COMMIT_DIFF_MAX_BYTES).toString("utf8");
  const nl = cut.lastIndexOf("\n");
  return { patch: (nl > 0 ? cut.slice(0, nl) : cut) + "\n…（已截断）", truncated: true };
}

/**
 * cherry-pick 到当前分支。冲突（CHERRY_PICK_HEAD 在位）→ 409 + 未合并文件清单——
 * 仓库留在 cherry-pick 中间态，UI 必须给出 abort 出口（opts.abort → --abort）。
 */
export async function gitCherryPick(cwd: string, ref: string, opts?: { abort?: boolean }): Promise<{ ok: true; sha?: string }> {
  const repo = await repoRoot(cwd);
  return queueRepo(repo, async () => {
    if (opts?.abort) {
      try {
        await run(repo, ["cherry-pick", "--abort"]);
      } catch (e) {
        gitErr(e, "终止 cherry-pick 失败（没有进行中的 cherry-pick？）");
      }
      await audit({ repo, cmd: "cherry-pick-abort" });
      changed(repo, "commit", "cherry-pick abort");
      return { ok: true as const };
    }
    const sha = await resolveCommit(repo, ref);
    try {
      await run(repo, ["cherry-pick", sha]);
    } catch (e) {
      const inPick = await run(repo, ["rev-parse", "--verify", "-q", "CHERRY_PICK_HEAD"], 15_000).then(() => true, () => false);
      if (inPick) {
        const files = (await run(repo, ["diff", "--name-only", "--diff-filter=U", "-z"], 30_000)).split("\0").filter(Boolean);
        fail(409, "cherry-pick 冲突（可用「终止 cherry-pick」回到原状）", { conflict: true, files });
      }
      gitErr(e, "cherry-pick 失败（工作区有未提交改动？）");
    }
    await audit({ repo, cmd: "cherry-pick", sha });
    changed(repo, "commit", "cherry-pick " + sha.slice(0, 8));
    return { ok: true as const, sha };
  });
}

// ── 暂存 / 丢弃 / 提交 ──────────────────────────────────────────────────────

const relPaths = (repo: string, paths: unknown): string[] => {
  if (!Array.isArray(paths) || paths.length === 0) fail(400, "paths 必须是非空数组");
  return paths.map((p) => {
    if (typeof p !== "string") fail(400, "path 必须是字符串");
    try {
      return safeRel(repo, p);
    } catch {
      fail(400, "路径越界: " + p);
    }
  });
};

/** OS-native rel path → git pathspec form. Git always reports "/" separators; a backslash is
 *  a separator only on Windows (on POSIX it is a legal filename char and must stay literal). */
export function toGitPath(p: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? p.replace(/\\/g, "/") : p;
}

/** Nested dedup: when ["dir", "dir/f.txt"] are selected, drop dir/f.txt (moving dir makes the
 *  child path disappear). Comparison is slash-normalized: git paths use "/" while relPaths is
 *  OS-native ("\\" on Windows), and a missed pair would quarantine the same tree twice (the
 *  second move fails with ENOENT). */
function dedupNested(paths: string[]): string[] {
  const sorted = [...paths].sort();
  const out: string[] = [];
  let kept = ""; // normalized last kept path
  for (const p of sorted) {
    const n = stripTrailingSlashes(toGitPath(p));
    if (out.length === 0 || !(n === kept || n.startsWith(kept + "/"))) { out.push(p); kept = n; }
  }
  return out;
}

/** 旧 git（<2.23）无 restore 时的回退：reset（index）/ checkout（worktree）等价形态 */
async function restoreOrLegacy(repo: string, trackedArgs: string[][], legacyArgs: string[][]): Promise<void> {
  try {
    for (const a of trackedArgs) await run(repo, a);
  } catch (e) {
    if (!looksLikeUnknownOption(e)) gitErr(e, "git restore 失败");
    for (const a of legacyArgs) await run(repo, a);
  }
}

/**
 * Resolve one conflicted path by taking one side wholesale (`git checkout --ours/--theirs`
 * + `git add`). When the chosen side deleted the file, the deletion is staged instead.
 * `--ours` = index stage 2 (HEAD side), `--theirs` = index stage 3 (incoming side).
 */
export async function gitResolveConflict(cwd: string, path: string, side: "ours" | "theirs"): Promise<{ ok: true; path: string }> {
  if (side !== "ours" && side !== "theirs") fail(400, "side 必须为 ours 或 theirs");
  const repo = await repoRoot(cwd);
  const rel = relPaths(repo, [path])[0];
  const gitRel = toGitPath(rel);
  return queueRepo(repo, async () => {
    const unmerged = await unmergedPaths(repo);
    if (!unmerged.includes(gitRel)) fail(409, "该文件当前不是冲突文件：" + gitRel);
    const stage = side === "ours" ? "2" : "3";
    const stageRows = (await run(repo, ["ls-files", "-u", "-z", "--", gitRel], 15_000)).split("\0").filter(Boolean);
    const hasStage = stageRows.some((tok) => {
      const m = /^\S+ \S+ (\d)\t/.exec(tok);
      return !!m && m[1] === stage;
    });
    if (hasStage) {
      try { await run(repo, ["checkout", `--${side}`, "--", gitRel], 30_000); } catch (e) { gitErr(e, `采用 ${side} 版本失败`); }
      try { await run(repo, ["add", "--", gitRel], 30_000); } catch (e) { gitErr(e, "标记冲突已解决失败"); }
    } else {
      // The chosen side removed the file: record that deletion as the resolution.
      try { await run(repo, ["rm", "-f", "--ignore-unmatch", "--", gitRel], 30_000); } catch (e) { gitErr(e, "采用删除版本失败"); }
    }
    await audit({ repo, cmd: "resolve-conflict", path: gitRel, side });
    changed(repo, "stage", `resolve ${gitRel} (${side})`);
    return { ok: true as const, path: gitRel };
  });
}

/** Run a git command with a no-op editor so continue commands never hang on an interactive editor. */
const runNoEditor = (repo: string, args: string[]) => execFileAsync("git", args, {
  windowsHide: true, cwd: repo, timeoutMs: 120_000,
  env: { ...process.env, GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true", GIT_TERMINAL_PROMPT: "0" },
});

/** Continue the in-progress operation once every conflict is resolved (merge/rebase/cherry-pick/revert/am). */
export async function gitContinueOp(cwd: string): Promise<{ ok: true; operation: Exclude<RepoOperation, null> }> {
  const repo = await repoRoot(cwd);
  return queueRepo(repo, async () => {
    const op = await currentOperation(repo);
    if (!op) fail(409, "没有进行中的合并 / 变基 / 挑拣 / 还原操作");
    const left = await unmergedPaths(repo);
    if (left.length > 0) fail(409, `还有 ${left.length} 个冲突文件未解决`, { conflict: true, files: left });
    let commandError: unknown = null;
    try {
      if (op === "merge") {
        try {
          await runNoEditor(repo, ["merge", "--continue"]);
        } catch (e) {
          // Git < 2.12 has no `merge --continue`: finish with the prepared merge message instead.
          if (!looksLikeUnknownOption(e)) throw e;
          await runNoEditor(repo, ["commit", "--no-edit"]);
        }
      } else if (op === "rebase") {
        await runNoEditor(repo, ["rebase", "--continue"]);
      } else if (op === "am") {
        await runNoEditor(repo, ["am", "--continue"]);
      } else if (op === "cherry-pick") {
        await runNoEditor(repo, ["cherry-pick", "--continue"]);
      } else {
        await runNoEditor(repo, ["revert", "--continue"]);
      }
    } catch (e) {
      commandError = e;
    }
    if (commandError) {
      // Rebase/cherry-pick can land on the next commit's conflict: report the fresh conflict set.
      const remaining = await unmergedPaths(repo).catch(() => []);
      const after = await currentOperation(repo).catch(() => null);
      if (remaining.length > 0 && after) {
        fail(409, `继续 ${op} 时遇到新的冲突，还有 ${remaining.length} 个文件待解决`, { conflict: true, files: remaining });
      }
      gitErr(commandError, `继续 ${op} 失败`);
    }
    await audit({ repo, cmd: "op-continue", operation: op });
    changed(repo, "commit", `${op} continue`);
    return { ok: true as const, operation: op };
  });
}

/** Abort the in-progress operation, restoring the pre-operation worktree (conflicts discarded). */
export async function gitAbortOp(cwd: string): Promise<{ ok: true; operation: Exclude<RepoOperation, null> }> {
  const repo = await repoRoot(cwd);
  return queueRepo(repo, async () => {
    const op = await currentOperation(repo);
    if (!op) fail(409, "没有进行中的合并 / 变基 / 挑拣 / 还原操作");
    const args = op === "merge" ? ["merge", "--abort"]
      : op === "rebase" ? ["rebase", "--abort"]
      : op === "am" ? ["am", "--abort"]
      : op === "cherry-pick" ? ["cherry-pick", "--abort"]
      : ["revert", "--abort"];
    try { await run(repo, args, 120_000); } catch (e) { gitErr(e, `中止 ${op} 失败`); }
    await audit({ repo, cmd: "op-abort", operation: op });
    changed(repo, "commit", `${op} abort`);
    return { ok: true as const, operation: op };
  });
}

export async function gitStage(cwd: string, paths: string[]): Promise<{ ok: true }> {
  const repo = await repoRoot(cwd);
  const rels = relPaths(repo, paths);
  return queueRepo(repo, async () => {
    try {
      await run(repo, ["add", "--", ...rels]);
    } catch (e) {
      gitErr(e, "暂存失败");
    }
    await audit({ repo, cmd: "stage", paths: rels });
    changed(repo, "stage", `stage ${rels.length} 文件`);
    return { ok: true as const };
  });
}

export async function gitUnstage(cwd: string, paths: string[]): Promise<{ ok: true }> {
  const repo = await repoRoot(cwd);
  const rels = relPaths(repo, paths);
  return queueRepo(repo, async () => {
    await restoreOrLegacy(repo, [["restore", "--staged", "--", ...rels]], [["reset", "-q", "--", ...rels]]);
    await audit({ repo, cmd: "unstage", paths: rels });
    changed(repo, "stage", `unstage ${rels.length} 文件`);
    return { ok: true as const };
  });
}

/**
 * 丢弃工作区改动（IDE 语义：暂存区+工作区一起丢）。
 * 全版本原语组合（不依赖 restore——Apple Git 2.24 的 restore --worktree --staged
 * 无 --source 时 worktree 从 index 取内容，新增文件删不掉，实测 mac）：
 *   reset -q（全部 unstage）→ ls-tree HEAD 分流：在 HEAD 的 checkout 恢复内容；
 *   不在 HEAD（staged 新增）的 fs.rm 删文件。untracked 整树搬隔离区（EXDEV 回退 cp+rm）。
 */
export async function gitDiscard(cwd: string, paths: string[]): Promise<{ ok: true; quarantined: string[] }> {
  const repo = await repoRoot(cwd);
  const rels = dedupNested(relPaths(repo, paths));
  return queueRepo(repo, async () => {
    // Every git-facing arg goes through toGitPath: git paths are "/"-separated, relPaths is
    // OS-native ("\\" on Windows).
    const gitRels = new Map(rels.map((p) => [p, toGitPath(p)]));
    const entries = await statusEntries(repo);
    // -uall lists untracked content per file, so a discarded directory matches through its
    // descendants (dedupNested keeps the dir itself). Normalize separators: git paths are
    // "/" while relPaths is OS-native ("\\" on Windows).
    const untrackedPaths = entries.filter((e) => e.xy === "??").map((e) => e.path); // status -z paths are already git form
    const isUntracked = (rel: string) => {
      const r = stripTrailingSlashes(toGitPath(rel));
      return untrackedPaths.some((p) => p === r || p.startsWith(r + "/"));
    };
    const tracked: string[] = [];
    const untracked: string[] = [];
    for (const rel of rels) {
      if (isUntracked(rel)) untracked.push(rel);
      else tracked.push(rel);
    }
    const quarantined: string[] = [];
    if (tracked.length > 0) {
      await run(repo, ["reset", "-q", "--", ...tracked.map((p) => gitRels.get(p) ?? p)]);
      let headFiles = new Set<string>();
      try {
        const ls = await run(repo, ["ls-tree", "-r", "-z", "--name-only", "HEAD"], 30_000);
        headFiles = new Set(ls.split("\0").filter(Boolean));
      } catch { /* 空仓库无 HEAD：tracked 全是新增 */ }
      // Compare in git form (toGitPath) or a modified nested file is mistaken for a staged
      // new file and DELETED instead of restored (win32: M under a subdir → rm).
      const inHead = tracked.filter((p) => headFiles.has(gitRels.get(p) ?? p));
      const added = tracked.filter((p) => !headFiles.has(gitRels.get(p) ?? p));
      if (inHead.length > 0) {
        try {
          await run(repo, ["checkout", "--", ...inHead.map((p) => gitRels.get(p) ?? p)]);
        } catch (e) {
          gitErr(e, "丢弃已跟踪文件改动失败");
        }
      }
      for (const p of added) {
        await rm(join(repo, p), { force: true, recursive: false });
      }
    }
    if (untracked.length > 0) {
      if (!cacheDir) fail(500, "cacheDir 未配置，无法隔离未跟踪文件");
      const ts = Date.now();
      for (const rel of untracked) {
        const src = join(repo, rel);
        const dest = join(quarantineRoot(), String(ts), rel);
        await mkdir(dirname(dest), { recursive: true });
        try {
          await rename(src, dest);
        } catch (e) {
          if ((e as { code?: string })?.code === "EXDEV") {
            await cp(src, dest, { recursive: true, errorOnExist: true, force: false });
            await rm(src, { recursive: true, force: true });
          } else {
            gitErr(e, "隔离区搬移失败: " + rel);
          }
        }
        quarantined.push(dest);
      }
    }
    await audit({ repo, cmd: "discard", paths: rels, quarantined });
    changed(repo, "stage", `discard ${rels.length} 文件`);
    return { ok: true as const, quarantined };
  });
}

/**
 * 将路径追加进仓库 .gitignore（变更列表「加入 .gitignore」动作，主要面向 untracked 新文件）。
 * 规则：条目 = 相对仓库根的正斜杠路径（.gitignore 在根，相对语义精确命中）；
 * 已存在等值行（trim 后比对）则跳过；原文件末尾无换行时先补换行再追加。
 */
export async function gitIgnoreAdd(cwd: string, paths: string[]): Promise<{ ok: true; added: string[]; skipped: string[] }> {
  const repo = await repoRoot(cwd);
  const rels = relPaths(repo, paths);
  return queueRepo(repo, async () => {
    const giPath = join(repo, ".gitignore");
    let existing = "";
    try {
      existing = await readFile(giPath, "utf8");
    } catch { /* 无 .gitignore：新建 */ }
    const lines = new Set(existing.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
    const added: string[] = [];
    const skipped: string[] = [];
    // A file without a trailing newline would glue the first new entry onto its last line.
    // Prepend the missing newline to the appended payload so the existing content stays untouched.
    const needsNewline = existing.length > 0 && !existing.endsWith("\n");
    for (const rel of rels) {
      const entry = rel.replace(/\\/g, "/");
      if (lines.has(entry)) {
        skipped.push(entry);
        continue;
      }
      lines.add(entry);
      added.push(entry);
    }
    if (added.length > 0 || needsNewline) {
      await appendFile(giPath, (needsNewline ? "\n" : "") + added.map((e) => e + "\n").join(""), "utf8");
      if (added.length > 0) await audit({ repo, cmd: "ignore-add", paths: added });
      changed(repo, "stage", added.length > 0 ? `ignore +${added.length}` : "ignore: trailing newline");
    }
    return { ok: true as const, added, skipped };
  });
}

export async function gitCommit(cwd: string, message?: string, amend = false): Promise<{ ok: true; sha: string; summary: string }> {
  const repo = await repoRoot(cwd);
  if (!amend && (!message || typeof message !== "string")) fail(400, "缺少提交消息");
  return queueRepo(repo, async () => {
    const args = ["commit"];
    if (amend) {
      args.push("--amend");
      if (message) args.push("-m", message);
      else args.push("--no-edit");
    } else args.push("-m", message as string);
    try {
      await run(repo, args);
    } catch (e) {
      gitErr(e, "提交失败（无暂存内容？）");
    }
    const sha = (await run(repo, ["rev-parse", "HEAD"], 15_000)).trim();
    const summary = (await run(repo, ["log", "-1", "--pretty=%s"], 15_000)).trim();
    await audit({ repo, cmd: "commit", sha, message: summary });
    changed(repo, "commit", "commit: " + summary);
    return { ok: true as const, sha, summary };
  });
}

// ── plan 逐组执行（断点续跑） ────────────────────────────────────────────────

export interface PlanGroup { files: string[]; message: string }

export async function gitPlanExecute(cwd: string, groups: PlanGroup[]): Promise<{ ok: boolean; completed: number; failedGroup: number | null; shas: string[]; error?: string }> {
  const repo = await repoRoot(cwd);
  if (!Array.isArray(groups) || groups.length === 0) fail(400, "groups 必须是非空数组");
  return queueRepo(repo, async () => {
    const shas: string[] = [];
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      if (!g || !Array.isArray(g.files) || g.files.length === 0 || !g.message) {
        return { ok: false, completed: i, failedGroup: i, shas, error: `第 ${i + 1} 组格式非法（files 非空 + message 必填）` };
      }
      const rels = relPaths(repo, g.files);
      try {
        await run(repo, ["add", "--", ...rels]);
        await run(repo, ["commit", "-m", g.message]);
        shas.push((await run(repo, ["rev-parse", "HEAD"], 15_000)).trim());
      } catch (e) {
        const err = e as { stderr?: string; message?: string };
        await audit({ repo, cmd: "plan-execute", failedGroup: i, error: err.stderr || err.message });
        return { ok: false, completed: i, failedGroup: i, shas, error: String(err.stderr || err.message || "").split("\n")[0] };
      }
    }
    await audit({ repo, cmd: "plan-execute", groups: groups.length, shas });
    changed(repo, "commit", `plan execute ${groups.length} 组`);
    return { ok: true, completed: groups.length, failedGroup: null, shas };
  });
}

/** 回滚本计划 = reset --mixed <baseHEAD>（仅显式按钮调用；禁 --hard） */
export async function gitPlanRollback(cwd: string, baseHEAD: string): Promise<{ ok: true }> {
  const repo = await repoRoot(cwd);
  return queueRepo(repo, async () => {
    const sha = await resolveCommit(repo, baseHEAD);
    try {
      await run(repo, ["reset", "--mixed", sha]);
    } catch (e) {
      gitErr(e, "回滚失败");
    }
    await audit({ repo, cmd: "plan-rollback", baseHEAD: sha });
    changed(repo, "commit", "plan rollback");
    return { ok: true as const };
  });
}

// ── stash 家族 ──────────────────────────────────────────────────────────────

const stashRef = (index: number) => {
  if (!Number.isInteger(index) || index < 0) fail(400, "index 必须是非负整数");
  return `stash@{${index}}`;
};

export async function stashList(cwd: string): Promise<{ items: { ref: string; sha: string; date: string; message: string }[] }> {
  const repo = await repoRoot(cwd);
  let out = "";
  try {
    // -z：记录 NUL 结尾（消息可含任意字符不串行）；%s 为 subject（无换行），\t 分隔前 3 字段
    out = await run(repo, ["stash", "list", "-z", "--date=iso", "--pretty=format:%gd%x09%H%x09%cd%x09%s"], 30_000);
  } catch (e) {
    gitErr(e, "stash list 失败");
  }
  const items = out.split("\0").filter(Boolean).map((rec) => {
    const parts = rec.split("\t");
    return { ref: parts[0], sha: parts[1], date: parts[2], message: parts.slice(3).join("\t") };
  });
  return { items };
}

export async function stashPush(cwd: string, opts: { message?: string; includeUntracked?: boolean; paths?: string[] }): Promise<{ ok: true; hadChanges: boolean }> {
  const repo = await repoRoot(cwd);
  return queueRepo(repo, async () => {
    const args = ["stash", "push"];
    if (opts.includeUntracked) args.push("--include-untracked");
    if (opts.message) args.push("-m", opts.message);
    let rels: string[] | null = null;
    if (opts.paths) {
      rels = relPaths(repo, opts.paths);
      args.push("--", ...rels);
    }
    // 失败必须透传（pathspec 不匹配/锁冲突等）——静默 ok 会让 UI 误报「已暂存」
    let out = "";
    try {
      out = await run(repo, args);
    } catch (e) {
      gitErr(e, "stash push 失败");
    }
    const hadChanges = !/No local changes to save/i.test(out);
    await audit({ repo, cmd: "stash-push", paths: rels ?? "(all)", hadChanges });
    if (hadChanges) changed(repo, "stash", "stash push");
    return { ok: true as const, hadChanges };
  });
}

export async function stashApply(cwd: string, index: number, opts: { pop?: boolean; paths?: string[] }): Promise<{ ok: true }> {
  const repo = await repoRoot(cwd);
  const ref = stashRef(index);
  return queueRepo(repo, async () => {
    if (opts.paths) {
      // 部分提取：tracked restore --source（旧 git 回退 checkout <ref> --）；
      // untracked checkout <stash>^3（第三父）；条目保留不 drop
      const rels = dedupNested(relPaths(repo, opts.paths));
      // ls-tree lists git-form paths ("/") while rels are OS-native — compare in git form.
      const wanted = new Set(rels.map((p) => toGitPath(p)));
      const untracked = new Set<string>();
      try {
        const ls = await run(repo, ["ls-tree", "-r", "-z", "--name-only", `${ref}^3`], 30_000);
        for (const l of ls.split("\0").filter(Boolean)) if (wanted.has(l)) untracked.add(l);
      } catch { /* 该 stash 无未跟踪部分 */ }
      const tracked = rels.filter((p) => !untracked.has(toGitPath(p)));
      await restoreOrLegacy(
        repo,
        tracked.length > 0 ? [["restore", "--source", ref, "--", ...tracked]] : [],
        tracked.length > 0 ? [["checkout", ref, "--", ...tracked]] : [],
      );
      for (const p of untracked) {
        try {
          await run(repo, ["checkout", `${ref}^3`, "--", p]);
        } catch (e) {
          gitErr(e, "部分提取失败: " + p);
        }
      }
      await audit({ repo, cmd: "stash-apply", index, paths: rels, partial: true });
      changed(repo, "stash", "stash apply (partial)");
      return { ok: true as const };
    }
    try {
      await run(repo, opts.pop ? ["stash", "pop", ref] : ["stash", "apply", ref]);
    } catch (e) {
      // pop 冲突时 git 自动保留条目——错误透传给 UI 引导「从 stash 建分支」
      gitErr(e, (opts.pop ? "pop" : "apply") + " 失败（冲突时条目保留）");
    }
    await audit({ repo, cmd: "stash-apply", index, pop: !!opts.pop });
    changed(repo, "stash", opts.pop ? "stash pop" : "stash apply");
    return { ok: true as const };
  });
}

export async function stashDrop(cwd: string, index: number): Promise<{ ok: true; sha: string }> {
  const repo = await repoRoot(cwd);
  const ref = stashRef(index);
  return queueRepo(repo, async () => {
    // locale 无关的 sha 来源：drop 前解析（drop 后该 ref 已清，rev-parse 必失败；
    // 输出括号在本地化 git 下是全角「（）」，半角正则不可依赖——只作补充）。
    let sha = "";
    try { sha = (await run(repo, ["rev-parse", ref], 10_000)).trim(); } catch { /* 无此条目 */ }
    let out = "";
    try {
      out = await run(repo, ["stash", "drop", ref]);
    } catch (e) {
      gitErr(e, "drop 失败");
    }
    if (!sha) sha = (out.match(/\(([0-9a-f]{7,40})\)/))?.[1] ?? "";
    await audit({ repo, cmd: "stash-drop", index, sha });
    changed(repo, "stash", "stash drop");
    return { ok: true as const, sha };
  });
}

export async function stashBranch(cwd: string, index: number, name: string): Promise<{ ok: true }> {
  const repo = await repoRoot(cwd);
  const ref = stashRef(index);
  await assertBranchName(repo, name);
  return queueRepo(repo, async () => {
    try {
      await run(repo, ["stash", "branch", name, ref]);
    } catch (e) {
      gitErr(e, "stash branch 失败");
    }
    await audit({ repo, cmd: "stash-branch", index, name });
    changed(repo, "stash", "stash branch " + name);
    return { ok: true as const };
  });
}

// ── init / remotes / safety snapshots ───────────────────────────────────────

export interface RemoteInfo { name: string; fetchUrl: string; pushUrl: string; fetchUrls: string[]; pushUrls: string[] }

/** cwd must be an existing absolute directory (init has no repository yet). */
async function dirOnly(cwd: string): Promise<string> {
  if (!cwd || typeof cwd !== "string" || !isAbsolute(cwd)) fail(400, "cwd 必须是绝对路径");
  try {
    const s = await stat(cwd);
    if (!s.isDirectory()) fail(400, "cwd 不是目录: " + cwd);
  } catch (e) {
    if ((e as GitOpsFail)?.status === 400) throw e;
    fail(400, "目录不存在: " + cwd);
  }
  return cwd;
}

export async function gitInit(cwd: string, opts: { initialBranch?: string } = {}): Promise<{ ok: true; repo: string; branch: string | null }> {
  const dir = await dirOnly(cwd);
  // `--show-toplevel` fails inside a bare repo (no worktree) while we are still inside git;
  // `--git-dir` is the reliable inside-a-repository probe.
  let inside: string | null = null;
  try { inside = (await run(dir, ["rev-parse", "--git-dir"], 15_000)).trim() || null; } catch { /* not a repo */ }
  if (inside) {
    const top = await run(dir, ["rev-parse", "--show-toplevel"], 15_000).then((s) => s.trim(), () => inside);
    fail(409, "已在 git 仓库内: " + top);
  }
  const dotGit = join(dir, ".git");
  let hasDotGit = false;
  try { await stat(dotGit); hasDotGit = true; } catch { /* absent */ }
  if (hasDotGit) fail(409, "目录已有 .git（不 re-init）: " + dotGit);

  const branch = typeof opts.initialBranch === "string" ? opts.initialBranch.trim() : "";
  if (branch) {
    assertSafeRef(branch, "分支名");
    try { await run(dir, ["check-ref-format", "--branch", branch], 15_000); }
    catch { fail(400, `非法分支名: ${JSON.stringify(branch)}`); }
  }
  try {
    if (branch) {
      try {
        await run(dir, ["init", "-b", branch], 60_000);
      } catch (e) {
        if (!looksLikeUnknownOption(e)) gitErr(e, "git init 失败");
        // old git (<2.28) has no -b: init then point the unborn HEAD at the branch
        await run(dir, ["init"], 60_000);
        await run(dir, ["symbolic-ref", "HEAD", "refs/heads/" + branch], 15_000);
      }
    } else {
      await run(dir, ["init"], 60_000);
    }
  } catch (e) {
    if ((e as GitOpsFail)?.status) throw e;
    gitErr(e, "git init 失败");
  }
  const repo = (await run(dir, ["rev-parse", "--show-toplevel"], 15_000)).trim() || dir;
  let current: string | null = null;
  try { current = (await run(repo, ["symbolic-ref", "--short", "HEAD"], 15_000)).trim() || null; } catch { /* detached (impossible here) */ }
  await audit({ repo, cmd: "init", branch: current || branch || null });
  changed(repo, "init", "init" + (current ? " " + current : ""));
  return { ok: true as const, repo, branch: current || branch || null };
}

async function remoteListAt(repo: string): Promise<RemoteInfo[]> {
  const out = await run(repo, ["remote", "-v"], 15_000);
  return parseRemoteV(out).map((r) => ({
    ...r,
    fetchUrl: r.fetchUrls[0] ?? "",
    pushUrl: r.pushUrls[0] ?? "",
  }));
}

const redactRemotes = (remotes: RemoteInfo[]) => remotes.map((r) => ({
  name: r.name,
  fetchUrl: redactUrl(r.fetchUrl),
  pushUrl: redactUrl(r.pushUrl),
  fetchUrls: r.fetchUrls.map(redactUrl),
  pushUrls: r.pushUrls.map(redactUrl),
}));

export async function gitRemoteList(cwd: string): Promise<{ remotes: RemoteInfo[] }> {
  const repo = await repoRoot(cwd);
  return { remotes: await remoteListAt(repo) };
}

async function listRemoteNames(repo: string): Promise<string[]> {
  const out = await run(repo, ["remote"], 15_000);
  return out.split("\n").map((s) => s.trim()).filter(Boolean);
}

async function assertExistingRemote(repo: string, name: string): Promise<string> {
  assertSafeRef(name, "remote");
  const names = await listRemoteNames(repo);
  if (!names.includes(name)) fail(404, "remote 不存在: " + name);
  return name;
}

export async function gitRemoteAdd(cwd: string, name: string, url: string): Promise<{ ok: true }> {
  const repo = await repoRoot(cwd);
  assertSafeRef(name, "remote");
  assertRemoteUrl(url);
  return queueRepo(repo, async () => {
    if ((await listRemoteNames(repo)).includes(name)) fail(409, "remote 已存在: " + name);
    try { await run(repo, ["remote", "add", "--", name, url], 60_000); } catch (e) { gitErr(e, "remote add 失败"); }
    await audit({ repo, cmd: "remote-add", name, url: redactUrl(url) });
    changed(repo, "remote", "remote add " + name);
    return { ok: true as const };
  });
}

export async function gitRemoteRename(cwd: string, name: string, newName: string): Promise<{ ok: true }> {
  const repo = await repoRoot(cwd);
  assertSafeRef(newName, "remote 名");
  return queueRepo(repo, async () => {
    const before = await remoteListAt(repo);
    await assertExistingRemote(repo, name);
    if (name === newName) return { ok: true as const };
    if (before.some((r) => r.name === newName)) fail(409, "remote 已存在: " + newName);
    try { await run(repo, ["remote", "rename", "--", name, newName], 60_000); } catch (e) { gitErr(e, "remote rename 失败"); }
    await audit({ repo, cmd: "remote-rename", name, newName, before: redactRemotes(before) });
    changed(repo, "remote", `remote rename ${name} -> ${newName}`);
    return { ok: true as const };
  });
}

export async function gitRemoteSetUrl(cwd: string, name: string, url: string, opts: { push?: boolean; clear?: boolean } = {}): Promise<{ ok: true }> {
  const repo = await repoRoot(cwd);
  return queueRepo(repo, async () => {
    const before = await remoteListAt(repo);
    await assertExistingRemote(repo, name);
    if (opts.clear) {
      if (!opts.push) fail(400, "clear 只支持 push URL");
      const key = `remote.${name}.pushurl`;
      const has = await run(repo, ["config", "--get-all", key], 15_000).then((s) => s.trim() !== "", () => false);
      if (has) {
        try { await run(repo, ["config", "--unset-all", key], 15_000); } catch (e) { gitErr(e, "清理 push URL 失败"); }
      }
    } else {
      assertRemoteUrl(url);
      const args = ["remote", "set-url"];
      if (opts.push) args.push("--push");
      args.push("--", name, url);
      try { await run(repo, args, 60_000); } catch (e) { gitErr(e, "remote set-url 失败"); }
    }
    await audit({ repo, cmd: "remote-set-url", name, push: !!opts.push, clear: !!opts.clear, url: redactUrl(url), before: redactRemotes(before) });
    changed(repo, "remote", "remote set-url " + name);
    return { ok: true as const };
  });
}

export async function gitRemoteRemove(cwd: string, name: string): Promise<{ ok: true }> {
  const repo = await repoRoot(cwd);
  return queueRepo(repo, async () => {
    const before = await remoteListAt(repo);
    await assertExistingRemote(repo, name);
    try { await run(repo, ["remote", "remove", "--", name], 60_000); } catch (e) { gitErr(e, "remote remove 失败"); }
    await audit({ repo, cmd: "remote-remove", name, before: redactRemotes(before) });
    changed(repo, "remote", "remote remove " + name);
    return { ok: true as const };
  });
}

// ── lightweight safety snapshots (stash create + hidden ref, no second object store) ──

const BACKUP_NS = "refs/aiti/git-ops/backup/";
const BACKUP_KEEP = 10;
const stampLocal = (): string => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};
const rand4 = (): string => Math.random().toString(36).slice(2, 6);

export interface SafetySnapshot { ref: string | null; sha: string | null; detachedBranch?: string }

async function listBackupRefs(repo: string): Promise<string[]> {
  const out = await run(repo, ["for-each-ref", "--sort=-creatordate", "--format=%(refname)", BACKUP_NS], 15_000);
  return out.split("\n").map((s) => s.trim()).filter(Boolean);
}

/** Keep `keepRef` (when given) plus the newest refs up to keepMax; delete the rest. */
async function pruneBackups(repo: string, keepRef: string | null, keepMax: number): Promise<void> {
  const refs = await listBackupRefs(repo);
  const ordered = keepRef && refs.includes(keepRef) ? [keepRef, ...refs.filter((r) => r !== keepRef)] : refs;
  for (const ref of ordered.slice(keepMax)) {
    await run(repo, ["update-ref", "-d", ref], 15_000).catch(() => {});
  }
}

/**
 * Cheap snapshot of tracked worktree + index state: `git stash create` writes only changed
 * blobs (unchanged files reuse the existing object DB), then a hidden ref keeps the commit.
 * Does not touch HEAD/index/worktree, does not write refs/stash, and does not create a second
 * object store. Detached HEAD additionally gets a visible backup branch before pull moves it.
 */
async function snapshotWorktree(repo: string, label: string): Promise<SafetySnapshot> {
  let detached = false;
  try { await run(repo, ["symbolic-ref", "--quiet", "HEAD"], 15_000); } catch { detached = true; }
  const head = await run(repo, ["rev-parse", "--verify", "HEAD"], 15_000).then((s) => s.trim(), () => "");
  let detachedBranch: string | undefined;
  if (detached && head) {
    const base = "backup/detached-" + stampLocal();
    let name = base;
    for (let n = 2; await run(repo, ["show-ref", "--verify", "--quiet", "refs/heads/" + name], 15_000).then(() => true, () => false); n++) name = base + "-" + n;
    try { await run(repo, ["branch", name, head], 15_000); } catch (e) { gitErr(e, "创建 detached 备份分支失败（pull 已中止）"); }
    detachedBranch = name;
  }
  if (!head) return { ref: null, sha: null, detachedBranch }; // unborn HEAD: nothing tracked can be lost
  let sha = "";
  try {
    sha = (await run(repo, ["-c", "user.name=aiti-git-ops", "-c", "user.email=aiti@local", "stash", "create"], 120_000)).trim();
  } catch (e) {
    gitErr(e, "创建安全快照失败（pull 已中止）");
  }
  if (!sha) return { ref: null, sha: head, detachedBranch }; // clean worktree: HEAD is the snapshot
  const ref = BACKUP_NS + stampLocal() + "-" + rand4();
  await run(repo, ["update-ref", ref, sha], 15_000);
  return { ref, sha, detachedBranch };
}

// ── 远端同步 ────────────────────────────────────────────────────────────────

async function currentBranch(repo: string): Promise<string> {
  try {
    return (await run(repo, ["symbolic-ref", "--short", "HEAD"], 15_000)).trim();
  } catch {
    fail(400, "detached HEAD，无法同步");
  }
}

export async function gitPush(cwd: string, opts: { remote?: string; branch?: string; setUpstream?: boolean; force?: boolean; fromHead?: boolean }): Promise<{ ok: true; output: string }> {
  const repo = await repoRoot(cwd);
  return queueRepo(repo, async () => {
    const remote = assertSafeRef(opts.remote || "origin", "remote");
    await assertExistingRemote(repo, remote);
    const headBranch = await run(repo, ["symbolic-ref", "--short", "HEAD"], 15_000).then((s) => s.trim(), () => "");
    const branch = opts.branch ? await assertBranchName(repo, opts.branch) : headBranch;
    if (!branch) fail(400, "detached HEAD：请指定目标分支");
    const fromHead = !!opts.fromHead;
    if (!fromHead) {
      await run(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], 15_000).catch(() => fail(404, `本地分支不存在: ${branch}`));
    }
    // fromHead (remote-scoped sync): always push HEAD to the named remote branch, so the graph
    // (HEAD vs <remote>/<branch>) matches the action in detached HEAD too. No -u: a remote
    // management action must not rewrite tracking config. Other callers keep branch semantics
    // (a local branch is pushed even from a detached HEAD, e.g. the force-push backup branch).
    const refspec = fromHead ? `HEAD:refs/heads/${branch}` : branch;
    const hasUpstream = !fromHead
      ? (await run(repo, ["for-each-ref", "--format=%(upstream:short)", `refs/heads/${branch}`], 15_000)).trim() !== ""
      : false;
    const args = ["push", "--atomic"];
    // Force path (history rewrite): --force-with-lease instead of bare --force — if the upstream
    // moved after our last fetch the push is refused instead of silently clobbering it. The caller
    // fetches first, so the lease compares against the real remote tip.
    if (opts.force) args.push("--force-with-lease");
    if (!fromHead && (opts.setUpstream || !hasUpstream)) args.push("-u", remote, branch);
    else args.push(remote, refspec);
    let out = "";
    try {
      out = await run(repo, args, 300_000);
    } catch (e) {
      const text = String((e as { stderr?: string })?.stderr || "") + String((e as Error)?.message || "");
      if (/atomic/i.test(text) && /(not support|does not support|unsupported|不支持)/i.test(text)) {
        // Old servers reject --atomic; a single-ref push has no atomicity to lose.
        try { out = await run(repo, args.filter((a) => a !== "--atomic"), 300_000); } catch (e2) { gitErr(e2, "push 失败"); }
      } else {
        gitErr(e, "push 失败");
      }
    }
    await audit({ repo, cmd: "push", remote, branch, refspec });
    changed(repo, "sync", `push ${remote}/${branch}`);
    return { ok: true as const, output: redactUrl(out).trim().split("\n").slice(-5).join("\n") };
  });
}

export async function gitPull(cwd: string, opts: { mode?: "ff-only" | "rebase" | "merge"; autoStash?: boolean; remote?: string; branch?: string }): Promise<{ ok: true; output: string; backup: SafetySnapshot }> {
  const repo = await repoRoot(cwd);
  const mode = opts.mode || "ff-only";
  return queueRepo(repo, async () => {
    const remoteName = opts.remote ? assertSafeRef(opts.remote, "remote") : (opts.branch ? "origin" : "");
    let branchName = "";
    if (remoteName) {
      await assertExistingRemote(repo, remoteName);
      branchName = await assertBranchName(repo, opts.branch || (await currentBranch(repo)));
    }
    // Fail closed: the snapshot must exist before a pull can rewrite the worktree.
    const backup = await snapshotWorktree(repo, `pre-pull ${mode}${remoteName ? " " + remoteName + "/" + branchName : ""}`);
    const args = ["pull"];
    if (mode === "rebase") args.push("--rebase");
    else if (mode === "merge") args.push("--no-ff");
    else args.push("--ff-only");
    // autoStash (caller-requested): survive a dirty worktree on rebase/merge pulls — the sync
    // dialog is typically used while edits are pending. ff-only never merges, so it is a no-op there.
    if (opts.autoStash && mode !== "ff-only") args.push("--autostash");
    if (remoteName) args.push(remoteName, branchName);
    let out = "";
    try {
      out = await run(repo, args, 300_000);
    } catch (e) {
      await pruneBackups(repo, backup.ref, BACKUP_KEEP).catch(() => {});
      gitErr(e, `pull 失败（${mode}）`, backup.ref ? `（快照: ${backup.ref}${backup.detachedBranch ? " · 分支: " + backup.detachedBranch : ""}）` : "");
    }
    await pruneBackups(repo, backup.ref, 1).catch(() => {});
    await audit({ repo, cmd: "pull", mode, ...(remoteName ? { remote: remoteName, branch: branchName } : {}), backup: backup.ref ?? backup.sha ?? null });
    changed(repo, "sync", "pull " + mode + (remoteName ? ` ${remoteName}/${branchName}` : ""));
    return { ok: true as const, output: redactUrl(out).trim().split("\n").slice(-5).join("\n"), backup };
  });
}

export async function gitFetch(cwd: string, remote?: string): Promise<{ ok: true }> {
  const repo = await repoRoot(cwd);
  const r = assertSafeRef(remote || "origin", "remote");
  return queueRepo(repo, async () => {
    await assertExistingRemote(repo, r);
    try {
      await run(repo, ["fetch", "--end-of-options", r], 300_000);
    } catch (e) {
      if (!looksLikeUnknownOption(e)) gitErr(e, "fetch 失败");
      // old git has no --end-of-options: retry as-is (assertSafeRef already rejects "-" prefixes)
      try {
        await run(repo, ["fetch", r], 300_000);
      } catch (e2) {
        gitErr(e2, "fetch 失败");
      }
    }
    await audit({ repo, cmd: "fetch", remote: r });
    changed(repo, "sync", "fetch " + r);
    return { ok: true as const };
  });
}

/** Exact ahead/behind against an arbitrary ref (SyncDialog remote scope). Resolves the ref to a
 *  sha first so no rev syntax from the input can reach the rev-list argument. */
export async function gitAheadBehind(cwd: string, ref: string, opts: { missingOk?: boolean } = {}): Promise<{ ahead: number; behind: number; refSha: string | null; head: string | null; missing?: boolean }> {
  const repo = await repoRoot(cwd);
  const head = await run(repo, ["rev-parse", "--verify", "HEAD"], 15_000).then((s) => s.trim(), () => "");
  let sha = "";
  try {
    sha = await resolveCommit(repo, ref);
  } catch (e) {
    if (!opts.missingOk) throw e;
    // New remote branch (first push) or a typo; the caller opted into "count all local commits".
    const ahead = head ? Number((await run(repo, ["rev-list", "--count", head], 30_000)).trim()) || 0 : 0;
    return { ahead, behind: 0, refSha: null, head: head || null, missing: true };
  }
  if (!head) {
    // Unborn HEAD: `HEAD...sha` is an unknown revision; everything on the ref is to be pulled.
    const n = Number((await run(repo, ["rev-list", "--count", sha], 30_000)).trim()) || 0;
    return { ahead: 0, behind: n, refSha: sha, head: null };
  }
  const parts = (await run(repo, ["rev-list", "--left-right", "--count", `HEAD...${sha}`], 30_000)).trim().split(/\s+/);
  return { ahead: Number(parts[0]) || 0, behind: Number(parts[1]) || 0, refSha: sha, head };
}

// ── history surface (aiti-git-history plan §4): read-only browsing + two audited writes ──

export interface HistoryQuery {
  ref?: string;
  cursor?: number;
  limit?: number;
  path?: string;
  /** commit-message grep (fixed-string, case-insensitive) */
  grep?: string;
  author?: string;
  since?: string;
  until?: string;
  /** pickaxe -S (occurrences added/removed); passed as a separate argv — never interpolated */
  pickaxe?: string;
  firstParent?: boolean;
  noMerges?: boolean;
}

export interface HistoryRow {
  sha: string;
  shortSha: string;
  parents: string[];
  author: string;
  email: string;
  date: string;
  subject: string;
  refs: string[];
}

export interface HistoryResult {
  rows: HistoryRow[];
  nextCursor: number | null;
  truncated: boolean;
  timedOut?: boolean;
}

const HISTORY_REC_SEP = "\x1e";
const HISTORY_FIELD_SEP = "\x1f";
const HISTORY_SKIP_CAP = 5000;

/** Commit listing with optional filters (grep/author/date/pickaxe/path) and cursor pagination.
 *  Filters force list mode upstream (the graph lane view only renders unfiltered history). */
export async function gitHistory(cwd: string, q: HistoryQuery = {}): Promise<HistoryResult> {
  const repo = await repoRoot(cwd);
  const limit = Math.min(Math.max(1, Number(q.limit) || 50), 200);
  const skip = Math.max(0, Number(q.cursor) || 0);
  const filtered = !!(q.grep || q.author || q.since || q.until || q.pickaxe || q.path || q.firstParent || q.noMerges);
  // Unfiltered deep paging is capped — push users toward filters on huge repos.
  if (!filtered && skip > HISTORY_SKIP_CAP) return { rows: [], nextCursor: null, truncated: true };
  const args = ["log", "--no-show-signature", "--date-order", "--date=iso-strict",
    "--pretty=format:%H" + HISTORY_FIELD_SEP + "%P" + HISTORY_FIELD_SEP + "%an" + HISTORY_FIELD_SEP + "%ae" + HISTORY_FIELD_SEP + "%aI" + HISTORY_FIELD_SEP + "%s" + HISTORY_FIELD_SEP + "%D" + HISTORY_REC_SEP];
  if (q.firstParent) args.push("--first-parent");
  if (q.noMerges) args.push("--no-merges");
  if (q.grep) args.push("--grep=" + q.grep, "-F", "-i");
  if (q.author) args.push("--author=" + q.author, "-i");
  if (q.since) args.push("--since=" + q.since);
  if (q.until) args.push("--until=" + q.until);
  if (q.pickaxe) args.push("-S", q.pickaxe);
  args.push("--max-count=" + (skip + limit + 1));
  args.push(q.ref && q.ref !== "HEAD" ? assertSafeRef(q.ref, "ref") : "HEAD");
  if (q.path) args.push("--", safeRel(repo, q.path));
  const out = await run(repo, args, 30_000).catch((e) => gitErr(e, "history 查询失败"));
  const rows: HistoryRow[] = [];
  for (const rec of out.split(HISTORY_REC_SEP)) {
    const line = rec.replace(/^\r?\n/, "");
    if (!line) continue;
    const f = line.split(HISTORY_FIELD_SEP);
    if (!f[0]) continue;
    rows.push({
      sha: f[0],
      shortSha: f[0].slice(0, 7),
      parents: (f[1] ?? "").split(/\s+/).filter(Boolean),
      author: f[2] ?? "",
      email: f[3] ?? "",
      date: f[4] ?? "",
      subject: f[5] ?? "",
      refs: (f[6] ?? "").split(",").map((s) => s.trim()).filter(Boolean)
        .map((s) => (s === "HEAD" ? "HEAD" : s.replace(/^HEAD -> /, ""))),
    });
  }
  const hasMore = rows.length > skip + limit;
  return { rows: rows.slice(skip, skip + limit), nextCursor: hasMore ? skip + limit : null, truncated: false };
}

export interface FileHistoryRow {
  sha: string;
  shortSha: string;
  author: string;
  email: string;
  date: string;
  subject: string;
  status: string;
  oldPath?: string;
  additions: number;
  deletions: number;
}

/** Per-file history with rename following. `--follow` only accepts a single pathspec.
 *  Two passes with identical traversal args, joined by sha (order-independent, merge-safe:
 *  merge commits contribute no diff entry and keep status "M" with 0/0 counts). */
export async function gitFileHistory(cwd: string, path: string, ref?: string, cursor = 0, limit = 50): Promise<{
  rows: FileHistoryRow[];
  nextCursor: number | null;
}> {
  const repo = await repoRoot(cwd);
  const rel = safeRel(repo, path);
  const rev = ref && ref !== "HEAD" ? assertSafeRef(ref, "ref") : "HEAD";
  const lim = Math.min(Math.max(1, Number(limit) || 50), 200);
  const skip = Math.max(0, Number(cursor) || 0);
  const baseFlags = ["log", "--no-show-signature", "--date-order", "--follow", "-M", "--max-count=" + (skip + lim + 1)];
  const pretty = await run(repo, [...baseFlags, "--pretty=format:%H" + HISTORY_FIELD_SEP + "%an" + HISTORY_FIELD_SEP + "%ae" + HISTORY_FIELD_SEP + "%aI" + HISTORY_FIELD_SEP + "%s" + HISTORY_REC_SEP, rev, "--", rel], 30_000)
    .catch((e) => gitErr(e, "文件历史查询失败"));
  const commits: { sha: string; author: string; email: string; date: string; subject: string }[] = [];
  for (const rec of pretty.split(HISTORY_REC_SEP)) {
    const line = rec.replace(/^\r?\n/, "");
    if (!line) continue;
    const f = line.split(HISTORY_FIELD_SEP);
    if (!f[0]) continue;
    commits.push({ sha: f[0], author: f[1] ?? "", email: f[2] ?? "", date: f[3] ?? "", subject: f[4] ?? "" });
  }
  // sha → { status, oldPath } from the name-status pass. Stream shape (pinned against git 2.x
  // fixtures): groups separated by "\0\0", each group = "commit <sha>\n" + NUL tokens
  // [status, path] or [status, oldPath, path] for R/C.
  const statusOut = await run(repo, [...baseFlags, "--format=format:commit %H", "--name-status", "-z", rev, "--", rel], 30_000).catch(() => "");
  const stat: Map<string, { status: string; oldPath?: string }> = new Map();
  for (const group of statusOut.split("\0\0")) {
    const m = group.match(/^commit ([0-9a-f]{40})\n/);
    if (!m) continue;
    const toks = group.slice(m[0].length).split("\0").filter(Boolean);
    if (toks.length < 2) continue;
    const letter = toks[0][0];
    stat.set(m[1], letter === "R" || letter === "C" ? { status: letter, oldPath: toks[1] } : { status: letter });
  }
  // sha → ± from the numstat pass. Group tokens: ["add\tdel\tpath"] or (rename) ["add\tdel\t", old, new].
  const numOut = await run(repo, [...baseFlags, "--format=format:commit %H", "--numstat", "-z", rev, "--", rel], 30_000).catch(() => "");
  const nums: Map<string, { additions: number; deletions: number }> = new Map();
  for (const group of numOut.split("\0\0")) {
    const m = group.match(/^commit ([0-9a-f]{40})\n/);
    if (!m) continue;
    const toks = group.slice(m[0].length).split("\0").filter(Boolean);
    if (!toks.length) continue;
    const counts = toks[0].split("\t");
    nums.set(m[1], {
      additions: counts[0] === "-" ? 0 : Number(counts[0]) || 0,
      deletions: counts[1] === "-" ? 0 : Number(counts[1]) || 0,
    });
  }
  const rows: FileHistoryRow[] = commits.map((c) => {
    const st = stat.get(c.sha);
    const nm = nums.get(c.sha) ?? { additions: 0, deletions: 0 };
    return {
      sha: c.sha, shortSha: c.sha.slice(0, 7), author: c.author, email: c.email, date: c.date, subject: c.subject,
      status: st?.status ?? "M", oldPath: st?.oldPath, additions: nm.additions, deletions: nm.deletions,
    };
  });
  const hasMore = rows.length > skip + lim;
  return { rows: rows.slice(skip, skip + lim), nextCursor: hasMore ? skip + lim : null };
}

export interface BlameLine {
  line: number;
  sha: string;
  shortSha: string;
  author: string;
  time: string;
  summary: string;
  content: string;
  boundary: boolean;
}

const BLAME_WINDOW_CAP = 400;
const BLAME_TIMEOUT = 20_000;

/** Line blame for a window of the file (`--line-porcelain`, ≤400 lines per call — the view
 *  loads per viewport). `boundary` marks lines whose commit is outside the followed history. */
export async function gitBlame(cwd: string, path: string, rev?: string, startLine = 1, endLine?: number): Promise<{
  lines: BlameLine[];
  truncated: boolean;
}> {
  const repo = await repoRoot(cwd);
  const rel = safeRel(repo, path);
  const r = rev && rev !== "HEAD" ? assertSafeRef(rev, "ref") : "HEAD";
  const start = Math.max(1, Number(startLine) || 1);
  const end = Math.min(start + BLAME_WINDOW_CAP - 1, Number(endLine) || start + BLAME_WINDOW_CAP - 1);
  const args = ["blame", "--line-porcelain", "-L", `${start},${end}`, r, "--", rel];
  let out = "";
  try {
    out = await run(repo, args, BLAME_TIMEOUT);
  } catch (e: unknown) {
    const msg = String((e as { message?: string })?.message ?? e);
    if (/timed out|timeout/i.test(msg)) return { lines: [], truncated: true };
    gitErr(e, "blame 查询失败");
  }
  const lines: BlameLine[] = [];
  let cur: Partial<BlameLine> & { sha?: string } = {};
  let no = start;
  const flush = () => {
    if (!cur.sha) return;
    lines.push({
      line: no++,
      sha: cur.sha,
      shortSha: cur.sha.slice(0, 7),
      author: cur.author ?? "",
      time: cur.time ?? "",
      summary: cur.summary ?? "",
      content: cur.content ?? "",
      boundary: !!cur.boundary,
    });
    cur = {};
  };
  for (const raw of out.split("\n")) {
    if (raw.startsWith("\t")) { cur.content = raw.slice(1); flush(); continue; }
    const sp = raw.indexOf(" ");
    const head = sp > 0 ? raw.slice(0, sp) : raw;
    const rest = sp > 0 ? raw.slice(sp + 1) : "";
    if (/^[0-9a-f]{40}$/.test(head)) { flush(); cur.sha = head; continue; }
    if (head === "author") cur.author = rest;
    else if (head === "author-time") cur.time = new Date(Number(rest) * 1000).toISOString();
    else if (head === "summary") cur.summary = rest;
    else if (head === "boundary") cur.boundary = true;
    // previous / filename / author-mail etc. are ignored — the view only shows the fields above
  }
  flush();
  return { lines, truncated: false };
}

const FILE_SHOW_MAX_BYTES = 2 * 1024 * 1024;

/** Raw blob content at a revision (no smudge/LFS transform — keeps blame line numbers aligned).
 *  >2MB or NUL in the first 8KB → truncated/binary marker instead of content. */
export async function gitFileShow(cwd: string, rev: string, path: string): Promise<{
  content: string;
  bytes: number;
  truncated: boolean;
  binary: boolean;
}> {
  const repo = await repoRoot(cwd);
  const r = rev && rev !== "HEAD" ? assertSafeRef(rev, "ref") : "HEAD";
  const rel = safeRel(repo, path);
  const spec = `${r}:${rel}`;
  let size = 0;
  try {
    size = Number((await run(repo, ["cat-file", "-s", spec], 15_000)).trim()) || 0;
  } catch (e) {
    gitErr(e, "文件不存在于该版本");
  }
  if (size > FILE_SHOW_MAX_BYTES) return { content: "", bytes: size, truncated: true, binary: false };
  const content = await run(repo, ["cat-file", "-p", spec], 30_000).catch((e) => gitErr(e, "读取文件内容失败"));
  const head = content.slice(0, 8000);
  const binary = head.includes("\u0000");
  if (binary) return { content: "", bytes: size, truncated: false, binary: true };
  return { content, bytes: size, truncated: false, binary: false };
}

const COMPARE_FILE_CAP = 2000;

export interface CompareFile { status: string; path: string; oldPath?: string; additions: number; deletions: number }

/** Diff stat between two refs (base empty → HEAD~1, target empty → HEAD), capped at 2000 files. */
export async function gitCompare(cwd: string, base?: string, target?: string, paths?: unknown): Promise<{
  files: CompareFile[];
  additions: number;
  deletions: number;
  fileCount: number;
  truncated: boolean;
}> {
  const repo = await repoRoot(cwd);
  const b = base && base.trim() ? assertSafeRef(base.trim(), "base") : "HEAD~1";
  const t = target && target.trim() ? assertSafeRef(target.trim(), "target") : "HEAD";
  const rels = Array.isArray(paths) && paths.length > 0 && paths.length <= 8
    ? paths.map((x: unknown) => safeRel(repo, String(x)))
    : undefined;
  const range = [b, t];
  if (rels) range.push("--", ...rels);
  const statusOut = await run(repo, ["diff", "--name-status", "-z", "-M", ...range], 60_000).catch((e) => gitErr(e, "compare 查询失败"));
  const numOut = await run(repo, ["diff", "--numstat", "-z", "-M", ...range], 60_000).catch((e) => gitErr(e, "compare 查询失败"));
  // token shapes match the commit card parser (git-engine §commitFileList): R/C = status\0old\0new
  const ns: { status: string; path: string; oldPath?: string }[] = [];
  const toks = statusOut.split("\0").filter(Boolean);
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i];
    if (/^[ACDMRTUX][0-9]*$/.test(tok)) {
      const letter = tok[0];
      if (letter === "R" || letter === "C") {
        const oldP = toks[++i] ?? "";
        const newP = toks[++i] ?? "";
        ns.push({ status: letter, path: newP, oldPath: oldP });
      } else {
        const path = toks[++i] ?? "";
        if (!path) continue;
        ns.push({ status: letter, path });
      }
    }
  }
  const counts = new Map<string, { additions: number; deletions: number }>();
  const numToks = numOut.split("\0").filter(Boolean);
  for (let i = 0; i < numToks.length; i++) {
    const tok = numToks[i];
    const i1 = tok.indexOf("\t");
    if (i1 < 0) continue;
    const i2 = tok.indexOf("\t", i1 + 1);
    if (i2 < 0) continue;
    const rec = { additions: tok.slice(0, i1) === "-" ? 0 : Number(tok.slice(0, i1)) || 0, deletions: tok.slice(i1 + 1, i2) === "-" ? 0 : Number(tok.slice(i1 + 1, i2)) || 0 };
    const pathPart = tok.slice(i2 + 1);
    if (pathPart) {
      counts.set(pathPart, rec);
    } else {
      // rename numstat: counts record has no path — the next two tokens are old, new
      const oldP = numToks[++i] ?? "";
      const newP = numToks[++i] ?? "";
      if (oldP) counts.set(oldP, rec);
      if (newP) counts.set(newP, rec);
    }
  }
  const files: CompareFile[] = ns.slice(0, COMPARE_FILE_CAP).map((e) => {
    const c = counts.get(e.path) ?? counts.get(e.oldPath ?? "") ?? { additions: 0, deletions: 0 };
    return { status: e.status, path: e.path, oldPath: e.oldPath, additions: c.additions, deletions: c.deletions };
  });
  return {
    files,
    additions: files.reduce((s, x) => s + x.additions, 0),
    deletions: files.reduce((s, x) => s + x.deletions, 0),
    fileCount: files.length,
    truncated: ns.length > COMPARE_FILE_CAP,
  };
}

const DIFF_FILE_MAX_BYTES = 400 * 1024;

/** Single-file patch between two refs (rename passes [new, old]). 400KB line-boundary truncation. */
export async function gitDiffFile(cwd: string, base: string | undefined, target: string | undefined, path: string, oldPath?: string): Promise<{
  patch: string;
  truncated: boolean;
  binary: boolean;
}> {
  const repo = await repoRoot(cwd);
  const b = base && base.trim() ? assertSafeRef(base.trim(), "base") : "HEAD~1";
  const t = target && target.trim() ? assertSafeRef(target.trim(), "target") : "HEAD";
  const rels = [safeRel(repo, path)];
  if (oldPath) rels.push(safeRel(repo, oldPath));
  const out = await run(repo, ["diff", b, t, "--", ...rels], 60_000).catch((e) => gitErr(e, "diff 读取失败"));
  const binary = /Binary files .* differ/.test(out);
  if (binary) return { patch: "", truncated: false, binary: true };
  const buf = Buffer.from(out, "utf8");
  if (buf.length <= DIFF_FILE_MAX_BYTES) return { patch: out, truncated: false, binary: false };
  const cut = buf.subarray(0, DIFF_FILE_MAX_BYTES).toString("utf8");
  const nl = cut.lastIndexOf("\n");
  return { patch: (nl > 0 ? cut.slice(0, nl) : cut) + "\n… (truncated)", truncated: true, binary: false };
}

export interface ReflogRow {
  sha: string;
  shortSha: string;
  selector: string;
  action: string;
  subject: string;
  author: string;
  date: string;
}

/** HEAD reflog entries (the recovery safety net behind revert / reset-soft). */
export async function gitReflog(cwd: string, cursor = 0, limit = 50): Promise<{ rows: ReflogRow[]; nextCursor: number | null }> {
  const repo = await repoRoot(cwd);
  const lim = Math.min(Math.max(1, Number(limit) || 50), 200);
  const skip = Math.max(0, Number(cursor) || 0);
  const out = await run(repo, ["log", "-g",
    "--pretty=format:%H" + HISTORY_FIELD_SEP + "%gd" + HISTORY_FIELD_SEP + "%gs" + HISTORY_FIELD_SEP + "%an" + HISTORY_FIELD_SEP + "%aI" + HISTORY_REC_SEP,
    "--skip=" + skip, "--max-count=" + (lim + 1)], 20_000).catch((e) => gitErr(e, "reflog 查询失败"));
  const rows: ReflogRow[] = [];
  for (const rec of out.split(HISTORY_REC_SEP)) {
    const line = rec.replace(/^\r?\n/, "");
    if (!line) continue;
    const f = line.split(HISTORY_FIELD_SEP);
    if (!f[0]) continue;
    rows.push({
      sha: f[0], shortSha: f[0].slice(0, 7), selector: f[1] ?? "",
      action: (f[2] ?? "").split(":")[0] ?? "", subject: f[2] ?? "", author: f[3] ?? "", date: f[4] ?? "",
    });
  }
  const hasMore = rows.length > lim;
  return { rows: rows.slice(0, lim), nextCursor: hasMore ? skip + lim : null };
}

/** Revert one commit onto the current branch (append-only; never force-pushes). Merge commits
 *  revert relative to parent 1. Conflict → 409 + unmerged files, repo stays mid-revert (the
 *  view must offer abort). */
export async function gitRevert(cwd: string, sha: string, opts?: { mainline?: number; abort?: boolean }): Promise<{ ok: true; sha?: string }> {
  const repo = await repoRoot(cwd);
  return queueRepo(repo, async () => {
    if (opts?.abort) {
      try {
        await run(repo, ["revert", "--abort"]);
      } catch (e) {
        gitErr(e, "终止 revert 失败（没有进行中的 revert？）");
      }
      await audit({ repo, cmd: "revert-abort" });
      changed(repo, "commit", "revert abort");
      return { ok: true as const };
    }
    const target = await resolveCommit(repo, assertSafeRef(sha, "sha"));
    const mainline = Math.max(1, Number(opts?.mainline) || 1);
    const args = ["revert", "--no-edit"];
    const parents = (await run(repo, ["rev-list", "--parents", "-n", "1", target], 15_000)).trim().split(/\s+/).slice(1);
    if (parents.length > 1) args.push("-m", String(mainline));
    args.push(target);
    try {
      await run(repo, args, 120_000);
    } catch (e) {
      const inRevert = await run(repo, ["rev-parse", "--verify", "-q", "REVERT_HEAD"], 15_000).then(() => true, () => false);
      if (inRevert) {
        const files = (await run(repo, ["diff", "--name-only", "--diff-filter=U", "-z"], 30_000)).split("\0").filter(Boolean);
        fail(409, "revert 冲突（可用「终止 revert」回到原状）", { conflict: true, files });
      }
      gitErr(e, "revert 失败（工作区有未提交改动？）");
    }
    await audit({ repo, cmd: "revert", sha: target, mainline });
    changed(repo, "commit", "revert " + target.slice(0, 8));
    return { ok: true as const, sha: target };
  });
}

/** Move HEAD back to an earlier commit WITHOUT touching worktree/index (soft) or also the
 *  index (mixed). `hard` is deliberately not offered — reflog + branch-create are the exits. */
export async function gitResetSoft(cwd: string, ref: string, mode: "soft" | "mixed" = "soft"): Promise<{ ok: true; from: string; to: string }> {
  if (mode !== "soft" && mode !== "mixed") fail(400, "mode 只支持 soft | mixed（hard 不提供）");
  const repo = await repoRoot(cwd);
  const to = await resolveCommit(repo, assertSafeRef(ref, "ref"));
  return queueRepo(repo, async () => {
    const from = await headSha(repo);
    try {
      await run(repo, ["reset", "--" + mode, to], 60_000);
    } catch (e) {
      gitErr(e, "reset 失败");
    }
    await audit({ repo, cmd: "reset", mode, from, to });
    changed(repo, "commit", `reset --${mode} ${to.slice(0, 8)}`);
    return { ok: true as const, from, to };
  });
}
