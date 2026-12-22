/**
 * TraceEngine：before/after 双 commit 引擎 + 多仓归属 + 台账（§3.4/§3.6/§3.7）。
 *
 * 红线自检：一切 git 写操作都经 HermeticGit（构造后无旁路）；对用户仓仅允许
 * userRepoHead/userRepoLsFiles 两个只读函数。
 *
 * op 成本优化（docs/aiti-git-trace-op-cost-optimization-plan.md，2026-09-13）：
 *  - P0-1 bash 只读短路：classifyBashMutability = readonly → 整 op 零 git 进程；
 *  - P0-2 探测门 + 懒提交 + 懒 tag：before 用 diff-index --quiet 探测（无手改零写），
 *    after 用枚举当探测（无候选零写）；tag 仅在「有变化 op」成对打（before-N→after
 *    提交的 parent、after-N→新 commit）；before 引用恒非 null（除首触/root commit）；
 *  - P0-3 仓数收敛：op 记账集合 = 常驻仓（primary/watchPaths/trackNestedRepos）∪
 *    本 op targets 命中仓；CWD 子仓默认不注册；turn_end flush 同步收敛；
 *  - P1-1 gitlink 兜底降频：每 turn 每仓至多一次。
 */
import fs from "node:fs";
import path from "node:path";
import { HermeticGit, queueRepo, userRepoHead } from "./git-wrap.ts";
import { ensureStore, excludeNestedInParent, storeGitDir } from "./store.ts";
import { ensureWired, getRecognition, getResolver, isWithinPath, isValidGitDir, classifyBashMutability } from "./recognition.ts";
import { appendRow, recoverLastOp } from "./ledger.ts";
import { ledgerFileFor, workspaceConfigFile } from "./paths.ts";
import { countFilesWithBudget, looseDenied, maintainLooseGitignore } from "./loose.ts";
import { isHomeOrAncestor } from "../lib/resolve.ts";
import { addBlacklistEntry, blacklistCovers, readBlacklist, type BlacklistEntry } from "./blacklist.ts";
import type { CommitMeta, LedgerRow, Phase, StoreFileCounts, StoreHandle, StoreLedgerEntry, WorkspaceWatchConfig } from "./types.ts";

/** 纯读工具白名单：之外的工具（含未识别的自定义工具）一律按会改处理（§3.5） */
const READ_ONLY_TOOLS = new Set([
  "read", "grep", "glob", "ls", "find", "list", "search", "tree", "view", "cat",
]);

/** A01 方向1：核心写工具集合——其 op 的文件变更视为本会话所为（不打 suspect）。
 *  集合外（mcp__<server>_<tool> / 自定义工具）的 op：变更照记（不漏记、回滚安全），
 *  但打 suspect=可疑并行污染；plan-first 绑定向导/绿标清单过滤 suspect 行。
 *  已知纯读工具走 READ_ONLY_TOOLS 短路（不产生 op），bash 再经 classifyBashMutability
 *  二次判定——能落到台账行的非核心工具即本集合的补集。 */
const KNOWN_WRITE_TOOLS = new Set([
  "bash", "write", "edit", "multiedit", "apply_patch", "patch", "notebook_edit",
  "save", "create", "create_file", "write_file", "edit_file", "str_replace",
  "str_replace_editor", "move", "rename", "delete", "remove",
]);

/** Windows 保留设备名（大小写不敏感）：git 无法 stat/index，混入会让整批 add fatal */
const WIN_RESERVED_NAMES = new Set([
  "CON", "PRN", "AUX", "NUL",
  "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
  "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
]);

/**
 * Windows 保留设备名判定（含 <name>.<ext> 形态，nul.txt 同为保留）。
 * 典型来源：bash 里误用 cmd 风格 `> nul` 重定向 → 创建真实文件 nul。
 * 同步实现：pi-git-trace/src/excludes.ts（info/exclude 模式段）与
 * pi-web-ext/aiti-git-trace/trace-core.ts isWindowsReservedPath。
 */
export function isWindowsReservedPath(p: string): boolean {
  const base = p.split(/[\\/]/).pop() ?? "";
  const stem = base.split(".", 1)[0].toUpperCase();
  return WIN_RESERVED_NAMES.has(stem);
}

export interface EngineOptions {
  cwd: string;
  sessionId: string;
  dataDir: string;
  /** fork/子代理父会话（台账 parent 字段，§3.3） */
  parentSessionId?: string | null;
  /** [P1-2] 当前模型读取器（pi 侧 model_select 驱动；台账行 additive model 字段） */
  getModel?: () => { provider?: string; modelId?: string } | null;
  /** [P1-2 尾巴] 方案绑定读取器（plans.json 反查；台账行 additive planRel 字段） */
  getPlanRel?: () => string | null;
  /** scope=cwd 时 work-tree 取会话目录（巨型仓，§9） */
  scope?: "repo" | "cwd";
  maxFileKB?: number;
  builtinExcludes?: boolean;
  extraExcludes?: string[];
  includeExtra?: string[];
  /** 注入 entry id 获取（index.ts 由 ctx.sessionManager.getLeafEntry() 提供） */
  getEntryId?: () => string | null;
  /** [B2] Lazy parse of the user-message entryId (index.ts scans the session-file tail for the last
   *  user entry id). message_end fires before the entry is persisted (the host emits
   *  _emitExtensionEvent before appendMessage), so the event payload has no entryId → the engine
   *  calls back here when first needed for accounting (by then persistence has long completed). */
  findUserEntryId?: () => string | null;
  /** §13.4 loose 模式：无 git 目录预算内自动建仓（默认开；config.json trace.autoInit） */
  autoInit?: boolean;
  /** loose 建仓文件数预算（默认 2000） */
  autoInitMaxFiles?: number;
  /** loose .gitignore 是否补常见条目（默认关） */
  seedCommonIgnores?: boolean;
  /** 是否应用内置系统目录 denylist（默认 true；测试 sandbox 在 /tmp 下时置 false） */
  looseDenylist?: boolean;
  /** Per-git-call timeout budget in ms (extman trace.gitTimeoutMs; default 5000).
   *  Timeout = this work-tree is oversized → blacklist the root (and its parents) and stop tracing this session. */
  gitTimeoutMs?: number;
}

interface PendingOp {
  op: number;
  toolCallId: string;
  toolName: string;
  summary: string;
  t0: number;
  entryId: string | null;
  userEntryId: string | null;
  prompt: string | null;
  msgSeq: number;
  userHead: string;
  /** 范围外写入（仅记录列示，不拦截；§7.1） */
  leaks: { path: string; kind: string }[];
  /**
   * 本 op 参与记账的仓根集合（P0-3b：常驻仓 ∪ targets 命中仓）。
   * before 引用不在此保存——after 边界由 after 提交的 parent 推导（同会话串行
   * 队列内，before→after 之间分支只可能被本 op 的懒提交推进，parent 即正确的
   * before 引用；root commit → null → partial 首触语义自然成立）。
   */
  repos: Set<string>;
}

interface StoreRuntime {
  handle: StoreHandle;
  git: HermeticGit;
  /**
   * 常驻仓：每 op 无条件参与（primary / watchPaths 关注仓 / trackNestedRepos 注册的子仓）。
   * 非常驻副仓（cd 逃逸/写目标命中注册）仅在本 op 命中时参与（P0-3b）。
   */
  resident: boolean;
}

function isReadOnlyTool(toolName: string): boolean {
  return READ_ONLY_TOOLS.has(String(toolName).toLowerCase());
}

function buildMessage(meta: CommitMeta, summary: string): string {
  const dash = "-";
  const body = [
    `aiti op=${meta.op} msg=${meta.entryId ?? dash} phase=${meta.phase}`,
    summary || `${meta.tool}`,
    "",
    `Session-Id: ${meta.sessionId}`,
    `Entry-Id: ${meta.entryId ?? dash}`,
    `Msg-Seq: ${meta.msgSeq}`,
    `Op: ${meta.op}`,
    `Tool: ${meta.tool}`,
    `Phase: ${meta.phase}`,
    `Cwd: ${meta.cwd}`,
    `Repo-Root: ${meta.repoRoot}`,
    `User-Head: ${meta.userHead}`,
  ];
  return clampArgvString(body.join("\n"));
}

