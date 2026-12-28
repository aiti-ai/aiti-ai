/**
 * session-index-async — async facade over the session index.
 *
 * Heavy work (sync / syncExt) is dispatched to `dist/index-worker.mjs`; reads and small
 * writes stay on the main-thread connection (same split as aiti-doc-center: main reads,
 * worker writes). Only those two async methods are routed here — the other synchronous
 * read methods keep calling the local implementation unchanged.
 *
 * Degrade policy (2026-11-29), two clearly separated cases:
 *   - No worker bundle at all (host gave no extDir, or dist/index-worker.mjs missing):
 *     there is no worker to talk to, so the facade runs inline. Documented degraded mode
 *     for hosts/tests that cannot provide the bundle (warning logged once).
 *   - Bundle present but the roundtrip fails (lock conflict, worker crash): retried with
 *     backoff, then the round is DEFERRED — never replayed on this thread. Session files
 *     are unchanged on disk, so the next sync pass picks them up. The old "fall back to
 *     local on error" path masked a `database is locked` conflict (dev+prod sharing one
 *     index DB), ran a full-scan FTS delete per session on the host event loop and froze
 *     the whole web UI for minutes.
 * Non-builtin adapters are the one inline write path left: their parse closure cannot
 * cross the thread boundary (per-row rowid deletes keep that cost bounded).
 */
import { Worker } from "node:worker_threads";
import { existsSync } from "node:fs";
import { openSessionIndex, type SessionIndex } from "./session-index.ts";
import { builtinAdapters } from "./agents/registry.ts";
import { backfillArchiveIndexIntoIndex } from "./archive-backfill.ts";
import type { ExtSessionRef } from "./agents/types.ts";
import type { ParsedSessionFile } from "./session-file.ts";
import type { IndexedSessionRow } from "./session-index.ts";
import type { SearchFilters, SearchHit } from "./session-index.ts";
import type { SessionStats } from "./session-stats.ts";

const BUILTIN_IDS = new Set(builtinAdapters().map((a) => a.id));

/** dbPath → facade 登记（requestIndexVacuum 查找；schedule hook 用）。 */
const facades = new Map<string, { requestVacuum(): boolean }>();

export interface IndexFacade extends SessionIndex {
  /** 索引库瘦身触发（worker 不在场返回 false，绝不本地跑 VACUUM）。 */
  requestVacuum(): boolean;
  /** Import archived sessions missing from the index (worker-side; inline when no bundle). */
  backfillArchived(configDir: string, opts?: { liveIds?: string[] }): Promise<{ scanned: number; imported: number; skipped: number } | null>;
}

