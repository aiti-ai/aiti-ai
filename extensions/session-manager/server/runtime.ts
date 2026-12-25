/**
 * session-manager — server runtime singleton (index + settings + archive).
 * One per data dir, cached; holds the SQLite connection for the process.
 */
import { existsSync, readFileSync, writeFileSync, statSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { EXT_ARCHIVE_REF, type SessionIndex } from "../lib/session-index.ts";
import { createIndexFacade, type IndexFacade } from "../lib/session-index-async.ts";
import { indexDbPath } from "../lib/index-db-path.ts";
import {
  collectCandidates, writeArchive, writeArchiveFromBytes, deleteOriginals, packageNameFor,
  extractToCache, extractToCacheAsync, cachedExtractPath, clearCache, cacheBytes,
  readArchiveManifest, removeFromArchive,
  restoreFromArchive, archivePackagesDir, findEntry, extractFromArchive, type ArchiveCandidate,
} from "../lib/session-archive.ts";
import { createHash } from "node:crypto";
import { extId, type AgentAdapter } from "../lib/agents/types.ts";
import {
  backfillArchiveIndexIntoIndex, invalidateArchiveScanCache, scanArchiveEntries, archiveDirKey,
  type ArchiveBackfillResult,
} from "../lib/archive-backfill.ts";
export { invalidateArchiveScanCache };

export interface Settings {
  archiveAgeDays: number;
  maxLiveSizeMb: number;
  autoArchive: boolean;
  autoArchiveIntervalH: number;
  /** M1: external source lifecycle state (agent → active/watermark/lastSyncAt). */
  extSources?: Record<string, { active: boolean; watermarkMs?: number; lastSyncAt?: string }>;
  /** M2 audit: completed imports (composite ext id → pi session) for idempotency. */
  extImports?: Record<string, {
    sessionId: string;
    path: string;
    /** The summary + JSONL package written beside the imported pi session. */
    handoff?: { v: number; dir: string; summaryPath: string; transcriptPath: string };
  }>;
  /** §4.8 explicitly registered provider extensions (persisted in the same settings file). */
  extRegisteredProviders?: string[];
}

const DEFAULTS: Settings = {
  archiveAgeDays: 90,
  maxLiveSizeMb: 20,
  autoArchive: true,
  autoArchiveIntervalH: 6,
};

export interface ExtCoreLike {
  /** OS home dir for path resolution (pi-agent dir anchors); failures fall back at call sites. */
  getHomeDir(): Promise<string>;
  listSessions(options?: { refresh?: boolean }): Promise<Array<{ id: string; path: string; cwd: string; modified: string; name?: string; messageCount?: number; firstMessage?: string; lastRun?: { status?: string; at?: string; error?: string } }>>;
  getRunningSessionIds(): Promise<string[]>;
  /** Attached (alive, possibly idle) rpc sessions — optional for old cores; guards fall back to running-only. */
  getAliveSessionIds?(): Promise<string[]>;
  /** Live agent processes from the shared on-disk registry (detached subprocesses outlive their handles). */
  getHostedAgentSessionIds?(): Promise<string[]>;
  /** Actively release an alive-but-idle rpc session (optional — old cores keep the original guard).
   *  Running sessions are never touched (returns "running"); externally held ones return "missing".
   *  opts.force: bound the graceful shutdown, then destroy a wedged idle handle (an idle handle
   *  must never block archiving forever). */
  stopAliveSession?(id: string, opts?: { force?: boolean; timeoutMs?: number }): Promise<"stopped" | "running" | "not-alive" | "missing" | "still-alive">;
}

/** Running ∪ alive: idle-but-open sessions still own their JSONL (next turn recreates it after a move). */
export async function guardedSessionIds(core: ExtCoreLike): Promise<Set<string>> {
  const guarded = new Set(await core.getRunningSessionIds());
  try {
    for (const id of (await core.getAliveSessionIds?.()) ?? []) guarded.add(id);
  } catch { /* old core without the API → running-only guard */ }
  // Detached agent processes are not rpc wrappers of this instance: the shared
  // on-disk registry is the only cross-instance proof they still own their file.
  try {
    for (const id of (await core.getHostedAgentSessionIds?.()) ?? []) guarded.add(id);
  } catch { /* registry unreadable → keep the in-process guard */ }
  return guarded;
}

/**
 * 显式目标（归档/移动）操作前：释放 alive-but-idle 的 rpc handle（对话已结束、
 * 仅 handle 挂载），随后磁盘操作才安全。running 会话不碰（stopAliveSession 返回
 * "running" 自然跳过）；旧核心无 stopAliveSession 时原守卫不变。
 * 返回释放后的守卫集（running ∪ alive）。
 */
export async function releaseIdleFor(ids: string[], core: ExtCoreLike): Promise<Set<string>> {
  const running = new Set(await core.getRunningSessionIds());
  const alive = await guardedSessionIds(core);
  if (!core.stopAliveSession) return alive;
  for (const id of ids) {
    if (!running.has(id) && alive.has(id)) {
      // Idle handle: bound the graceful close and force-destroy it if it wedges — an explicit
      // archive/move must not be refused because a hung idle handle never finishes closing.
      try { await core.stopAliveSession(id, { force: true }); } catch { /* release failed: keep the guard */ }
    }
  }
  // shutdown 异步完成后 wrapper 已退出 registry → 重取守卫集（释放成功的自然消失）
  return guardedSessionIds(core);
}

interface Runtime {
  index: IndexFacade;
  settings: Settings;
  /** Tombstones: ids just archived/deleted/removed → timestamp. Drives the 20s
   *  live-bucket suppression in the sessions assembly (see recentRemovedIds). */
  recentRemoved: Map<string, number>;
}

const runtimes = new Map<string, Runtime>();

export function runtime(configDir: string, opts?: { extDir?: string }): Runtime {
  let r = runtimes.get(configDir);
  if (!r) {
    mkdirSync(join(dirname(configDir), "cache"), { recursive: true }); // 索引等可再生数据的父目录（SQLite 需目录已存在；configDir=<extRoot>/config）
    mkdirSync(archivePackagesDir(configDir), { recursive: true }); // 归档包目录（state 层）
    r = {
      // 异步门面（2026-09-12）：sync/syncExt 重活派发索引 worker（dist/index-worker.mjs，
      // vite 双入口产出），读/小写留主线程；bundle 缺失（未构建/测试环境）自动回落本地实现。
      index: createIndexFacade(indexDbPath(configDir), {
        workerPath: opts?.extDir ? join(opts.extDir, "dist", "index-worker.mjs") : undefined,
      }),
      settings: loadSettings(configDir),
      recentRemoved: new Map(),
    };
    runtimes.set(configDir, r);
  }
  return r;
}

export function settingsPath(configDir: string): string {
  return join(configDir, "settings.json");
}

/** Close and evict the cached runtime for this configDir (shutdown/reload path).
 *  Without the eviction a later runtime() reuse would hand out a closed SQLite
 *  handle (prepare/step throws SQLITE_MISUSE) — extension agentTools closures
 *  call runtime() per execute, so eviction is what makes reload safe. */
export function closeRuntime(configDir: string): void {
  const r = runtimes.get(configDir);
  if (!r) return;
  runtimes.delete(configDir);
  try { r.index.close(); } catch { /* already closed */ }
}

export function loadSettings(configDir: string): Settings {
  try {
    const raw = JSON.parse(readFileSync(settingsPath(configDir), "utf8")) as Partial<Settings>;
    return { ...DEFAULTS, ...raw };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveSettings(configDir: string, s: Settings): void {
  const p = settingsPath(configDir);
  writeFileSync(`${p}.tmp`, JSON.stringify(s, null, 2));
  writeFileSync(p, JSON.stringify(s, null, 2));
}

// ── Recently-removed tombstones (2026-11) ──────────────────────────────
// Archive / real-archive / remove-from-list / delete all "mark then settle" — the
// row leaves the live view at once, but several windows can still report it and
// flash it back before the next refresh removes it again (delete → flash-in →
// flash-out): the host's 5s scan cache still lists the deleted file, an in-flight
// ext source sync re-lists a just-removed session, and stale in-flight responses
// assembled pre-operation land afterwards. The sessions assembly therefore
// suppresses tombstoned ids from the live bucket for a short window. The archived
// bucket is NOT tombstoned — moving into the archive view is the destination.
export const RECENT_REMOVED_MS = 20_000;

/** Record ids as recently removed (call right after the backend op succeeded). */
export function markRecentlyRemoved(configDir: string, ids: string[]): void {
  if (!ids.length) return;
  const m = runtime(configDir).recentRemoved;
  const now = Date.now();
  for (const id of ids) m.set(String(id), now);
}

/** Drop tombstones for ids that legitimately return to the live list (restore). */
export function clearRecentlyRemoved(configDir: string, ids: string[]): void {
  if (!ids.length) return;
  const m = runtime(configDir).recentRemoved;
  for (const id of ids) m.delete(String(id));
}

/** Active (unexpired) tombstoned ids; expired entries are pruned in passing. */
export function recentRemovedIds(configDir: string): Set<string> {
  const m = runtime(configDir).recentRemoved;
  if (!m.size) return new Set();
  const now = Date.now();
  const out = new Set<string>();
  for (const [id, at] of m) {
    if (now - at >= RECENT_REMOVED_MS) m.delete(id);
    else out.add(id);
  }
  return out;
}

// ── Archive <-> index reconciliation ─────────────────────────────────────────────
// dev and prod share one dataDir + sessions dir + state/archive, but each has its own
// index SQLite DB (see lib/index-db-path.ts). An archive written by one instance is
// invisible in the other's archived view until its index learns about the package:
// rows used to be GC'd (live file vanished) and never recreated, so archived sessions
// disappeared from the archived view on the peer instance (2026-12-26: 468 missing on
// prod, 1710 on dev). Reconcile marks live rows archived before sync's GC and schedules
// the worker to backfill rows this index never had (lib/archive-backfill.ts).
let archiveBackfillState: { key: string; running: boolean } | null = null;

function getSessionRowsChunked(index: SessionIndex, ids: string[]): Map<string, ReturnType<SessionIndex["getSession"]>> {
  const out = new Map<string, ReturnType<SessionIndex["getSession"]>>();
  for (let i = 0; i < ids.length; i += 400) {
    for (const [id, row] of index.getSessionBatch(ids.slice(i, i + 400))) out.set(id, row);
  }
  return out;
}

/**
 * Make this instance's index agree with the shared archive packages:
 *   - a live file wins over a stale archived flag (peer restored the session);
 *   - rows whose live file vanished but which live in a package flip to archived before
 *     index.sync's GC runs, so the peer can never GC them out of the archived view.
 * Rows missing entirely are left to the worker backfill.
 */
export function reconcileArchiveMarks(
  configDir: string,
  index: SessionIndex,
  sessions: Array<{ id: string; path?: string }>,
): void {
  const live = sessions.filter((s) => typeof s.path === "string" && s.path && existsSync(s.path)) as Array<{ id: string; path: string }>;
  const liveIds = new Set(live.map((s) => s.id));
  if (live.length) {
    const rows = getSessionRowsChunked(index, live.map((s) => s.id));
    for (const s of live) {
      const row = rows.get(s.id);
      if (row?.archived && row.archiveRef !== EXT_ARCHIVE_REF) index.restoreToLive(s.id, s.path);
    }
  }
  const scan = scanArchiveEntries(configDir);
  if (!scan.size) return;
  const ids = [...scan.keys()].filter((id) => !liveIds.has(id));
  if (!ids.length) return;
  const rows = getSessionRowsChunked(index, ids);
  const byPkg = new Map<string, string[]>();
  for (const id of ids) {
    const row = rows.get(id);
    if (!row) continue; // never indexed here -> backfill imports it
    if (row.archiveRef === EXT_ARCHIVE_REF) continue; // external view-layer hide, not a real archive
    const ref = scan.get(id)!;
    if (row.archived && row.archiveRef === ref.packageRef) continue;
    const list = byPkg.get(ref.packageRef) ?? [];
    list.push(id);
    byPkg.set(ref.packageRef, list);
  }
  for (const [packageRef, list] of byPkg) index.markArchived(packageRef, list);
}

/** Import archived sessions this index has no row for. The heavy part (extract + parse +
 *  messages/FTS writes) runs in the index worker when the bundle is present; inline only
 *  in the degraded no-bundle test/install mode. */
export async function backfillArchiveIndex(
  configDir: string,
  opts?: { liveIds?: Set<string> },
): Promise<ArchiveBackfillResult> {
  const index = runtime(configDir).index;
  const liveIds = opts?.liveIds ? [...opts.liveIds] : undefined;
  if (bundleBackfillSupported(index)) {
    return (await index.backfillArchived(configDir, { liveIds })) ?? { scanned: 0, imported: 0, skipped: 0 };
  }
  return backfillArchiveIndexIntoIndex(index, configDir, { liveIds });
}

function bundleBackfillSupported(index: IndexFacade): boolean {
  return typeof index.backfillArchived === "function";
}

function scheduleArchiveBackfill(configDir: string, liveIds: Set<string>): void {
  const key = archiveDirKey(configDir);
  if (archiveBackfillState?.running) return;
  if (archiveBackfillState && archiveBackfillState.key === key && archiveBackfillState.key !== "") return;
  archiveBackfillState = { key, running: true };
  void backfillArchiveIndex(configDir, { liveIds })
    .catch((e) => { console.error("[session-manager] archive index backfill failed:", e instanceof Error ? e.message : e); })
    .finally(() => {
      archiveBackfillState = { key: archiveDirKey(configDir) === key ? key : "", running: false };
    });
}

/** Incremental index sync against core's live session list.
 *  opts.refresh = 强制重扫磁盘（绕过 core 的 5s 缓存）——归档前调用，确保刚落盘/
 *  新出现的会话一定入索引（否则 markArchived 0 行 → 归档后无记录不可恢复）。 */
export async function syncIndex(configDir: string, core: ExtCoreLike, opts: { refresh?: boolean } = {}): Promise<{ indexed: number }> {
  const sessions = await core.listSessions(opts.refresh ? { refresh: true } : {});
  const r = runtime(configDir);
  // Peer instances share sessions + archive packages but not their index DBs; flip
  // vanished-file rows to archived before index.sync's GC can delete them.
  reconcileArchiveMarks(configDir, r.index, sessions);
  const result = await r.index.sync(sessions.map((s) => ({ path: s.path, id: s.id, cwd: s.cwd })));
  const liveIds = new Set(sessions.filter((s) => s.path && existsSync(s.path)).map((s) => s.id));
  scheduleArchiveBackfill(configDir, liveIds);
  return { indexed: result.indexed };
}

/** Run one archive pass; returns what happened. skippedIds = requested ids held back by the open-session guard
 *  (running ∪ still-alive ∪ unindexed). alreadyArchived = requested ids digested idempotently: they already live
 *  in an archive package and their (idle ghost) handles were released — reported as success, not a skip. */
export async function runArchive(
  configDir: string,
  core: ExtCoreLike,
  overrides?: Partial<Pick<Settings, "archiveAgeDays" | "maxLiveSizeMb">>,
  ids?: string[],
): Promise<{ archived: number; deleted: number; packageName: string | null; sizeBytes: number; candidates: number; skippedIds?: string[]; archivedIds?: string[]; alreadyArchived?: string[] }> {
  // Sync the index first: sessions created since the last sync must be indexed
  // before archiving, or they'd vanish from the merged list (not live, not archived).
  // refresh = 强制重扫磁盘（绕过 5s 缓存）：落盘但未被缓存的会话必须入索引，
  // 否则 markArchived 0 行 → 文件进包但无记录、restore 无门。
  await syncIndex(configDir, core, { refresh: true });
  const r = runtime(configDir);
  const settings = overrides ? { ...r.settings, ...overrides } : r.settings;
  const sessions = await core.listSessions();
  // The UI addresses sessions by composite id ("pi:<uuid>"); the disk scan, the index and
  // the rpc registry all key bare uuids. Normalize up front so the handle-release pass and
  // every guard below match; replies keep the caller's spelling (skippedIds/alreadyArchived
  // drive optimistic rollback on the client and must equal row ids as asked).
  const asked = ids;
  const toAsked = new Map<string, string>();
  if (ids && ids.length) {
    for (let i = 0; i < asked!.length; i++) {
      const bare = asked![i].startsWith("pi:") ? asked![i].slice(3) : asked![i];
      toAsked.set(bare, asked![i]);
      ids![i] = bare;
    }
  }
  const asAsked = (bare: string): string => toAsked.get(bare) ?? bare;
  const running = new Set(await core.getRunningSessionIds());
  let alive = await guardedSessionIds(core);
  // 用户显式归档（ids 分支）：对话已结束、仅 handle 挂载（alive 且非 running）的会话
  // 先释放 handle 再归档——不让用户先手动关页面。真运行中的不碰（留在守卫 → skipped）；
  // 自动归档（无 ids）保持原守卫不动。
  if (ids && ids.length && core.stopAliveSession) {
    for (const id of ids) {
      if (!running.has(id) && alive.has(id)) {
        // Idle handle: bound the graceful close and force-destroy it if it wedges — an explicit
        // archive must not be refused because a hung idle handle never finishes closing.
        try { await core.stopAliveSession(id, { force: true }); } catch { /* release failed: keep the guard */ }
      }
    }
    // shutdown 异步完成后 wrapper 已退出 registry → 重取守卫集（释放成功的自然消失）
    alive = await guardedSessionIds(core);
  }
  let candidates: ArchiveCandidate[] = collectCandidates(
    sessions.map((s) => ({ id: s.id, cwd: s.cwd, modified: s.modified, path: s.path })),
    alive,
    { ageDays: settings.archiveAgeDays, maxLiveSizeMb: settings.maxLiveSizeMb },
  );
  // §14.4 batch archive: explicit session ids win over age/size heuristics.
  // Running sessions are NEVER archived (they'd be deleted mid-run) — filtered both here and client-side.
  let skippedIds: string[] | undefined;
  const alreadyArchived: string[] = [];
  if (ids && ids.length) {
    const byId = new Map(sessions.map((s) => [s.id, s]));
    skippedIds = ids.filter((id) => {
      const s = byId.get(id);
      return !s || alive.has(id);
    });
    // Idempotent digest: ids already living in an archive package (index archived=1, no live file
    // on disk). Typical loop: an archived session is reopened via its old URL — the wrapper cannot
    // find the file and spins up a same-id empty in-memory session (ghost row in the host's active
    // list); archiving it again used to trip the "not indexed" guard and report a misleading
    // "open/running" error. The idle ghost handle was already released by the stopAliveSession pass
    // above; here we downgrade the residual skip into a success. A live file under the same id
    // (restored/recreated session) still takes the normal archive path; a still-alive or running
    // ghost stays skipped (conservative — its in-memory content is not consumable as an archive).
    const digest = skippedIds.filter((id) => !byId.has(id) && !!r.index.getSession(id)?.archived && !alive.has(id));
    if (digest.length) {
      skippedIds = skippedIds.filter((id) => !digest.includes(id));
      alreadyArchived.push(...digest.map(asAsked));
      ids = ids.filter((id) => !digest.includes(id));
    }
    // Diagnose a skip at the point it happens: silent skips are indistinguishable from "the
    // archive worked and the list is stale" on the client (the row simply returns after a
    // refresh). `!s` = the host list no longer knows the file; alive = a handle outlived the
    // force-release pass above.
    for (const id of skippedIds) {
      console.warn(`[session-manager] archive skipped ${id}: ${!byId.has(id) ? "not in listSessions (unindexed / no live file)" : alive.has(id) ? "alive handle survived force release" : "unknown"}`);
    }
    skippedIds = skippedIds.map(asAsked);
    candidates = ids.map((id) => byId.get(id)).filter((x): x is NonNullable<typeof x> => !!x)
      .filter((s) => !alive.has(s.id))
      .map((s) => ({ sessionId: s.id, cwd: s.cwd, modified: s.modified, path: s.path, sizeBytes: 0, ageDays: 0 }));
    // 归档完整性：index 无行（未索引/解析失败的会话）无法安全归档——markArchived 0 行会
    // 静默留下「文件入 .pwarc 但无记录、restore 无门」的孤儿。显式剔除并计入 skippedIds。
    const unindexed = candidates.filter((c) => !r.index.getSession(c.sessionId));
    if (unindexed.length) {
      skippedIds = [...skippedIds, ...unindexed.map((c) => asAsked(c.sessionId))];
      candidates = candidates.filter((c) => !unindexed.includes(c));
    }
    if (candidates.length === 0) return { archived: 0, deleted: 0, packageName: null, sizeBytes: 0, candidates: 0, skippedIds, ...(alreadyArchived.length ? { alreadyArchived } : {}) };
  }
  if (candidates.length === 0) return { archived: 0, deleted: 0, packageName: null, sizeBytes: 0, candidates: 0 };

  // §5.5.2 rolling buckets: ≤ MAX_PKG_SESSIONS sessions or ≤ MAX_PKG_BYTES (uncompressed) per package.
  const MAX_PKG_SESSIONS = 200;
  const MAX_PKG_BYTES = 50 * 1024 * 1024;
  const batches: ArchiveCandidate[][] = [];
  let cur: ArchiveCandidate[] = [];
  let curBytes = 0;
  for (const c of candidates) {
    if (cur.length >= MAX_PKG_SESSIONS || (curBytes + c.sizeBytes) > MAX_PKG_BYTES) {
      if (cur.length) batches.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(c);
    curBytes += c.sizeBytes;
  }
  if (cur.length) batches.push(cur);

  let archived = 0;
  let deleted = 0;
  const archivedIds: string[] = [];
  let lastPkg: string | null = null;
  let lastPkgBytes = 0;
  for (const batch of batches) {
    const pkg = packageNameFor(batch);
    // 包必须落在 archivePackagesDir（= state/archive；读取侧 findEntry/extractToCache/removeFromArchive
    // 的同一来源函数——「写 == 读同源」）。曾漏迁为根级 archive/：写入侧自建目录照常成功，读取侧
    // 永远 MISS → 恢复/查看/删除全部静默失败（客户端 res.ok=false 无提示）。writeArchive 内的
    // mkdirSync 会掩盖目录不存在，任何改路径的验证都必须以「写入位置 == 读取位置」为准
    // （api.test.mjs 已钉住）。归档不可再生 → 落 state 层（不可整体删除），与 cache/ 的可再生数据物理分离。
    const pkgPath = join(archivePackagesDir(configDir), pkg);
    const { entries } = writeArchive(pkgPath, batch);
    invalidateArchiveScanCache();
    // §10 guarantee: never delete originals unless the package is verifiably readable.
    if (!readArchiveManifest(pkgPath)) {
      try { unlinkSync(pkgPath); } catch { /* best-effort */ }
      throw new Error(`archive package unreadable: ${pkg}`);
    }
    const { changed } = r.index.markArchived(pkg, entries.map((e) => e.sessionId));
    if (changed !== entries.length) {
      // 防御：正常路径已剔除未索引会话；若仍有 0 行（竞态/索引被清），包已写但原文件未删——
      // 删除包（无记录不可恢复，宁可不归档），抛错中断本轮，原文件保留。
      try { unlinkSync(pkgPath); } catch { /* best-effort */ }
      throw new Error(`archive integrity: ${entries.length - changed} session(s) not tracked in index`);
    }
    deleted += deleteOriginals(batch.map((c) => c.path));
    archived += entries.length;
    archivedIds.push(...entries.map((e) => e.sessionId));
    // Tombstone the batch: the host scan cache may still report the deleted files
    // for up to its TTL — suppress them from the live bucket for the window.
    markRecentlyRemoved(configDir, entries.map((e) => e.sessionId));
    lastPkg = pkg;
    lastPkgBytes = existsSync(pkgPath) ? statSync(pkgPath).size : 0;
  }
  return { archived, deleted, packageName: lastPkg, sizeBytes: lastPkgBytes, candidates: candidates.length, ...(skippedIds ? { skippedIds } : {}), archivedIds, ...(alreadyArchived.length ? { alreadyArchived } : {}) };
}

export async function archiveStatus(
  configDir: string,
  core: ExtCoreLike,
): Promise<{
  candidates: ArchiveCandidate[];
  cacheBytes: number;
  settings: Settings;
}> {
  const r = runtime(configDir);
  const sessions = await core.listSessions();
  const running = new Set(await core.getRunningSessionIds());
  const candidates = collectCandidates(
    sessions.map((s) => ({ id: s.id, cwd: s.cwd, modified: s.modified, path: s.path })),
    running,
    { ageDays: r.settings.archiveAgeDays, maxLiveSizeMb: r.settings.maxLiveSizeMb },
  );
  return { candidates, cacheBytes: cacheBytes(configDir), settings: r.settings };
}

/** Extract an archived session to the on-demand cache; returns cache path. */
export function extractArchived(configDir: string, sessionId: string): string | null {
  return extractToCache(configDir, sessionId);
}

/**
 * Async extraction for HTTP request paths (block read + brotli decode + write off the event loop).
 * Cache hits cost one stat.
 */
export async function extractArchivedAsync(configDir: string, sessionId: string): Promise<string | null> {
  return extractToCacheAsync(configDir, sessionId);
}

/** Cache-only lookup: the extracted copy already exists (no decode, no write). */
export function cachedArchivedPath(configDir: string, sessionId: string): string | null {
  return cachedExtractPath(configDir, sessionId);
}

/**
 * Restore an archived session to its original live path.
 * The restored file is byte-identical to the archived one (sha256-verified),
 * so the index row is flipped back to live WITHOUT dropping messages/FTS —
 * search / lastMeta / stats stay correct immediately (no waiting for a sync).
 */
export function restoreArchived(configDir: string, sessionId: string): boolean {
  const r = runtime(configDir);
  const row = r.index.getSession(sessionId);
  if (!row?.archived) return false;
  // ext 视图层归档行（无 .pwarc 包）：直接翻回 live
  if (row.archiveRef === EXT_ARCHIVE_REF) {
    const ok = unhideExtSession(configDir, sessionId);
    if (ok) clearRecentlyRemoved(configDir, [sessionId]); // restored rows must reappear immediately
    return ok;
  }
  const restored = restoreFromArchive(configDir, sessionId);
  if (!restored) return false;
  invalidateArchiveScanCache();
  r.index.restoreToLive(sessionId, restored);
  // Clear both spellings: wrapper-bound rows are tombstoned under their composite id
  // (hideWrapperExtSession), while this restore is addressed by the wrapper uuid —
  // leaving the composite tombstone would keep the restored row hidden for the window.
  clearRecentlyRemoved(configDir, row.extId ? [sessionId, row.extId] : [sessionId]);
  return true;
}

/**
 * Permanently delete an archived session (archive records only — live files
 * must be archived first). Removes the entry from its .pwarc package and all
 * index rows (sessions/messages/fts). Returns false if the id is not archived.
 * ext 视图层归档行（archiveRef=__ext__，无 .pwarc 包）不可删：返回 false（404）
 * —— 移除是纯视图层操作，行永远可恢复接管。
 */
export function deleteArchived(configDir: string, sessionId: string): boolean {
  const r = runtime(configDir);
  const row = r.index.getSession(sessionId);
  if (!row?.archived) return false;
  if (row.archiveRef === EXT_ARCHIVE_REF) return false;
  if (!removeFromArchive(configDir, sessionId)) return false;
  invalidateArchiveScanCache();
  r.index.removeSession(sessionId);
  markRecentlyRemoved(configDir, [sessionId]);
  return true;
}

/** ext 源行「从列表移除」：视图层收进归档分组（archived=1，archiveRef=__ext__）。
 *  只接受外部源行（agent 非 pi）；path 保留（同步 GC 判活靠它）。 */
export function hideExtSession(configDir: string, sessionId: string): boolean {
  const r = runtime(configDir);
  const row = r.index.getSession(sessionId);
  if (!row || !row.agent || row.agent === "pi") return false;
  if (row.archived) return true; // 已在归档分组 → 幂等成功
  const ok = r.index.setExtArchived(sessionId, true) > 0;
  if (ok) markRecentlyRemoved(configDir, [sessionId]);
  return ok;
}

/** 移除过的 ext 行放回列表（archived=0）。 */
export function unhideExtSession(configDir: string, sessionId: string): boolean {
  const r = runtime(configDir);
  const row = r.index.getSession(sessionId);
  if (!row || row.archiveRef !== EXT_ARCHIVE_REF) return false;
  r.index.setExtArchived(sessionId, false);
  return true;
}

/** "Remove from list" fallback via the wrapper binding (ACP-hosted rows, 2026-11-30).
 *
 * ACP-hosted sessions (iflow/claude/gemini… driven through the aiti-acp-agent backends)
 * display under their composite id ("iflow:<sid>"), but the index row keys the pi wrapper
 * session uuid and only carries the composite id in the ext_id binding column — no ext
 * row exists under the composite key, so hideExtSession() always 404s (observed report:
 * row iflow:27 failed to remove; 81 same-shaped orphan wrapper rows across 15 agents — both
 * menu actions were broken). Fallback: resolve every bound wrapper row via ext_id, then
 * hide by archiving their session files through the regular pi archive pipeline. Semantics
 * match the view-layer removal of true ext rows: external source data untouched (the ACP
 * store keeps its own copy), the row lands in the archive group and is restorable via
 * the standard restore path (/archive/restore, row id = uuid). A running/open wrapper is
 * refused by the guard (same rule as pi-row archiving) with a readable error.
 * Plural bindings matter: a rebind/handoff can leave two live wrappers under one composite
 * id (observed: two list rows with the same id); hiding only one would leave the row on
 * screen after a "successful" removal. */
export async function hideWrapperExtSession(
  configDir: string,
  core: ExtCoreLike,
  extCompositeId: string,
): Promise<{ ok: boolean; error?: string }> {
  const r = runtime(configDir);
  const bound = r.index.getSessionsByExtId(extCompositeId).filter((x) => x.agent && x.agent !== "pi");
  if (!bound.length) return { ok: false };
  const live = bound.filter((x) => !x.archived);
  if (!live.length) return { ok: true }; // already hidden → idempotent
  // Wrapper files already gone (stale host scan cache / earlier manual delete): the archive
  // pipeline would throw ENOENT inside writeArchive. Flip the view-layer bit instead —
  // removal still succeeds and the row stays restorable (unhide via the EXT_ARCHIVE_REF path).
  const archivable: string[] = [];
  for (const row of live) {
    if (!row.path || !existsSync(row.path)) r.index.setExtArchived(row.id, true);
    else archivable.push(row.id);
  }
  if (archivable.length) {
    let result: Awaited<ReturnType<typeof runArchive>>;
    try {
      result = await runArchive(configDir, core, undefined, archivable);
    } catch (e: any) {
      // Never let an archive-internal failure surface as a 500 — the rows must stay put and
      // the user gets an actionable reason.
      console.error(`[session-manager] wrapper remove failed for ${extCompositeId}: ${String(e?.message ?? e)}`);
      return { ok: false, error: "wrapper 会话归档失败（详情见服务端日志）" };
    }
    const done = new Set([...(result.archivedIds ?? []), ...(result.alreadyArchived ?? [])]);
    const missing = archivable.filter((id) => !done.has(id));
    if (missing.length) {
      return result.skippedIds?.length
        ? { ok: false, error: "会话正在打开/运行中——先关闭再移除" }
        : { ok: false, error: "wrapper 会话未能归档" };
    }
  }
  // Tombstone both spellings: runArchive marks the bare uuids, but the live view displays
  // the composite id (assembly rewrites the row identity via ext_id).
  markRecentlyRemoved(configDir, [extCompositeId, ...live.map((x) => x.id)]);
  return { ok: true };
}

// ───────────────────────── A03 真归档管线（ext-archive / ext-restore） ─────────────────────────
// docs/todo-session-manager-ext-archive-delete.md §3：快照入 .pwarc → 删源 → 按需原样放回。
// §10 完整性纪律的 ext 版：包可读 + 逐条 sha256 回读验证通过，才允许 removeSession；
// removeSession 抛错 → 撤包、源数据保留（不漏记红线）。行状态复用视图层 archiveRef=__ext__，
// 消息/FTS 副本保留——归档行可看可搜。

export interface ExtArchiveOutcome {
  ok: boolean;
  id: string;
  agent: string;
  sid: string;
  packageName?: string;
  error?: string;
}

/** sha256 回读验证（解压后重算比对 manifest）。 */
function verifyArchiveEntry(packagePath: string, entry: { sha256: string; brotliSize: number; offset: number }): boolean {
  try {
    const raw = extractFromArchive(packagePath, entry as Parameters<typeof extractFromArchive>[1]);
    return createHash("sha256").update(raw).digest("hex") === entry.sha256;
  } catch {
    return false;
  }
}

/** 真归档：外部源会话 → .pwarc 快照 → 删源。adapter 需具备 remove 能力。 */
export async function runExtArchive(
  configDir: string,
  core: ExtCoreLike,
  adapter: AgentAdapter,
  sid: string,
): Promise<ExtArchiveOutcome> {
  const id = extId(adapter.id, sid);
  const fail = (error: string): ExtArchiveOutcome => ({ ok: false, id, agent: adapter.id, sid, error });
  if (!adapter.removeSession || !adapter.snapshot || !adapter.capabilities?.remove) {
    return fail("该 agent 不支持真归档（无 remove 能力）");
  }
  // 守卫：接管中/运行中跳过（open-live 接管链复用）
  const guarded = await releaseIdleFor([id], core);
  if (guarded.has(id)) return fail("会话运行中/接管中——先关闭再归档");
  // 源列表必须仍有该会话
  const refs = await adapter.list();
  const ref = refs.find((r) => r.sid === sid);
  if (!ref) {
    // ACP-hosted row (the composite id only has a wrapper binding, no adapter source
    // file): don't misreport it as "already deleted" — point at the view-layer remove.
    const bound = runtime(configDir).index.getSessionsByExtId(id);
    return fail(bound.length
      ? "该会话是 pi-web 托管的外部会话（源应用无独立会话文件）——请用「从列表移除」"
      : "源中未找到该会话（可能已被删除）");
  }
  // 不可解析的不动（解析失败的会话无法安全归档）
  const parsed = await adapter.parse(ref);
  if (!parsed) return fail("源会话不可解析——拒绝归档");
  // 索引行预检（setExtArchived/hideExtSession 需行存在；未索引会话先同步）
  const r = runtime(configDir);
  if (!r.index.getSession(id)) return fail("索引无该会话行——请先同步源");
  if (r.index.getSession(id)?.archived) return fail("该会话已在归档分组");
  // 快照（原始字节）
  const snap = await adapter.snapshot(ref);
  if (!snap || !snap.bytes?.length) return fail("快照失败（源文件不可读）");
  // 写包（写 == 读同源：archivePackagesDir）
  const pkgName = `ext-${adapter.id.replace(/[^a-z0-9_-]/gi, "")}-${sid.slice(0, 8)}-${Date.now().toString(36)}.pwarc`;
  const pkgPath = join(archivePackagesDir(configDir), pkgName);
  try {
    writeArchiveFromBytes(pkgPath, [{ sessionId: id, path: snap.layout, bytes: snap.bytes, mtimeMs: ref.rev }]);
    invalidateArchiveScanCache();
  } catch (e: any) {
    return fail("写归档包失败：" + String(e?.message ?? e));
  }
  // §10 完整性门：manifest 可读 + sha256 回读一致——不过则撤包，源数据未动
  const manifest = readArchiveManifest(pkgPath);
  if (!manifest || manifest.files.length !== 1 || !verifyArchiveEntry(pkgPath, manifest.files[0])) {
    try { unlinkSync(pkgPath); } catch { /* best-effort */ }
    return fail("归档包完整性校验未通过——已撤包，源数据保留");
  }
  // 删源（失败 → 撤包，源数据保留）
  try {
    await adapter.removeSession(ref);
  } catch (e: any) {
    try { unlinkSync(pkgPath); } catch { /* best-effort */ }
    return fail("removeSession 失败（源数据保留）：" + String(e?.message ?? e));
  }
  // 归档位（消息/FTS 副本保留：归档行可看可搜）。预检已保证行存在；0 行属竞态——
  // 数据仍在包内（不丢），行以 live 复现时下次同步会对齐，此处 console.error 留痕。
  if (r.index.setExtArchived(id, true) <= 0) {
    console.error(`[ext-archive] setExtArchived 0 行：${id}（包 ${pkgName} 保留，数据不丢）`);
  }
  markRecentlyRemoved(configDir, [id]);
  console.log(`[ext-archive] ${id} → ${pkgName}（${snap.bytes.length} bytes）`);
  return { ok: true, id, agent: adapter.id, sid, packageName: pkgName };
}

/** 真恢复：.pwarc 解出 → putBack 原样写回 → 源列表确认 → 撤包条目 + 行翻回 live。 */
export async function restoreExtArchive(
  configDir: string,
  core: ExtCoreLike,
  adapter: AgentAdapter,
  sid: string,
): Promise<ExtArchiveOutcome> {
  const id = extId(adapter.id, sid);
  const fail = (error: string): ExtArchiveOutcome => ({ ok: false, id, agent: adapter.id, sid, error });
  if (!adapter.putBack) return fail("该 agent 不支持写回（无 putBack 能力）——快照仍可查看");
  const hit = findEntry(archivePackagesDir(configDir), id);
  if (!hit) return fail("归档包中未找到该会话（纯视图移除的行走「放回列表」）");
  const raw = extractFromArchive(hit.packagePath, hit.entry);
  if (createHash("sha256").update(raw).digest("hex") !== hit.entry.sha256) {
    return fail("归档包 sha256 校验失败（包损坏）——包保留，未写回");
  }
  // putBack 前查重：源里已重建同 id → 中止（防覆盖）
  const refs = await adapter.list();
  if (refs.some((r) => r.sid === sid)) return fail("源已存在同 id 会话——为防覆盖中止恢复");
  try {
    await adapter.putBack(sid, { bytes: raw, layout: hit.entry.path });
  } catch (e: any) {
    return fail("putBack 写回失败（包保留，数据不丢）：" + String(e?.message ?? e));
  }
  // 验收硬条件：写回后 agent 自身重新列出该会话
  const refs2 = await adapter.list();
  if (!refs2.some((r) => r.sid === sid)) {
    return fail("写回后源未列出该会话（agent 自身索引未同步？）——包保留");
  }
  // 撤包条目（数据已活）+ 行翻回 live（sync 重摄新数据）
  removeFromArchive(configDir, id);
  invalidateArchiveScanCache();
  const r = runtime(configDir);
  r.index.setExtArchived(id, false);
  clearRecentlyRemoved(configDir, [id]); // restored rows must reappear immediately
  console.log(`[ext-restore] ${id} ← ${hit.packagePath}`);
  return { ok: true, id, agent: adapter.id, sid };
}

export function clearArchiveCache(configDir: string): number {
  return clearCache(configDir);
}

export function cacheUsage(configDir: string): number {
  return cacheBytes(configDir);
}