/** Single-argv hard cap for strings handed to execFile.
 * Linux imposes a per-string kernel limit on execve arguments/env entries:
 * MAX_ARG_STRLEN = 32 * PAGE_SIZE = 128 KiB. Exceeding it makes spawn fail with
 * E2BIG regardless of the total argv budget (stack rlimit/4 ≈ 2 MB), which is
 * exactly what happened on large workspaces: the _turn_flush checkpoint once
 * inlined ~3k changed-file paths into one commit-tree -m message and the spawn
 * died with E2BIG. 64 KiB leaves ample headroom for env + the other git args;
 * truncation only trims the display layer — the full path list stays in the
 * ledger / trace store objects. */
export const MAX_MESSAGE_BYTES = 64 * 1024;

/** Max paths per `git add` call, and max chars of paths in one call's argv.
 * Windows caps the whole command line at 32767 chars; 16K leaves headroom for
 * git's own args and Node's quoting/escaping. */
const ADD_BATCH_PATHS = 500;
const ADD_ARGV_BUDGET_CHARS = 16 * 1024;

function chunkPathsForAdd(paths: string[]): string[][] {
  const batches: string[][] = [];
  let cur: string[] = [];
  let chars = 0;
  for (const p of paths) {
    const add = p.length + 3; // "--" + separating space + quotes allowance
    if (cur.length > 0 && (cur.length >= ADD_BATCH_PATHS || chars + add > ADD_ARGV_BUDGET_CHARS)) {
      batches.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(p);
    chars += add;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

export function clampArgvString(s: string): string {
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= MAX_MESSAGE_BYTES) return s;
  const marker = "\n…(truncated: single-argv kernel limit)";
  let keep = MAX_MESSAGE_BYTES - Buffer.byteLength(marker, "utf8");
  // Back off to a valid UTF-8 boundary (multi-byte sequences are at most 4 bytes).
  while (keep > 0 && (buf[keep] & 0xc0) === 0x80) keep--;
  return buf.subarray(0, keep).toString("utf8") + marker;
}

/** plan three-way merge result (plan-sandbox x git-trace fusion plan, section 4.10) */
export interface PlanMergeCleanEntry {
	rel: string;
	kind: "write" | "delete";
	content?: string;
	mode?: number;
	/** workspace content at merge time (the ours blob text); the acceptor re-checks
	 *  the file still equals this before writing, so concurrent edits in the apply
	 *  window turn into conflicts instead of silent overwrites */
	ours?: string;
	/** oversized or binary: no content carried; the caller falls back to the sandbox view */
	oversized?: boolean;
	binary?: boolean;
}

export interface PlanMergeConflictEntry {
	rel: string;
	kind: "content" | "add-add" | "modify-delete" | "delete-modify" | "binary" | "too-large" | "other";
	base: string | null;
	ours: string | null;
	theirs: string | null;
}

export interface PlanMergeResult {
	status: "merged" | "conflict" | "unavailable";
	clean: PlanMergeCleanEntry[];
	conflicts: PlanMergeConflictEntry[];
	mergedTree?: string;
	reason?: string;
}

export class TraceEngine {
  readonly cwd: string;
  readonly sessionId: string;
  private readonly opts: Required<Pick<EngineOptions, "maxFileKB" | "scope">> & EngineOptions;
  private readonly stores = new Map<string, StoreRuntime>();
  private readonly pending = new Map<string, PendingOp>();
  private nextOp = 1;
  private msgSeq = 0;
  private lastOp = 0;
  private lastEntryId: string | null = null;
  noStore = false;
  noStoreReason = "";
  /** store 形态（§13.6）：git=仓内追踪；loose=无 git 自动建仓简易追踪 */
  kind: "git" | "loose" = "git";
  private initialized = false;
  workspaceConfig: WorkspaceWatchConfig | null = null;
  /** 观测用：每个 op 的台账行（测试/调试） */
  onLedgerRow?: (row: LedgerRow) => void;
  /** git-trace blacklist (persisted; timeouts / protected dirs; see blacklist.ts) */
  private blacklist: BlacklistEntry[] = [];
  /** Roots blacklisted in this session because of a git timeout (in-memory, immediate) */
  private disabledRoots = new Set<string>();
  /** [P0-3d] 本 turn 参与过 op 的仓（turn_start 重置；flush 收敛用） */
  private turnActiveRoots = new Set<string>();
  /** [P1-1] gitlink 兜底扫描：每 turn 每仓至多一次（turn_start 重置） */
  private gitlinkScanTurn = new Set<string>();
  /** 兜底/自愈失败计数（可观测；不阻塞任何主流程） */
  errorCount = 0;
  /** [P2-2 lite] 记账开销计数：进入记账的 op / bash 只读短路 / 无变化整行省略 / 落账行 */
  readonly stats = { ops: 0, opsSkippedReadonly: 0, opsNoChange: 0, opsAccounted: 0 };

  constructor(opts: EngineOptions) {
    this.cwd = path.resolve(opts.cwd);
    this.sessionId = opts.sessionId;
    this.opts = {
      ...opts,
      maxFileKB: opts.maxFileKB ?? 2048,
      scope: opts.scope ?? "repo",
    };
  }

  get tracked(): boolean {
    return this.stores.size > 0;
  }

  get primary(): StoreRuntime | null {
    for (const s of this.stores.values()) if (s.handle.role === "primary") return s;
    return null;
  }

  /** 定位 + 初始化（幂等；cwd 无 git 时置态不建仓，§3.1） */
  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    await ensureWired(); // WP-A lib 就绪则接入正式识别/归属实现
    const resolver = (await import("./recognition.ts")).getResolver();
    this.blacklist = readBlacklist(this.opts.dataDir);
    let repoRoot = resolver.resolveRepoRoot(this.cwd);
    // §7.2 workspace 配置提前消费（锚定 repoRoot，无 git 则 cwd）：enabled=false → 本工作区彻底不追踪
    // （特大项目性能保护；面板开关实时生效，见 checkWorkspaceSwitch）
    this.loadWorkspaceConfig(repoRoot || this.cwd);
    if (this.workspaceConfig?.enabled === false) {
      this.noStore = true;
      this.noStoreReason = "workspace-disabled";
      this.writeSessionState();
      return;
    }
    // Blacklist / protected roots ($HOME and its ancestors): never create a store, never run git (unbounded scan)
    if (repoRoot && this.rootBlocked(repoRoot)) {
      this.noStore = true;
      this.noStoreReason = "git-blacklist";
      this.writeSessionState();
      return;
    }
    if (!repoRoot) {
      // §13.4 loose 决策链：autoInit 开 → 不在 denylist → 预算内 → 自动建仓（总是追踪）
      if (this.opts.autoInit === false) {
        this.noStore = true; this.noStoreReason = "no-git-disabled"; this.writeSessionState();
        return;
      }
      if (this.opts.looseDenylist !== false && looseDenied(this.cwd)) {
        this.noStore = true; this.noStoreReason = "no-git-denylist"; this.writeSessionState();
        return;
      }
      const budget = this.opts.autoInitMaxFiles ?? 2000;
      if (countFilesWithBudget(this.cwd, budget) > budget) {
        this.noStore = true; this.noStoreReason = "no-git-oversize"; this.writeSessionState();
        return;
      }
      try {
        maintainLooseGitignore(this.cwd, { seedCommon: this.opts.seedCommonIgnores === true });
        this.kind = "loose";
        repoRoot = this.cwd;
      } catch {
        this.noStore = true; this.noStoreReason = "no-git-init-failed"; this.writeSessionState();
        return;
      }
    }
    const handle = await ensureStore({
      repoRoot,
      sessionId: this.sessionId,
      role: "primary",
      scope: this.opts.scope,
      builtinExcludes: this.opts.builtinExcludes,
      extraExcludes: this.opts.extraExcludes,
      includeExtra: this.opts.includeExtra,
    });
    this.register(handle, true);
    // 台账为权威：wrapper 重建后续接 op 编号（§4）
    this.lastOp = recoverLastOp(ledgerFileFor(this.opts.dataDir, this.sessionId));
    this.nextOp = this.lastOp + 1;
    // §3.3 嵌套仓一层预扫：info/exclude 恒写（防 gitlink 污染）；注册副 store 受
    // trackNestedRepos 门控（P0-3a：默认不注册，子仓命中 op 时按需参与）
    await this.scanNestedRepos(handle, resolver);
    // §7.2 消费：关注路径（user 配置，不受 autoDiscover 影响）归属的 git 仓 → 副 store 注册（常驻参与）
    const wc0 = this.workspaceConfig;
    if (wc0 && Array.isArray(wc0.paths)) {
      for (const wp of wc0.paths) {
        try {
          const root = wp.repoRoot && isValidGitDir(path.join(wp.repoRoot, ".git"))
            ? wp.repoRoot
            : resolver.resolveRepoRoot(wp.path || "");
          if (root && root !== handle.root && !this.stores.has(root)) await this.ensureSecondary(root, true);
        } catch { /* 单条路径失效不阻塞 */ }
      }
    }
  }

  private register(handle: StoreHandle, resident: boolean): StoreRuntime {
    const rt: StoreRuntime = {
      handle,
      resident,
      git: new HermeticGit(() => ({
        gitDir: handle.gitDir,
        workTree: handle.workTree,
        indexFile: path.join(handle.gitDir, `index-${this.sessionId.replace(/[^a-zA-Z0-9_-]/g, "-")}`),
      })),
    };
    // Git timeout budget (extman-configurable) + blacklist on timeout: one timeout = oversized work-tree, skip it this session.
    rt.git.timeoutMs = this.opts.gitTimeoutMs ?? 5000;
    rt.git.onTimeout = ({ ms, args }) => this.onGitTimeout(rt.handle.root, ms, args);
    this.stores.set(handle.root, rt);
    this.writeSessionState(); // 关注路径面板展示会话识别仓（§7.2 session 级）
    return rt;
  }

  /** Trace-repo git call timed out → blacklist this root (persisted) + disable the store this session. */
  private onGitTimeout(root: string, ms: number, args: string[]): void {
    if (this.disabledRoots.has(root)) return; // already handled: one write per root per session
    this.disabledRoots.add(root);
    try {
      this.blacklist = addBlacklistEntry(this.opts.dataDir, root, {
        reason: "git-timeout",
        ms,
        cmd: args.join(" ").slice(0, 200),
        sessionId: this.sessionId,
      });
    } catch { /* persistence failure is non-blocking: the in-memory blacklist still applies */ }
    this.writeSessionState();
  }

  /** Whether this root is excluded: $HOME and its ancestors / blacklisted dir and its ancestors / timed out this session. */
  private rootBlocked(root: string): boolean {
    if (this.disabledRoots.has(root)) return true;
    if (isHomeOrAncestor(root)) return true;
    return blacklistCovers(root, this.blacklist);
  }

  private async ensureSecondary(nestedRoot: string, resident = false): Promise<StoreRuntime> {
    const existing = this.stores.get(nestedRoot);
    if (existing) return existing;
    if (this.rootBlocked(nestedRoot)) throw new Error("trace: root excluded (blacklist/home)");
    const handle = await ensureStore({
      repoRoot: nestedRoot,
      sessionId: this.sessionId,
      role: "secondary",
      scope: this.opts.scope,
      builtinExcludes: this.opts.builtinExcludes,
      extraExcludes: this.opts.extraExcludes,
      includeExtra: this.opts.includeExtra,
    });
    return this.register(handle, resident);
  }

  /** 嵌套仓一层预扫（§3.3 + P0-3a）：exclude 恒写（防父仓 gitlink 污染，必须）；
   *  注册副 store 受 trackNestedRepos 门控（默认 false——子仓按 op 命中参与），开启时常驻参与。 */
  async scanNestedRepos(handle: StoreHandle, resolver: { findNestedRepos(dir: string): string[] }): Promise<void> {
    try {
      const track = this.workspaceConfig?.trackNestedRepos === true;
      for (const abs of resolver.findNestedRepos(handle.workTree)) {
        const rel = path.relative(handle.workTree, abs).split(path.sep).join("/") + "/";
        excludeNestedInParent(handle, rel);
        if (track && !this.stores.has(abs)) await this.ensureSecondary(abs, true);
      }
    } catch { /* 预扫失败不阻塞 */ }
  }

  /** 运行期嵌套仓预扫（turn_start 调用；主 store 变化后新出现的嵌套仓及时入网） */
  async scanNestedRuntime(): Promise<void> {
    const rt = this.primary;
    if (!rt) return;
    await this.scanNestedRepos(rt.handle, getResolver());
  }

  /** 会话状态文件（§3.1 无 git 提醒 / UI 判断用；写失败不阻塞） */
  writeSessionState(): void {
    try {
      const stDir = path.join(this.opts.dataDir, "aiti-git-trace", "cache", "state"); // 数据分层：state → cache/（与 web 扩展对齐）
      fs.mkdirSync(stDir, { recursive: true });
      fs.writeFileSync(path.join(stDir, `${this.sessionId}.json`), JSON.stringify({
        cwd: this.cwd,
        kind: this.kind,
        noStore: this.noStore,
        noStoreReason: this.noStoreReason,
        tracked: this.tracked,
        stores: Array.from(this.stores.values())
          .filter((rt) => !this.rootBlocked(rt.handle.root))
          .map((rt) => ({ root: rt.handle.root, role: rt.handle.role })),
        ts: Date.now(),
      }));
    } catch { /* 不阻塞 */ }
  }

  /* ---------------- 事件流 ---------------- */

  /** turn 当前用户消息 entry id（消息徽标按用户消息匹配，§4/§8.2） */
  turnUserEntryId: string | null = null;
  turnPrompt: string | null = null;
  /** [B2] Current user-message text (carried directly by the message_end event) and entryId parse
   *  progress. Events precede persistence: entryId cannot be taken from the event → parsed lazily
   *  at first accounting; on failure no retry within this message, userEntryId stays null (UI
   *  grouping falls back to msgSeq, only the 💬 jump degrades). */
  private pendingUserText: string | null = null;
  private userEntryTried = false;

  /** turn_start: flush convergence-window reset ([P0-3d]/[P1-1]). Attribution duty moved to
   *  onUserMessage ([B2]). */
  onTurnStart(): void {
    this.turnActiveRoots = new Set(); // [P0-3d] flush 收敛窗口按 turn 重置
    this.gitlinkScanTurn.clear(); // [P1-1] 兜底扫描降频窗口
  }

  /** [B2] User-message boundary (driven by the message_end role=user event). It necessarily arrives
   *  before every tool_call that message triggers, so msgSeq/prompt attribution is race-free — this
   *  replaces the old turn_start session-file scan scheme, which raced with user-entry persistence
   *  (a new message not yet persisted hit lastPromptId and was treated as a "later turn of the same
   *  message", attributing to the previous round = off-by-one; failed 2 of 3 rounds in testing). */
  onUserMessage(text: string): void {
    this.msgSeq += 1;
    this.pendingUserText = text || null;
    this.turnPrompt = this.pendingUserText;
    this.turnUserEntryId = null;
    this.userEntryTried = false;
  }

  /** [B2] Lazily parse the current message's entryId (at most once per message). Skipped when there
   *  is no message boundary, preventing resume scenarios from mismatching entries left over from a
   *  previous session. */
  private ensureUserEntryId(): void {
    if (this.userEntryTried || !this.pendingUserText) return;
    this.userEntryTried = true;
    this.turnUserEntryId = this.opts.findUserEntryId?.() ?? null;
  }

  /** 工作区配置读取（记录 mtime 供实时开关检测；读失败 = 缺省开） */
  private wsCfgMtime = 0;
  private loadWorkspaceConfig(anchor: string): void {
    const cfgFile = workspaceConfigFile(anchor, process.env);
    try {
      this.wsCfgMtime = fs.statSync(cfgFile).mtimeMs;
      this.workspaceConfig = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
    } catch {
      this.wsCfgMtime = 0;
      this.workspaceConfig = null;
    }
  }

  /** 工作区追踪开关实时生效（onToolCall 前调用）：面板切 enabled 后不等 wrapper 重建。
     单次 statSync，mtime 变了才重读文件；关→丢 stores，开→重新 init（op 号由台账续接）。 */
  private async checkWorkspaceSwitch(): Promise<void> {
    try {
      const anchor = this.primary?.handle.root || this.cwd;
      const f = workspaceConfigFile(anchor, process.env);
      const m = fs.statSync(f).mtimeMs;
      if (m === this.wsCfgMtime) return;
      this.wsCfgMtime = m;
      this.workspaceConfig = JSON.parse(fs.readFileSync(f, "utf8"));
      const disabled = this.workspaceConfig?.enabled === false;
      const wasDisabled = this.noStore && this.noStoreReason === "workspace-disabled";
      if (disabled && !wasDisabled) {
        this.stores.clear();
        this.noStore = true;
        this.noStoreReason = "workspace-disabled";
        this.writeSessionState();
      } else if (!disabled && wasDisabled) {
        this.noStore = false;
        this.noStoreReason = "";
        this.initialized = false;
        await this.init(); // 幂等；op 编号由台账续接（§4）
      }
    } catch { /* 配置不存在/读失败：保持现状 */ }
  }

  /**
   * tool_call（执行前）：bash 只读短路（P0-1）→ mutating 判定 → 命中仓收敛（P0-3b）
   * → before 边界探测门（P0-2 懒提交）。
   */
  async onToolCall(toolCallId: string, toolName: string, input: unknown): Promise<void> {
    if (!this.initialized || isReadOnlyTool(toolName)) return;
    if (this.pending.has(toolCallId)) return; // 重复事件防御
    // [P0-1] bash 只读短路：判定 readonly → 整 op 零 git 进程（不建 pending、不消费
    // op 号、不识别/不注册副仓——cd 探索/路径触碰不再产生副仓注册，方案的必然取舍）。
    // 工作区开关 readOnlyBashFastPath 可关回严格全记。放在 checkWorkspaceSwitch 之前：
    // 只读 op 连配置 mtime stat 都省掉（重开追踪由下一个 mutating op 触发）。
    const toolLower = String(toolName).toLowerCase();
    if (toolLower === "bash"
        && this.workspaceConfig?.readOnlyBashFastPath !== false
        && typeof (input as Record<string, unknown> | null)?.command === "string") {
      if (classifyBashMutability(String((input as Record<string, unknown>).command)) === "readonly") {
        this.stats.opsSkippedReadonly += 1;
        return;
      }
    }
    await this.checkWorkspaceSwitch();
    if (!this.initialized) return; // 实时开关关闭了本工作区追踪
    if (this.noStore && this.noStoreReason === "workspace-disabled") return; // 已关闭：不建 pending，不落台账
    const op = this.nextOp++;
    this.lastOp = op;
    this.stats.ops += 1;
    const entryId = this.opts.getEntryId?.() ?? null;
    this.lastEntryId = entryId;
    const userHead = this.primary ? await userRepoHead(this.primary.handle.root) : "-";
    // §7.1 识别消费（autoDiscover 缺省开；关闭则仅用户配置路径生效）：
    // tool/bash 写向路径 → 归属仓 → 副 store 注册（本次 before 循环即含它=首触即配对）。尽最大努力，绝不阻塞 op。
    // §7.1 leak 记账（只记录，永不拦截——整个功能服务用户，不给用户添堵）：
    // 识别到的写入落点若不在任何已知追踪范围内（非 git 路径，或 autoDiscover 关时的未注册仓）
    // → 记入 pending.leaks，随台账入账，时间线亮「外溢」徽标。
    // GAP-21 修复（lineage-closure P2-7）：识别/leak 记账恒跑，只有「自动注册副 store」
    // 受 autoDiscover 门控——关闭时未注册仓的写入按文档语义记外溢，不再整块跳过。
    // [P0-3b] 命中仓收集：targets 命中的注册仓进入本 op 记账集合。
    const leaks: { path: string; kind: string }[] = [];
    const hitRoots = new Set<string>();
    {
      const autoDiscoverOn = this.workspaceConfig ? this.workspaceConfig.autoDiscover !== false : true;
      const rec = getRecognition();
      if (rec) {
        try {
          const inp = (input ?? {}) as Record<string, unknown>;
          let targets: string[] = [];
          if (toolLower === "bash" && typeof inp.command === "string") {
            targets = rec.parseBashTargets(inp.command, this.cwd).absolutePaths;
          } else {
            const tp = rec.parseToolPath(input, this.cwd);
            if (tp.abs) targets = [tp.abs];
          }
          const resolver = getResolver();
          const primaryRoot = this.primary?.handle.root ?? null;
          for (const t of targets) {
            const root = resolver.resolveRepoRoot(t);
            if (autoDiscoverOn && root && !this.stores.has(root)) await this.ensureSecondary(root);
            if (root && this.stores.has(root)) { hitRoots.add(root); continue; }
            // 未归属：primary 工作树内的写入由主 store 枚举兜底（loose/cwd 无 repoRoot
            // 场景 resolveRepoRoot 本就为 null），不记外溢；其余（仓外/未注册仓）→ 外溢。
            if (primaryRoot && isWithinPath(primaryRoot, t)) continue;
            leaks.push({ path: t, kind: String(toolName) });
          }
        } catch { /* 识别失败按未识别处理 */ }
      }
    }
    this.ensureUserEntryId(); // [B2] lazy parse at first accounting (the user entry persisted long ago by now)
    const pending: PendingOp = {
      op,
      toolCallId,
      toolName: String(toolName),
      summary: summarize(toolName, input),
      t0: Date.now(),
      entryId,
      userEntryId: this.turnUserEntryId,
      prompt: this.turnPrompt,
      msgSeq: Math.max(this.msgSeq, 1),
      userHead,
      leaks: leaks.filter((l, i) => leaks.findIndex((x) => x.path === l.path) === i).slice(0, 20),
      repos: new Set(),
    };
    this.pending.set(toolCallId, pending);
    // [P0-3b] before 循环收敛：常驻仓 ∪ 本 op 命中仓（此前对全部 stores 无差别跑）
    for (const rt of this.stores.values()) {
      if (!rt.resident && !hitRoots.has(rt.handle.root)) continue;
      const root = rt.handle.root;
      if (this.rootBlocked(root)) continue;
      if (!isValidGitDir(rt.handle.gitDir)) {
        // §15 清理自愈：store 被删（面板深清理）→ 重建空仓（beforeBoundary 对缺失仓会静默 null，必须显式检）
        try { await this.rebuildStore(rt); } catch { this.errorCount += 1; continue; }
      }
      try {
        await this.beforeBoundary(rt, pending);
      } catch {
        // §15 清理自愈：追踪仓被删除（用户在面板清理工作区）→ 重建空仓重试一次；再失败放弃本仓（绝不影响原命令）
        try {
          await this.rebuildStore(rt);
          await this.beforeBoundary(rt, pending);
        } catch {
          this.errorCount += 1;
          continue;
        }
      }
      pending.repos.add(root);
      this.turnActiveRoots.add(root);
    }
  }

  /** 清理自愈：重建（被删/损坏的）追踪仓为全新空仓并替换运行时（ensureStore 幂等建仓） */
  private async rebuildStore(rt: StoreRuntime): Promise<void> {
    if (this.rootBlocked(rt.handle.root)) return; // blacklisted/home: never recreate
    const h = await ensureStore({
      repoRoot: rt.handle.root,
      sessionId: this.sessionId,
      role: rt.handle.role,
      scope: this.opts.scope,
      builtinExcludes: this.opts.builtinExcludes,
      extraExcludes: this.opts.extraExcludes,
      includeExtra: this.opts.includeExtra,
    });
    this.register(h, rt.resident);
  }

  /**
   * [P0-2] after 边界 + 台账 store 条目（探测门第二级）：diff-index --quiet +
   * ls-files --others（≤2 条读）判净；干净 → 本仓零写入（不 add/不 write-tree/
   * 不 commit/不打 tag）；疑似变化 → 枚举取 add 路径提交 + 成对懒打 tag：
   *   before-<op> → after 提交的 parent（= before 边界引用：懒提交 sha 或旧 tip；
   *                 root commit → null → partial 首触语义自然成立）
   *   after-<op>  → 新 commit（「按 commit sha 打」）
   * 无变化 op 零 tag（refs 膨胀止血）。per-gitDir 串行队列保证同仓读改写序列原子化。
   */
	private async afterBoundary(rt: StoreRuntime, pending: PendingOp, tagBase = String(pending.op)): Promise<StoreLedgerEntry | null> {
		if (this.rootBlocked(rt.handle.root)) return null;
		return queueRepo(rt.handle.gitDir, async () => {
			// [P0-2] 探测门：diff-index --quiet 内容精确（纯 touch 被 refresh 消化，不受
			// ls-files -m 的 stat 假阳性影响）+ ls-files --others 补 untracked；干净 → 零写。
			// 疑似变化（1/128/探测失败）→ 枚举取 add 路径走全量（commitOn 的 tree 比较兜底假阳性）。
			const probe = await rt.git.probeTrackedDirty(rt.handle.branch);
			if (this.rootBlocked(rt.handle.root)) return null; // probe timed out and blacklisted: skip this store for this op
			if (probe.status === 0) {
				const un = await rt.git.tryRun(["ls-files", "--others", "--exclude-standard"]);
				if (!un.ok || !un.stdout.trim()) return null; // 无变化：零写
			}
			const pre = await this.enumerateCandidates(rt);
			if (pre.paths.length === 0) return null; // 兜底：探测报变化但枚举为空
			const meta: CommitMeta = {
				op: pending.op,
				entryId: pending.entryId,
				msgSeq: pending.msgSeq,
				tool: pending.toolName,
				phase: "after",
				sessionId: this.sessionId,
				cwd: this.cwd,
				repoRoot: rt.handle.root,
				userHead: pending.userHead,
			};
			const sha = await this.commitOn(rt, meta, pending.summary, { pre });
			if (!sha) return null; // tree 兜底：候选非空但 parentTree===tree（假阳性防护）
			const short = rt.handle.branch.split("/").pop() || "s";
			const parent = await rt.git.tryRun(["rev-parse", "--verify", "--quiet", `${sha}^`]);
			const beforeRef = parent.ok && parent.stdout.trim() ? parent.stdout.trim() : null;
			if (beforeRef) {
				try { await rt.git.run(["tag", `aiti/${short}/before-${tagBase}`, beforeRef]); } catch { /* 已存在则跳过 */ }
			}
			try { await rt.git.run(["tag", `aiti/${short}/after-${tagBase}`, sha]); } catch { /* 已存在则跳过 */ }
      const { files, paths, truncated } = await this.diffStat(rt, beforeRef, sha);
      return {
        root: rt.handle.root,
        before: beforeRef,
        after: sha,
        files,
        paths,
        pathsTruncated: truncated || undefined,
        // 首触 gap：before=null 即 partial（§3.7）
        partial: beforeRef === null,
      };
    });
  }

  /**
   * [P0-2] before 边界（探测门第一级 + 懒提交）：
   *   diff-index --quiet <branch>：0=无手改 → 跳过提交（本边界零写）；
   *   1=有手改 → 懒提交（「手改独立快照」语义保持）；128=分支不存在（首触/新会话）
   *   或其他失败 → fallback 全量流程（commitOn 无候选自跳过，不会产生空引导提交）。
   * before 引用不在此处读取：after 边界由 after 提交的 parent 推导（见 PendingOp.repos）。
   */
  private async beforeBoundary(rt: StoreRuntime, pending: PendingOp): Promise<void> {
    if (this.rootBlocked(rt.handle.root)) return;
    return queueRepo(rt.handle.gitDir, async () => {
      const probe = await rt.git.probeTrackedDirty(rt.handle.branch);
      if (this.rootBlocked(rt.handle.root)) return; // probe timed out and blacklisted: skip this store for this op
      if (probe.status === 0) return; // 无手改：零写（新会话空 index 对既有分支报 1 → 走下方全量=首 op 快照，与现状一致）
      const meta: CommitMeta = {
        op: pending.op,
        entryId: pending.entryId,
        msgSeq: pending.msgSeq,
        tool: pending.toolName,
        phase: "before",
        sessionId: this.sessionId,
        cwd: this.cwd,
        repoRoot: rt.handle.root,
        userHead: pending.userHead,
      };
      await this.commitOn(rt, meta, pending.summary, {});
    });
  }

  /** tool_execution_end（执行后）：after 提交（探测门）+ 台账行（真实顺序落，§3.4） */
  async onToolExecutionEnd(toolCallId: string, _isError?: boolean): Promise<void> {
    const pending = this.pending.get(toolCallId);
    if (!pending) return; // 纯读工具/只读短路/未知事件：跳过（兜底由 turn_end 覆盖）
    this.pending.delete(toolCallId);
    const t1 = Date.now();
    const stores: StoreLedgerEntry[] = [];
    // [P0-3b] 只遍历本 op 参与的仓（pending.repos），不再遍历全部 stores
    for (const root of pending.repos) {
      const rt = this.stores.get(root);
      if (!rt) continue; // 仓已移除（工作区开关）：本 op 该仓不落
      if (!isValidGitDir(rt.handle.gitDir)) {
        // op 中间仓被清理：重建空仓 → after 全量快照（root commit → partial 语义自然成立）
        try { await this.rebuildStore(rt); }
        catch { this.errorCount += 1; continue; }
      }
      let entry: StoreLedgerEntry | null = null;
      try {
        entry = await this.afterBoundary(rt, pending);
      } catch {
        try { await this.rebuildStore(rt); entry = await this.afterBoundary(rt, pending); }
        catch { this.errorCount += 1; continue; }
      }
      if (entry) stores.push(entry);
    }
    // [P0-2] 无变化 op 不落台账：无 store 条目且无外溢 → 整行省略（时间线不再出现
    // files 全 0 空条目；op 号跳号由消费方对齐——plan-first 原生容忍，§5 已审计）。
    // 带外溢的行必须保留（leaks 是外溢写入的唯一记录）。
    if (stores.length === 0 && pending.leaks.length === 0) {
      this.stats.opsNoChange += 1;
      return;
    }
    const row: LedgerRow = {
      op: pending.op,
      entryId: pending.entryId,
      userEntryId: pending.userEntryId,
      prompt: pending.prompt ?? null,
      msgSeq: pending.msgSeq,
      tool: pending.toolName,
      summary: pending.summary,
      t0: pending.t0,
      t1,
      cwd: this.cwd,
      userHead: pending.userHead,
      parent: this.opts.parentSessionId ?? null,
      // [P1-2] additive 主体/模型字段（旧台账行缺省兼容；agent 恒 "pi"——pi 运行时会话专属追踪器）
      agent: "pi",
      ...(() => {
        const m = this.opts.getModel?.();
        if (!m) return {};
        const model = [m.provider, m.modelId].filter(Boolean).join("/");
        return model ? { model } : {};
      })(),
      // [P1-2 尾巴] additive 方案绑定（planRel）+ 生命周期 phase（从 planRel 文档 front-matter 状态 tag 推导）
      ...(() => {
        const rel = this.opts.getPlanRel?.();
        return rel ? { planRel: rel } : {};
      })(),
      // [A01 方向1] 共享 worktree 并行污染打标：非核心写工具（mcp__*/自定义工具——名字无法自证
      // 写能力）的 op 变更照记（不漏记、回滚安全），但打 suspect=「可疑并行污染」；
      // 消费方（plan-first 绑定向导 md 检测/绿标清单）过滤 suspect 行，避免误报他 session 的文件。
      ...(!KNOWN_WRITE_TOOLS.has(pending.toolName) ? { suspect: true } : {}),
      stores,
      leaks: pending.leaks,
    };
    appendRow(ledgerFileFor(this.opts.dataDir, this.sessionId), row);
    this.stats.opsAccounted += 1;
    this.onLedgerRow?.(row);
  }

  /**
   * turn_end：无条件兜底（§3.5）——各仓脏则 flush commit（不占 op 编号、不写台账行）。
   * [P0-3d] flush 收敛：常驻仓（primary/watchPaths/trackNestedRepos）+ 本 turn 参与过
   * op 的仓；无 op 命中且非常驻的仓跳过（不再全 stores 各烧 2 条枚举）。
   */
  async onTurnEnd(): Promise<void> {
    if (!this.initialized || this.stores.size === 0) return;
    const roots = new Set<string>();
    for (const rt of this.stores.values()) if (rt.resident) roots.add(rt.handle.root);
    for (const root of this.turnActiveRoots) if (this.stores.has(root)) roots.add(root);
    for (const root of roots) {
      const rt = this.stores.get(root);
      if (!rt) continue;
      // 整个 flush（枚举读 + 提交写）入同仓串行队列：与边界提交序列严格串行，
      // 防异步化后 flush 与 before/after 交错（原同步实现天然串行）。
      await queueRepo(rt.handle.gitDir, async () => {
        const pre = await this.enumerateCandidates(rt);
        if (pre.paths.length === 0) return; // 干净（相对会话分支，由 commitOn 判定）或全部被过滤
        // 安全预算：argv+env 总量受 execve ARG_MAX 限制（Linux ~2MB），
        // 预留 64KB 给 env+git 剩余参数，summary 上限 ~2MB
        // Early cut so the huge join never materializes; buildMessage clamps
        // again (single-argv kernel limit) as the authoritative backstop.
        const MAX_SUMMARY_BYTES = 48 * 1024;
        let cutCount = pre.paths.length;
        {
          let bytes = 0;
          for (let i = 0; i < pre.paths.length; i++) {
            const add = (i > 0 ? 2 : 0) + Buffer.byteLength(pre.paths[i], "utf8");
            if (bytes + add > MAX_SUMMARY_BYTES) { cutCount = i; break; }
            bytes += add;
          }
        }
        const shown = pre.paths.slice(0, cutCount).join(", ");
        const suffix = cutCount < pre.paths.length ? ` ... (+${pre.paths.length - cutCount} more)` : "";
        const summary = `_turn_flush: turn-end residue checkpoint\n\nFiles (${pre.paths.length}): ${shown}${suffix}`;
        const flushHead = rt.handle.role === "primary" ? await userRepoHead(rt.handle.root) : "-";
        await this.commitOn(rt, {
          op: this.lastOp || 0,
          entryId: this.lastEntryId,
          msgSeq: Math.max(this.msgSeq, 1),
          tool: "_turn_flush",
          phase: "after",
          sessionId: this.sessionId,
          cwd: this.cwd,
          repoRoot: rt.handle.root,
          userHead: flushHead,
        }, summary, { pre });
      });
    }
  }

	/* ---------------- plan 采认记账（fusion 实施档 §2.3：begin/end/note 三原语） ---------------- */

	private planSeq = 0;

	/** 合成 pending（复用 before/after 边界提交管线；不占引擎 op 编号——台账 plan 行与
	 *  rollback 行同策略：kind 标识 + 时间序，op=lastOp 仅作 commit message 占位） */
	private syntheticPending(summary: string): PendingOp {
		this.ensureUserEntryId(); // [B2] same as the main path: lazy parse before plan-row attribution
		return {
			op: this.lastOp || 0,
			toolCallId: `plan-record-${++this.planSeq}`,
			toolName: "plan-accept",
			summary,
			t0: Date.now(),
			entryId: this.opts.getEntryId?.() ?? null,
			userEntryId: this.turnUserEntryId,
			prompt: this.turnPrompt,
			msgSeq: Math.max(this.msgSeq, 1),
			userHead: "-",
			leaks: [],
			repos: new Set(),
		};
	}

	/** base: snapshot the workspace into the session branch at sandbox seal; returns the base commit (merge-base for three-way merge).
	 *  clean -> returns the branch tip (zero writes); dirty -> full commit (tracked + untracked, same scope as turn flush).
	 *  no store / failure -> null (caller degrades to the baseHashes split). */
	async planRecordBase(summary = "sandbox base"): Promise<string | null> {
		if (!this.initialized || this.noStore) return null;
		const rt = this.primary;
		if (!rt || !isValidGitDir(rt.handle.gitDir)) return null;
		try {
			return await queueRepo(rt.handle.gitDir, async () => {
				const pending = this.syntheticPending(summary);
				try { pending.userHead = await userRepoHead(rt.handle.root); } catch { /* keep "-" */ }
				const pre = await this.enumerateCandidates(rt);
				if (pre.paths.length > 0) {
					const meta: CommitMeta = {
						op: this.lastOp || 0,
						entryId: pending.entryId,
						msgSeq: Math.max(this.msgSeq, 1),
						tool: "plan-sandbox-base",
						phase: "before",
						sessionId: this.sessionId,
						cwd: this.cwd,
						repoRoot: rt.handle.root,
						userHead: pending.userHead,
					};
					await this.commitOn(rt, meta, summary, { pre });
				}
				const tip = await rt.git.tryRun(["rev-parse", "--verify", "--quiet", rt.handle.branch]);
				return tip.ok && tip.stdout.trim() ? tip.stdout.trim() : null;
			});
		} catch {
			return null;
		}
	}

	/** begin：采认执行前打 before 边界（脏才提交，flush 同语义）。无 store → null（调用方降级）。
	 *  before 提交失败同样返回 null——end 退化为「只落台账行」，采认主流程绝不受影响。 */
	async planRecordBegin(summary: string): Promise<string | null> {
		if (!this.initialized || this.noStore) return null;
		const rt = this.primary;
		if (!rt || !isValidGitDir(rt.handle.gitDir)) return null;
		const id = `plan-${++this.planSeq}`;
		try {
			const pending = this.syntheticPending(summary);
			try { pending.userHead = await userRepoHead(rt.handle.root); } catch { /* keep "-" */ }
			await this.beforeBoundary(rt, pending);
		} catch {
			return null;
		}
		return id;
	}

	/** end：accepted → after 边界（成对懒 tag，tag 基 = recordId）+ 台账单一 op
	 *  （kind=plan-accept，带 stores[]——时间线/回滚按「有无 stores[]」分派）；
	 *  rolledback（门禁失败整单回滚）→ 工作区已恢复原状无净 diff，只落台账行（kind=plan-rollback）。
	 *  台账行带 kind 无 op 编号（readRows/recoverLastOp 只认 op 行，天然忽略；web 消费侧对
	 *  plan 行容错——与 P1-1 op-less 行同共存语义，字段为其超集）。 */
	async planRecordEnd(recordId: string | null, info: { outcome: "accepted" | "rolledback"; summary?: string; sandbox?: string; files?: string[]; deletions?: string[]; conflicts?: string[]; mission?: string | null }): Promise<void> {
		const t = Date.now();
		const row: Record<string, unknown> = {
			kind: info.outcome === "accepted" ? "plan-accept" : "plan-rollback",
			tool: "plan-accept",
			summary: String(info.summary || "").slice(0, 500),
			t,
			t0: t,
			t1: t,
			sandbox: String(info.sandbox || ""),
			files: (info.files || []).map(String).filter(Boolean),
			deletions: (info.deletions || []).map(String).filter(Boolean),
			conflicts: (info.conflicts || []).map(String).filter(Boolean),
			mission: info.mission || null,
			cwd: this.cwd,
			agent: "pi",
		};
		const planRel = this.opts.getPlanRel?.();
		if (planRel) row.planRel = planRel;
		if (recordId && info.outcome === "accepted" && this.initialized && !this.noStore) {
			const rt = this.primary;
			if (rt && isValidGitDir(rt.handle.gitDir)) {
				try {
					const entry = await this.afterBoundary(rt, this.syntheticPending(String(row.summary)), recordId);
					if (entry) row.stores = [entry];
				} catch { /* 提交失败：台账行照落（无 stores 形态） */ }
			}
		}
		appendRow(ledgerFileFor(this.opts.dataDir, this.sessionId), row as unknown as LedgerRow);
		this.onLedgerRow?.(row as unknown as LedgerRow);
	}

	/** note：丢弃（无文件变更，不 commit）——纯台账行 kind=plan-discard。 */
	async planRecordNote(info: { summary?: string; sandbox?: string; projectDir?: string }): Promise<void> {
		const t = Date.now();
		const row: Record<string, unknown> = {
			kind: "plan-discard",
			tool: "plan-accept",
			summary: String(info.summary || "").slice(0, 500),
			t,
			t0: t,
			t1: t,
			sandbox: String(info.sandbox || ""),
			cwd: info.projectDir || this.cwd,
			agent: "pi",
		};
		const planRel = this.opts.getPlanRel?.();
		if (planRel) row.planRel = planRel;
		appendRow(ledgerFileFor(this.opts.dataDir, this.sessionId), row as unknown as LedgerRow);
		this.onLedgerRow?.(row as unknown as LedgerRow);
	}

	/* ---------------- plan three-way merge (fusion plan section 4.10) ---------------- */

	/** Declared-set three-way merge: base = sandbox seal point, ours = current workspace, theirs = base + declared set.
	 *  Read-only store (never writes the real workspace); the caller owns persistence/markers/gate.
	 *  clean carries merged content or deletions; conflicts carry base/ours/theirs (no content for binary/oversized).
	 *  no store / missing base / merge-tree failure -> status=unavailable (caller falls back to the hash split). */
	async planMerge(input: { baseCommit: string; viewRoot: string; files: string[]; deletions: string[]; maxFileKB?: number }): Promise<PlanMergeResult> {
		const unavailable = (reason: string): PlanMergeResult => ({ status: "unavailable", clean: [], conflicts: [], reason });
		if (!this.initialized || this.noStore) return unavailable("no store");
		const rt = this.primary;
		if (!rt || !isValidGitDir(rt.handle.gitDir)) return unavailable("invalid store");
		const base = String(input.baseCommit || "").trim();
		if (!/^[0-9a-f]{40,64}$/.test(base)) return unavailable("bad base");
		const capBytes = (Number(input.maxFileKB) > 0 ? Number(input.maxFileKB) : 2048) * 1024;
		const readBlob = async (treeish: string, rel: string): Promise<{ text: string | null; binary: boolean; large: boolean }> => {
			const sizeR = await rt.git.tryRun(["cat-file", "-s", `${treeish}:${rel}`]);
			if (!sizeR.ok) return { text: null, binary: false, large: false };
			if (Number(sizeR.stdout.trim()) > capBytes) return { text: null, binary: false, large: true };
			const r = await rt.git.tryRun(["cat-file", "blob", `${treeish}:${rel}`]);
			if (!r.ok) return { text: null, binary: false, large: false };
			return { text: r.stdout, binary: r.stdout.includes("\0"), large: false };
		};
		// The before boundary must run outside the queue: beforeBoundary/commitOn enqueue
		// internally, and queueRepo is not reentrant (self-deadlock inside the queue).
		// ours cannot rely on beforeBoundary alone (it skips pure-untracked files); use the
		// same full commit as planRecordBase (enumerateCandidates covers untracked) so that
		// ours contains the complete workspace state.
		const baseOk = await rt.git.tryRun(["cat-file", "-e", `${base}^{commit}`]);
		if (!baseOk.ok) return unavailable("base not found");
		try {
			const pending = this.syntheticPending("plan merge");
			try { pending.userHead = await userRepoHead(rt.handle.root); } catch { /* keep "-" */ }
			await queueRepo(rt.handle.gitDir, async () => {
				const pre = await this.enumerateCandidates(rt);
				if (pre.paths.length > 0) {
					const meta: CommitMeta = {
						op: this.lastOp || 0,
						entryId: pending.entryId,
						msgSeq: Math.max(this.msgSeq, 1),
						tool: "plan-sandbox-ours",
						phase: "before",
						sessionId: this.sessionId,
						cwd: this.cwd,
						repoRoot: rt.handle.root,
						userHead: pending.userHead,
					};
					await this.commitOn(rt, meta, "plan merge ours", { pre });
				}
			});
			return await queueRepo(rt.handle.gitDir, async (): Promise<PlanMergeResult> => {
				const oursR = await rt.git.tryRun(["rev-parse", "--verify", "--quiet", rt.handle.branch]);
				if (!oursR.ok || !oursR.stdout.trim()) return unavailable("no ours");
				const ours = oursR.stdout.trim();
				const idx = path.join(rt.handle.gitDir, `plan-merge-${process.pid}-${Date.now()}.idx`);
				const idxOpt = { indexFile: idx };
				try {
					await rt.git.run(["read-tree", base], idxOpt);
					for (const rel of input.files) {
						const abs = path.join(input.viewRoot, rel);
						let st: fs.Stats;
						try { st = await fs.promises.lstat(abs); } catch { return unavailable(`missing view file: ${rel}`); }
						if (st.isDirectory()) return unavailable(`directory deliverable: ${rel}`);
						let oid: string;
						let mode: string;
						if (st.isSymbolicLink()) {
							oid = (await rt.git.run(["hash-object", "-w", "--stdin"], { ...idxOpt, input: await fs.promises.readlink(abs) })).trim();
							mode = "120000";
						} else {
							oid = (await rt.git.run(["hash-object", "-w", "--", abs], idxOpt)).trim();
							mode = st.mode & 0o111 ? "100755" : "100644";
						}
						await rt.git.run(["update-index", "--add", "--cacheinfo", `${mode},${oid},${rel}`], idxOpt);
					}
					for (const rel of input.deletions) await rt.git.run(["update-index", "--force-remove", "--", rel], idxOpt);
					const tipTree = (await rt.git.run(["write-tree"], idxOpt)).trim();
					const tip = (await rt.git.run(["commit-tree", tipTree, "-p", base, "-m", "plan-sandbox declared tip"], idxOpt)).trim();
					// zdiff3 markers (base section inline) need git >= 2.35; older git ignores
					// the config via exit 129 -> retry plain (markers fall back to merge style).
					let mt = await rt.git.tryRun(["-c", "merge.conflictStyle=zdiff3", "merge-tree", "--write-tree", "--messages", `--merge-base=${base}`, ours, tip]);
					if (!mt.ok && mt.status === 129) mt = await rt.git.tryRun(["merge-tree", "--write-tree", "--messages", ours, tip]);
					if (mt.status !== 0 && mt.status !== 1) return unavailable(`merge-tree failed: ${mt.stderr.slice(0, 200)}`);
					const lines = mt.stdout.split("\n");
					const mergedTree = (lines[0] || "").trim();
					if (!/^[0-9a-f]{40,64}$/.test(mergedTree)) return unavailable("merge-tree produced no tree");
					const stages = new Map<string, Set<number>>();
					for (const l of lines) {
						const mm = /^\d{6} [0-9a-f]+ ([123])\t(.+)$/.exec(l);
						if (!mm) continue;
						const rel = mm[2]!;
						if (!stages.has(rel)) stages.set(rel, new Set());
						stages.get(rel)!.add(Number(mm[1]));
					}
					const clean: PlanMergeCleanEntry[] = [];
					const conflicts: PlanMergeConflictEntry[] = [];
					// Conflicts come from stage entries: for modify/delete merge-ort keeps the ours
					// version, so the merged tree equals ours and diff(ours,merged) is empty —
					// stage entries are the only reliable source.
					for (const [rel, st] of stages) {
						const b = st.has(1) ? await readBlob(base, rel) : null;
						const o = st.has(2) ? await readBlob(ours, rel) : null;
						const th = st.has(3) ? await readBlob(tip, rel) : null;
						const binary = !!(b?.binary || o?.binary || th?.binary);
						const large = !!(b?.large || o?.large || th?.large);
						const kind: PlanMergeConflictEntry["kind"] = binary
							? "binary"
							: large
								? "too-large"
								: st.has(1) && st.has(2) && st.has(3)
									? "content"
									: st.has(2) && st.has(3)
										? "add-add"
										: st.has(2)
											? "modify-delete"
											: st.has(3)
												? "delete-modify"
												: "other";
						conflicts.push({ rel, kind, base: b?.text ?? null, ours: o?.text ?? null, theirs: th?.text ?? null });
					}
					const dt = await rt.git.tryRun(["diff-tree", "-r", "--name-status", "--no-commit-id", "-z", ours, mergedTree]);
					if (!dt.ok) return unavailable("diff-tree failed");
					const parts = dt.stdout.split("\0").filter(Boolean);
					for (let i = 0; i + 1 < parts.length; i += 2) {
						const status = parts[i]!;
						const rel = parts[i + 1]!;
						if (stages.has(rel)) continue; // conflicts already collected from stage entries
						if (status === "D") {
							const dw = await readBlob(ours, rel);
							clean.push({ rel, kind: "delete", ours: dw.text ?? undefined });
						} else {
							const c = await readBlob(mergedTree, rel);
							if (c.text === null) {
								clean.push({ rel, kind: "write", ...(c.large ? { oversized: true } : { binary: true }) });
							} else {
								const ls = await rt.git.tryRun(["ls-tree", mergedTree, "--", rel]);
								const mode = parseInt((ls.stdout.split(/\s+/)[0] || "100644"), 8) || 0o100644;
								const w = await readBlob(ours, rel);
								clean.push({ rel, kind: "write", content: c.text, mode, ours: w.text ?? undefined });
							}
						}
					}
					return { status: conflicts.length > 0 ? "conflict" : "merged", clean, conflicts, mergedTree };
				} finally {
					fs.rmSync(idx, { force: true });
				}
			});
		} catch {
			return unavailable("merge failed");
		}
	}

	/* ---------------- 内部：提交与探测 ---------------- */

  /**
   * 枚举/传入候选 → 过滤 → add → gitlink 兜底（[P1-1] 每 turn 一次）→ write-tree →
   * commit-tree → update-ref。无变化（parentTree===tree）或（新分支且无候选）→ 返回
   * null——[P0-2] 不再产生空提交；tag 已移至 afterBoundary 成对懒打（flush 提交不打 tag）。
   *
   * 全异步（execFile）：不阻塞事件循环；同仓序列由调用方的 queueRepo 串行化。
   * 不经 HEAD/工作区 checkout：plumbing 三步（write-tree → commit-tree → update-ref 分支），
   * 同仓多会话各走各分支、互不干扰（每会话独立 GIT_INDEX_FILE）。
   */
  private async commitOn(rt: StoreRuntime, meta: CommitMeta, summary: string, opts: { pre?: { paths: string[]; skipped: number } } = {}): Promise<string | null> {
    if (this.rootBlocked(rt.handle.root)) return null;
    const branch = rt.handle.branch;
    // parent commit + parent tree 一次 rev-parse 拿全（两个 rev 一次调用，省一个 fork/边界）。
    // 分支不存在时 git 回显原参数且 exit≠0 → 只认 hex 行；tree 意外缺失时回退单查。
    const rp = await rt.git.tryRun(["rev-parse", "--quiet", branch, `${branch}^{tree}`]);
    const rpLines = rp.ok
      ? rp.stdout.trim().split("\n").map((l) => l.trim()).filter((l) => /^[0-9a-f]{40,64}$/.test(l))
      : [];
    const parent = rpLines[0] ?? null;
    let parentTree: string | null = rpLines[1] ?? null;
    if (parent && !parentTree) {
      const t = await rt.git.tryRun(["rev-parse", "--verify", "--quiet", `${branch}^{tree}`]);
      parentTree = t.ok ? t.stdout.trim() : null;
    }

    // v3：枚举候选（与 add 同一套 exclude 评估）→ 大小过滤 → add → commit（§3.4）
    const { paths: addPaths, skipped } = opts.pre ?? await this.enumerateCandidates(rt);
    // 分支 newborn 且本次无内容：不产生空引导提交（§3.7）
    if (addPaths.length === 0 && parentTree === null) {
      this.lastSkipped = skipped;
      return null;
    }
    for (const batch of chunkPathsForAdd(addPaths)) {
      const r = await rt.git.tryRun(["add", "--", ...batch]);
      if (!r.ok) {
        // Timeout = oversized work-tree: abort the whole op instead of degrading to
        // per-file adds (each would pay the timeout again).
        if (r.timedOut || this.rootBlocked(rt.handle.root)) return null;
        // 批次内有 git 无法索引的文件（Windows 保留设备名 nul 等）→ 整批 fatal。
        // 降级逐文件 add：坏文件跳过（计错误数），不拖垮整个追踪提交。
        for (const p of batch) {
          const one = await rt.git.tryRun(["add", "--", p]);
          if (!one.ok) {
            this.errorCount += 1;
            if (one.timedOut) return null;
          }
        }
      }
    }
    // 嵌套仓/submodule 兜底：staged gitlink（160000）→ 剔除 + exclude。
    // submodule（.git 为指针文件）只排除不入库；真嵌套仓（.git 为目录）注册副 store。
    // [P1-1] 降频：每 turn 每仓至多一次（scanNestedRepos 的 exclude 已覆盖主路径，兜底可低频）。
    // 整段防弹：失败不影响 commit 本体。
    if (!this.gitlinkScanTurn.has(rt.handle.root)) {
      this.gitlinkScanTurn.add(rt.handle.root);
      try {
        const staged = (await rt.git.tryRun(["ls-files", "-s"])).stdout;
        for (const line of staged.split("\n")) {
          const tab = line.indexOf("\t");
          if (tab < 0 || !line.startsWith("160000 ")) continue;
          const glPath = line.slice(tab + 1).trim();
          if (!glPath) continue;
          excludeNestedInParent(rt.handle, glPath.endsWith("/") ? glPath : glPath + "/");
          await rt.git.run(["rm", "--cached", "--", glPath]);
          const abs = path.join(rt.handle.workTree, glPath);
          let real = false;
          try { real = fs.statSync(path.join(abs, ".git")).isDirectory() && fs.existsSync(path.join(abs, ".git", "HEAD")); } catch {}
          if (real && this.workspaceConfig?.trackNestedRepos === true && !this.stores.has(abs)) {
            try { await this.ensureSecondary(abs, true); } catch { /* init 失败按无仓处理 */ }
          }
        }
      } catch (e) {
        this.errorCount += 1; // 兜底失败不阻塞 commit 本体
      }
    }
    const tree = (await rt.git.run(["write-tree"])).trim();
    // 无变化：跳过（[P0-2] primary/副仓统一「脏才提交」，空提交消失）
    if (parentTree !== null && parentTree === tree) {
      this.lastSkipped = skipped;
      return null;
    }
    const msg = buildMessage(meta, summary);
    const args = ["commit-tree", tree];
    if (parent) args.push("-p", parent);
    args.push("-F", "-");
    // Message goes over stdin: Windows caps the whole command line at 32767
    // chars, so a large summary in argv dies with spawn ENAMETOOLONG.
    const sha = (await rt.git.run(args, { input: msg })).trim();
    await rt.git.run(["update-ref", branch, sha]);
    this.lastSkipped = skipped;
    return sha;
  }

  private lastSkipped = 0;

  /**
   * v3 枚举（§3.4②③）：git 自己的枚举（ls-files 与 add 同一套 exclude 评估，
   * 杜绝 status/add 判定不一致的硬失败类）+ statSync 大小过滤。
   * [P0-2] 本函数同时是 after 边界的探测门：输出即 add 路径，空输出 = 无变化。
   */
  private async enumerateCandidates(rt: StoreRuntime): Promise<{ paths: string[]; skipped: number }> {
    if (this.rootBlocked(rt.handle.root)) return { paths: [], skipped: 0 };
    const paths: string[] = [];
    let skipped = 0;
    const un = await rt.git.tryRun(["ls-files", "--others", "--exclude-standard"]);
    const md = await rt.git.tryRun(["ls-files", "-m", "-d"]);
    for (const line of ((un.ok ? un.stdout : "") + "\n" + (md.ok ? md.stdout : "")).split("\n")) {
      const p = line.trim();
      if (!p) continue;
      // belt：追踪仓自身不入库（§13.3①；info/exclude 已有 .aiti-trace/，此处双保险）
      if (p === ".aiti-trace" || p.startsWith(".aiti-trace/") || p.includes("/.aiti-trace/") || p.endsWith("/.aiti-trace")) continue;
      // belt：Windows 保留设备名（bash 误 `> nul` 建出的真实 nul 等）不入库——
      // info/exclude v2 已排除，此处防未升级仓/否定规则救回
      if (isWindowsReservedPath(p)) continue;
      // untracked 新文件：大小过滤（tracked 的修改/删除不过滤——内容变化本身值得记）
      const tracked = md.ok && (md.stdout + "\n").includes("\n" + p + "\n") || md.stdout.startsWith(p + "\n") || md.stdout === p;
      if (!tracked) {
        try {
          if (fs.statSync(path.join(rt.handle.workTree, p)).size > this.opts.maxFileKB * 1024) { skipped += 1; continue; }
        } catch { /* 已消失：跳过 */ }
      }
      paths.push(p);
    }
    return { paths, skipped };
  }

  /** before..after 的 name-status 统计与路径（partial 时退化为 after 提交自身 diff） */
  private async diffStat(rt: StoreRuntime, before: string | null, after: string): Promise<{
    files: StoreFileCounts;
    paths: string[];
    truncated: boolean;
  }> {
    const files: StoreFileCounts = { M: 0, A: 0, D: 0, skipped: this.lastSkipped };
    // partial（before=null）：退化为 after 提交自身 diff；--root 兼容分支首 commit（after^ 不存在）
    const args = before ? ["diff", "--name-status", `${before}..${after}`]
                        : ["diff-tree", "-r", "--name-status", "--root", after];
    const res = await rt.git.tryRun(args);
    let paths: string[] = [];
    if (res.ok) {
      for (const line of res.stdout.split("\n")) {
        if (!line.trim()) continue;
        const parts = line.split("\t");
        const code = parts[0][0];
        const p = parts.length > 2 ? parts[2] : parts[1];
        if (p) paths.push(p);
        if (code === "A") files.A += 1;
        else if (code === "D") files.D += 1;
        else files.M += 1; // M/R/C/T 等归 M
      }
    }
    let truncated = false;
    if (paths.length > 50) {
      truncated = true;
      paths = paths.slice(0, 50);
    }
    return { files, paths, truncated };
  }
}

function summarize(toolName: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  if (toolName === "bash" && typeof i.command === "string") {
    return i.command.split("\n")[0].slice(0, 200);
  }
  const p = i.path ?? i.file_path ?? i.filePath;
  if (typeof p === "string") return `${toolName}: ${p}`;
  return String(toolName);
}

export { storeGitDir };