export function createIndexFacade(dbPath: string, opts: { workerPath?: string; retryDelaysMs?: number[] } = {}): IndexFacade {
  // Lazy main-thread connection (2026-11-15 "startup: database is locked" incident):
  // when dev/prod share one dataDir (PI_WEB_DATA_DIR), the peer instance's full sync
  // write storm can hold the writer lock past busy_timeout (5s) — a synchronous
  // open+ensure (CREATE TABLE write txn) at facade-construction time then fails the
  // whole startup hook (services exports / auto-archive timer / first sync never
  // attach; panel shows "load failed"). First-use open instead: API paths re-invoke
  // runtime() per request (natural retry), background sync failures stay log-only.
  let localHandle: SessionIndex | null = null;
  const local = (): SessionIndex => {
    if (!localHandle) localHandle = openSessionIndex(dbPath);
    return localHandle;
  };
  let worker: Worker | null = null;
  let workerDisabled = false;
  /** No bundle configured at all → inline mode (degraded, warning once). */
  const bundlePresent = !!opts.workerPath && existsSync(opts.workerPath);
  if (!bundlePresent) {
    console.warn("[session-manager:index-worker] no index worker bundle (dist/index-worker.mjs) — indexing runs inline on the main thread (degraded)");
  }
  let spawnFails = 0;
  let seq = 0;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  const log = (...a: unknown[]) => console.warn("[session-manager:index-worker]", ...a);

  function failAllPending(err: Error): void {
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  }
  function noteFailure(): void {
    if (++spawnFails >= 3) {
      workerDisabled = true;
      log("3 consecutive failures — index worker disabled; heavy sync deferred, reads unaffected (restart to re-enable)");
    }
  }

  function ensureWorker(): Worker | null {
    if (workerDisabled || !opts.workerPath || !existsSync(opts.workerPath)) return null;
    if (worker) return worker;
    try {
      const w = new Worker(opts.workerPath, { workerData: { dbPath } });
      w.unref(); // 不阻进程退出；shutdown 经 close() 显式 terminate
      w.on("message", (m: { type: string; id?: number; result?: unknown; message?: string; msg?: string }) => {
        if (m.type === "ready") { log("worker ready（索引真后台）"); return; }
        if (m.type === "log") { log(String(m.msg)); return; }
        if (m.type === "vacuum-done") { log("vacuum 完成：", JSON.stringify(m.result)); return; }
        const p = m.id !== undefined ? pending.get(m.id) : undefined;
        if (!p) {
          if (m.type === "error") log("worker 后台任务失败（无请求 id）：", String(m.message));
          return;
        }
        pending.delete(m.id);
        if (m.type === "done") { spawnFails = 0; p.resolve(m.result); }
        else p.reject(new Error(String(m.message)));
      });
      w.on("error", (e) => {
        log("worker error:", e instanceof Error ? e.message : e);
        failAllPending(e instanceof Error ? e : new Error(String(e)));
        if (worker === w) worker = null;
        noteFailure();
      });
      w.on("exit", (code) => {
        if (worker === w) {
          worker = null;
          failAllPending(new Error(`index worker exited (${code})`));
        }
      });
      worker = w;
      return w;
    } catch (e) {
      log("worker spawn failed:", e instanceof Error ? e.message : e);
      noteFailure();
      return null;
    }
  }

  /** worker 往返；不可用返回 null（调用方回落本地）。 */
  function roundtrip<T>(payload: Record<string, unknown>): Promise<T> | null {
    const w = ensureWorker();
    if (!w) return null;
    const id = ++seq;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      try { w.postMessage({ ...payload, id }); } catch (e) {
        pending.delete(id);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  const retryDelays = opts.retryDelaysMs ?? [1000, 4000, 10_000];

  /**
   * Roundtrip with bounded retry. Returns null when the round is deferred (no worker,
   * or it kept failing) — the caller must NOT replay the work on this thread.
   */
  async function retryRoundtrip<T>(send: () => Promise<T> | null, label: string): Promise<T | null> {
    for (let attempt = 0; ; attempt++) {
      let p: Promise<T> | null;
      try { p = send(); } catch (e) { p = Promise.reject(e as Error); }
      if (!p) { log(`${label} deferred: index worker unavailable`); return null; }
      try {
        return await p;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (attempt >= retryDelays.length) {
          log(`${label} deferred after ${attempt + 1} attempts:`, msg, "(next sync pass retries; main thread stays free)");
          return null;
        }
        log(`${label} retry ${attempt + 1}/${retryDelays.length}:`, msg);
        await new Promise<void>((r) => setTimeout(r, retryDelays[attempt]));
      }
    }
  }

  const facade: IndexFacade = {
    ensure: () => local().ensure(),

    async sync(sessions) {
      // Degraded mode: no worker bundle in this install — inline is the only option.
      if (!bundlePresent) return local().sync(sessions);
      const r = await retryRoundtrip<{ indexed: number; removed: number }>(
        () => roundtrip({ cmd: "sync", sessions }),
        "sync",
      );
      // Deferred round: nothing was written, the files are still on disk, the next pass
      // re-runs the stat compare. Never replay it here (that is the outage vector).
      return r ?? { indexed: 0, removed: 0 };
    },

    async syncExt(agent: string, refs: ExtSessionRef[], parse: (ref: ExtSessionRef) => ParsedSessionFile | null, opts?: { reparseAll?: boolean }) {
      if (BUILTIN_IDS.has(agent) && bundlePresent) {
        const r = await retryRoundtrip<{ indexed: number; removed: number }>(
          () => roundtrip({ cmd: "syncExt", agent, refs, reparseAll: opts?.reparseAll === true }),
          `syncExt(${agent})`,
        );
        return r ?? { indexed: 0, removed: 0 };
      }
      // No bundle, or a third-party adapter whose parse closure the worker cannot resolve
      // (its deletes are per-row rowid seeks, not index scans).
      return local().syncExt(agent, refs, parse, opts);
    },

    async backfillArchived(configDir, opts) {
      if (!bundlePresent) return backfillArchiveIndexIntoIndex(local(), configDir, { liveIds: opts?.liveIds });
      return retryRoundtrip<{ scanned: number; imported: number; skipped: number }>(
        () => roundtrip({ cmd: "archiveBackfill", configDir, liveIds: opts?.liveIds ?? [] }),
        "archiveBackfill",
      );
    },

    requestVacuum(): boolean {
      if (!bundlePresent) return false;
      const w = ensureWorker();
      if (!w) return false;
      try { w.postMessage({ cmd: "vacuum" }); } catch { return false; }
      return true;
    },

    upsertExtParsed: (agent, sid, refPath, parsed) => local().upsertExtParsed(agent, sid, refPath, parsed),
    refreshExtTimestamps: (agent, fresh) => local().refreshExtTimestamps(agent, fresh),
    extRows: (agents) => local().extRows(agents),
    extRowsLite: (agents) => local().extRowsLite(agents),
    markArchived: (packageRef, sessionIds) => local().markArchived(packageRef, sessionIds),
    upsertArchivedParsed: (parsed, packageRef) => local().upsertArchivedParsed(parsed, packageRef),
    setExtArchived: (id, archived) => local().setExtArchived(id, archived),
    setExtName: (agent, sid, name) => local().setExtName(agent, sid, name),
    search: (q, limit, filters?: SearchFilters) => local().search(q, limit, filters),
    // session-search tools (docs/pi-session-search-tools-plan.md): read-only, main thread is fine (fts queries are ms-level)
    searchSessions: (q, opts) => local().searchSessions(q, opts),
    resolveSessionRefs: (refs) => local().resolveSessionRefs(refs),
    sessionMessages: (ref, opts) => local().sessionMessages(ref, opts),
    sessionPage: (id, opts) => local().sessionPage(id, opts),
    stats: (runningSessionIds, days?) => local().stats(runningSessionIds, days) as SessionStats,
    lastMeta: (sessionId) => local().lastMeta(sessionId),
    lastMetaBatch: (sessionIds) => local().lastMetaBatch(sessionIds),
    lastMessageText: (sessionId) => local().lastMessageText(sessionId),
    lastMessageTextBatch: (sessionIds) => local().lastMessageTextBatch(sessionIds),
    lastUserMessageText: (sessionId) => local().lastUserMessageText(sessionId),
    getSession: (id) => local().getSession(id) as IndexedSessionRow | undefined,
    getSessionsByExtId: (extId) => local().getSessionsByExtId(extId),
    getSessionBatch: (sessionIds) => local().getSessionBatch(sessionIds),
    archivedRows: () => local().archivedRows(),
    archivedIds: () => local().archivedIds(),
    archivedVersion: () => local().archivedVersion(),
    restoreToLive: (id, path) => local().restoreToLive(id, path),
    removeSession: (id) => local().removeSession(id),
    removeAgentRows: (agent) => local().removeAgentRows(agent),

    // One-time FTS migrations belong to the worker's startup chain (minutes of FTS5
    // writes; the host event loop must never run them). The facade is not the place.
    async migrateFtsRowids() { return { done: false, moved: 0 }; },
    async backfillFtsThinking() { return { done: false, moved: 0 }; },

    close() {
      try { void worker?.terminate(); } catch { /* already gone */ }
      worker = null;
      try { localHandle?.close(); } catch { /* already closed */ }
      localHandle = null; // reopen on next use (self-heal; normal flow evicts the runtime first)
    },
  };

  facades.set(dbPath, facade);
  return facade;
}

/** schedule hook 入口：向指定索引库的 worker 投递 vacuum（fire-and-forget）。 */
export function requestIndexVacuum(dbPath: string): boolean {
  const f = facades.get(dbPath);
  return f ? f.requestVacuum() : false;
}
