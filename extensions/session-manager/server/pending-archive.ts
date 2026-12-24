/**
 * Pending archive — "archive this session once it finishes normally".
 *
 * Trigger: the composer toolbar button (session-manager client) arms a pending entry while a
 * pi session is running. The server then watches the run terminal event and, when the run
 * finished normally, archives the session after a grace period (default 3 minutes). Any
 * non-normal terminal state (error / aborted / interrupted) cancels the pending entry instead —
 * a failed run is exactly the case the user must look at again, so it is never auto-archived.
 *
 * Signals (event driven, zero polling):
 *   - `agent_settled { aborted }` is the run's definitive terminal event (pi fires it after
 *     retries/compaction/queue continuation; `agent_end` may fire several times per run);
 *   - the last assistant `message_end.stopReason` supplies the outcome. The decision table is a
 *     mirror of the host's `lib/run-outcome.ts` (single source there; extensions cannot import
 *     host source) — keep both in sync:
 *       error -> failed, aborted -> aborted, stop/length -> completed, everything else -> interrupted.
 *   - one single-shot timer per countdown entry (unref'ed); no intervals anywhere.
 *
 * Safety before archiving (three gates):
 *   1. the session row still exists (not unindexed / deleted);
 *   2. its file-derived `lastRun.status === "completed"` and the terminal time is not older than
 *      the arming moment (a file that did not catch up means the run did not end cleanly);
 *   3. `runArchive`'s own guard refuses running sessions — a skipped id returns the entry to
 *      `waiting` and the next `agent_settled` starts a new countdown.
 *
 * Multi-process note: the pi-web dev and prod instances share the data dir, so the state file is
 * shared. Deadline actions take an atomic `mkdir` lock; the file is re-read when its mtime moved
 * (another instance armed/cancelled) and timers are reconciled against it.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Terminal verdict of one run (mirror of the host's SessionRunStatus, see the header). */
export type RunVerdict = "completed" | "failed" | "aborted" | "interrupted";

/** Cancellation reasons surfaced to the UI (i18n keys on the client). */
export type CancelReason = "user" | "failed" | "aborted" | "interrupted" | "unindexed" | "expired" | "archive-failed";

export interface PendingItem {
  /** Canonical bare session id (uuid). */
  sessionId: string;
  /** Caller spelling of the id (keeps a legacy "pi:" prefix stable for API replies). */
  rowId: string;
  cwd?: string;
  title?: string;
  /** Descendant row ids archived together with the main session when this entry fires
   *  (caller spelling, deduped, main session excluded). */
  childIds?: string[];
  armedAt: number;
  /** Terminal time of the run whose settlement started this countdown (absent when the
   *  countdown came from the idle evaluation at arming time). */
  settledAt?: number;
  state: "waiting" | "countdown";
  /** Countdown end (epoch ms); only for state === "countdown". */
  deadline?: number;
  /** Consecutive archive attempts that failed (bounded retry; reset on the next run end). */
  attempts?: number;
}

export interface PendingEvent {
  seq: number;
  kind: "archived" | "cancelled";
  sessionId: string;
  title?: string;
  cwd?: string;
  reason?: CancelReason;
  /** Archived event: child sessions skipped at the deadline (still running / unindexed). */
  skipped?: number;
  at: number;
}

export interface PendingSnapshot {
  items: PendingItem[];
  events: PendingEvent[];
  seq: number;
}

/** Subset of the runArchive result the scheduler cares about. */
export interface ArchiveOutcome {
  archivedIds?: string[];
  skippedIds?: string[];
  alreadyArchived?: string[];
}

/** Row projection used for the pre-archive verification and for notification titles. */
export interface SessionLookupRow {
  name?: string;
  cwd?: string;
  /** First user message (notification-title fallback for sessions without a name). */
  firstMessage?: string;
  lastRun?: { status?: string; at?: string };
}

export interface PendingArchiveOptions {
  /** Absolute path of the state file (state tier: <extRoot>/state/pending-archive.json). */
  filePath: string;
  /** Grace window in ms. A getter is re-read for every countdown, so an extman edit applies
   *  to the next countdown without a reload (see `rescheduleCountdowns` for the live one). */
  graceMs?: number | (() => number);
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Archive one session (plus optional descendants) through the regular archive pipeline
   *  (runArchive with explicit ids; the main row is first). */
  archive: (rowId: string, sessionId: string, childIds?: string[]) => Promise<ArchiveOutcome>;
  /** Session row lookup (name/cwd/lastRun); null = gone / not indexed. */
  lookup?: (sessionId: string) => Promise<SessionLookupRow | null>;
  /** Whether the session is running right now (arm decides pending vs immediate archive). */
  isRunning: (sessionId: string) => Promise<boolean>;
  /** Broadcast the new full snapshot plus the event that caused it (null = silent state sync). */
  publish?: (snapshot: PendingSnapshot, event: PendingEvent | null) => void;
  log?: (message: string) => void;
  /** Deadline lock TTL (stale locks are stolen after this). */
  lockTtlMs?: number;
}

export interface PendingArchiveInstance {
  /** Reload the state file, sweep stale entries and re-arm timers (startup / reload). */
  init(): void;
  /** Clear timers; keep the state file (next init resumes). */
  dispose(): void;
  /**
   * Arm a pending archive (the user already confirmed). Never archives nor judges the run from
   * this call: a running session waits for its terminal event, an idle one counts down from now.
   * The normal-finish verdict is applied at the deadline (`fire`), so a run that fails while the
   * user is away is simply never archived.
   */
  arm(input: { sessionId: string; rowId?: string; cwd?: string; title?: string; childIds?: string[] }): Promise<{
    mode: "pending" | "unsupported";
    item?: PendingItem;
  }>;
  cancel(sessionId: string, reason?: CancelReason): { cancelled: boolean };
  /** Run terminal event from the agent event tap. */
  onRunEnd(sessionId: string, verdict: RunVerdict): void;
  /** Silent cleanup after a manual archive / remove-from-list. */
  clearFor(ids: string[]): void;
  /** Grace value changed (extman feature edit): restart the countdowns already running. */
  rescheduleCountdowns(): void;
  snapshot(sinceSeq?: number): PendingSnapshot;
}

interface StateFile {
  version: 1;
  seq: number;
  items: PendingItem[];
  events: PendingEvent[];
}

const EVENT_LIMIT = 20;
const EVENT_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
/** A `waiting` entry older than this can no longer receive a run terminal event (the process
 *  that armed it is gone): cancelled on init instead of lingering forever. */
const WAITING_SWEEP_MS = 6 * 3600 * 1000;
/** Consecutive archive failures before the entry gives up (and tells the user). */
const MAX_ARCHIVE_ATTEMPTS = 3;
/** Retry delay when another instance holds the deadline lock. */
const LOCK_RETRY_MS = 30 * 1000;
/** Safety net for missed terminal events (run ended in another process, extension reload…):
 *  a waiting entry probes the running state once, then with a capped backoff. When the session
 *  is no longer running the countdown starts; the deadline verdict still decides. */
const PROBE_FIRST_MS = 60 * 1000;
const PROBE_MAX_MS = 5 * 60 * 1000;
/** Tolerance for the "terminal time is not older than the arming moment" gate (clock skew). */
const LAST_RUN_SKEW_MS = 60_000;

/** Mirror of the host decision table (lib/run-outcome.ts). `aborted` from `agent_settled`
 *  wins over the recorded stop reason (a stop can arrive with partial text). */
export function verdictForRun(aborted: boolean, stopReason: string | undefined): RunVerdict {
  if (aborted) return "aborted";
  switch (stopReason) {
    case "stop":
    case "length":
      return "completed";
    case "error":
      return "failed";
    case "aborted":
      return "aborted";
    default:
      // toolUse / pending / deferred / missing: the run never reached a terminal state.
      return "interrupted";
  }
}

/** Strip the legacy "pi:" spelling so lookups match bare host ids. */
export function canonicalSessionId(id: string): string {
  const raw = String(id ?? "").trim();
  return raw.startsWith("pi:") ? raw.slice(3) : raw;
}

/** Dedupe descendant ids (caller spelling kept) and drop the main session itself. */
function normalizeChildIds(mainSessionId: string, raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>([canonicalSessionId(mainSessionId)]);
  const out: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string") continue;
    const id = value.trim();
    if (!id) continue;
    const bare = canonicalSessionId(id);
    if (seen.has(bare)) continue;
    seen.add(bare);
    out.push(id);
  }
  return out;
}

function emptyState(): StateFile {
  return { version: 1, seq: 0, items: [], events: [] };
}

function isItem(v: unknown): v is PendingItem {
  const o = v as Partial<PendingItem> | null;
  return !!o && typeof o.sessionId === "string" && o.sessionId.length > 0
    && (o.state === "waiting" || o.state === "countdown");
}

function isEvent(v: unknown): v is PendingEvent {
  const o = v as Partial<PendingEvent> | null;
  return !!o && typeof o.seq === "number" && (o.kind === "archived" || o.kind === "cancelled")
    && typeof o.sessionId === "string";
}

export function createPendingArchive(opts: PendingArchiveOptions): PendingArchiveInstance {
  const now = opts.now ?? (() => Date.now());
  const setTimer = opts.setTimer ?? ((fn, ms) => {
    const h = setTimeout(fn, ms);
    (h as { unref?: () => void }).unref?.();
    return h;
  });
  const clearTimerHandle = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const graceMs = (): number => {
    const raw = typeof opts.graceMs === "function" ? opts.graceMs() : opts.graceMs;
    return Number.isFinite(raw) && (raw as number) >= 0 ? (raw as number) : 180_000;
  };
  const lockTtlMs = opts.lockTtlMs ?? 120_000;
  const lockPath = join(dirname(opts.filePath), "pending-archive.lock");
  const log = opts.log ?? ((m: string) => console.warn(`[session-manager] ${m}`));

  let state: StateFile = emptyState();
  let loadedMtime = 0;
  const timers = new Map<string, { handle: unknown; deadline: number; kind: "fire" | "probe" }>();
  /** Items whose deadline action is in flight (remote reconciliation must not yank them). */
  const firing = new Set<string>();
  let disposed = false;

  const stateOnly = (): PendingSnapshot => ({ items: state.items.map((i) => ({ ...i })), events: [], seq: state.seq });

  function publish(event: PendingEvent | null): void {
    try { opts.publish?.(stateOnly(), event); } catch { /* subscriber errors must not break the flow */ }
  }

  function readFromDisk(): StateFile | null {
    try {
      const parsed = JSON.parse(readFileSync(opts.filePath, "utf8")) as Partial<StateFile>;
      return {
        version: 1,
        seq: Number(parsed.seq) || 0,
        items: Array.isArray(parsed.items) ? parsed.items.filter(isItem).map((i) => {
          const { childIds: rawChildIds, ...rest } = i;
          const childIds = normalizeChildIds(i.sessionId, rawChildIds);
          return { ...rest, ...(childIds.length ? { childIds } : {}) };
        }) : [],
        events: Array.isArray(parsed.events) ? parsed.events.filter(isEvent).slice(-EVENT_LIMIT) : [],
      };
    } catch {
      return null;
    }
  }

  function mtimeMs(): number {
    try { return statSync(opts.filePath).mtimeMs; } catch { return 0; }
  }

  function save(): void {
    try {
      mkdirSync(dirname(opts.filePath), { recursive: true });
      const text = JSON.stringify(state, null, 2);
      const tmp = `${opts.filePath}.tmp`;
      writeFileSync(tmp, text, "utf8");
      try {
        renameSync(tmp, opts.filePath);
      } catch {
        // Windows / cross-device fallback (the tmp file may be locked).
        writeFileSync(opts.filePath, text, "utf8");
        try { unlinkSync(tmp); } catch { /* ignore */ }
      }
      loadedMtime = mtimeMs();
    } catch (e) {
      log(`pending-archive: save failed (${e instanceof Error ? e.message : String(e)})`);
    }
  }

  function pushEvent(event: Omit<PendingEvent, "seq">): PendingEvent {
    state.seq += 1;
    const full: PendingEvent = { ...event, seq: state.seq };
    const cutoff = now() - EVENT_MAX_AGE_MS;
    state.events = [...state.events, full].filter((e) => e.at >= cutoff).slice(-EVENT_LIMIT);
    return full;
  }

  function findIndex(sessionId: string): number {
    const bare = canonicalSessionId(sessionId);
    return state.items.findIndex((i) => i.sessionId === bare);
  }

  function clearItemTimer(sessionId: string): void {
    const entry = timers.get(sessionId);
    if (!entry) return;
    timers.delete(sessionId);
    try { clearTimerHandle(entry.handle); } catch { /* ignore */ }
  }

  function removeItem(sessionId: string): PendingItem | null {
    const idx = findIndex(sessionId);
    if (idx < 0) return null;
    const [item] = state.items.splice(idx, 1);
    clearItemTimer(item.sessionId);
    return item;
  }

  /** Settle ids archived elsewhere (manual archive, a parent entry's deadline): drop their own
   *  pending entries and prune them from surviving child lists. No disk refresh — callers own
   *  the state snapshot they are mutating. */
  function dropForArchived(ids: string[]): boolean {
    const bareIds = new Set(ids.map(canonicalSessionId));
    if (!bareIds.size) return false;
    let changed = false;
    for (const item of state.items) {
      if (!item.childIds?.length) continue;
      const kept = item.childIds.filter((cid) => !bareIds.has(canonicalSessionId(cid)));
      if (kept.length === item.childIds.length) continue;
      if (kept.length) item.childIds = kept;
      else delete item.childIds;
      changed = true;
    }
    for (const id of bareIds) {
      if (removeItem(id)) changed = true;
    }
    return changed;
  }

  function armTimer(sessionId: string, dueMs: number, deadline: number): void {
    const handle = setTimer(() => {
      timers.delete(sessionId);
      void fire(sessionId);
    }, dueMs);
    timers.set(sessionId, { handle, deadline, kind: "fire" });
  }

  function armProbe(sessionId: string, delayMs: number): void {
    const handle = setTimer(() => {
      timers.delete(sessionId);
      void probe(sessionId, delayMs);
    }, delayMs);
    timers.set(sessionId, { handle, deadline: now() + delayMs, kind: "probe" });
  }

  /** A waiting entry has no guaranteed terminal event (another process, reload, missed frame). */
  async function probe(sessionId: string, delayMs: number): Promise<void> {
    if (disposed) return;
    refreshFromDisk();
    const item = state.items.find((i) => i.sessionId === sessionId);
    if (!item || item.state !== "waiting") return;
    let running = false;
    try { running = await opts.isRunning(sessionId); } catch { running = false; }
    if (running) {
      armProbe(sessionId, Math.min(Math.max(PROBE_FIRST_MS, delayMs * 2), PROBE_MAX_MS));
      return;
    }
    // Not running anymore and no terminal event reached us: treat it as ended; the deadline
    // verdict (file outcome) decides whether it is archived.
    startCountdown(item);
  }

  /** Align local timers with the current state (after a reload or a remote file change). */
  function reconcileTimers(): void {
    const countdown = new Map(
      state.items.filter((i) => i.state === "countdown").map((i) => [i.sessionId, i.deadline ?? 0]),
    );
    const waiting = state.items.filter((i) => i.state === "waiting").map((i) => i.sessionId);
    for (const [id, entry] of [...timers]) {
      if (countdown.has(id)) continue;
      if (waiting.includes(id) && entry.kind === "probe") continue;
      clearItemTimer(id);
    }
    for (const id of waiting) {
      if (firing.has(id)) continue;
      const current = timers.get(id);
      if (current && current.kind === "probe") continue;
      clearItemTimer(id);
      armProbe(id, PROBE_FIRST_MS);
    }
    for (const [id, deadline] of countdown) {
      if (firing.has(id)) continue;
      const current = timers.get(id);
      if (current && current.deadline === deadline) continue;
      clearItemTimer(id);
      armTimer(id, Math.max(0, deadline - now()), deadline);
    }
  }

  /** Re-read the shared file when another process/instance modified it, then reconcile timers. */
  function refreshFromDisk(): void {
    const m = mtimeMs();
    if (!m || m === loadedMtime) return;
    const disk = readFromDisk();
    loadedMtime = m;
    if (!disk) return;
    state = disk;
    reconcileTimers();
  }

  function acquireLock(): boolean {
    try {
      mkdirSync(lockPath, { recursive: false });
      try { writeFileSync(join(lockPath, "owner"), String(process.pid), "utf8"); } catch { /* best effort */ }
      return true;
    } catch {
      // Steal a stale lock (the previous holder crashed mid-action).
      try {
        const st = statSync(lockPath);
        if (now() - st.mtimeMs > lockTtlMs) {
          rmSync(lockPath, { recursive: true, force: true });
          mkdirSync(lockPath, { recursive: false });
          return true;
        }
      } catch { /* racing holders: fall through */ }
      return false;
    }
  }

  function releaseLock(): void {
    try { rmSync(lockPath, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  /** Start (or restart) the grace countdown for an item. */
  function startCountdown(item: PendingItem, settledAt?: number): void {
    item.state = "countdown";
    item.deadline = now() + graceMs();
    if (settledAt !== undefined) item.settledAt = settledAt;
    clearItemTimer(item.sessionId);
    save();
    armTimer(item.sessionId, graceMs(), item.deadline);
    publish(null);
  }

  /** Archive failed: retry with the probe backoff, but never silently forever. */
  function retryOrGiveUp(item: PendingItem, logMessage: string): void {
    const attempts = (item.attempts ?? 0) + 1;
    item.attempts = attempts;
    if (attempts >= MAX_ARCHIVE_ATTEMPTS) {
      cancelInternal(item, "archive-failed");
      return;
    }
    item.state = "waiting";
    delete item.deadline;
    save();
    publish(null);
    log(`${logMessage} (attempt ${attempts}/${MAX_ARCHIVE_ATTEMPTS})`);
  }

  function cancelInternal(item: PendingItem, reason: CancelReason): void {
    removeItem(item.sessionId);
    const event = pushEvent({ kind: "cancelled", sessionId: item.sessionId, title: item.title, cwd: item.cwd, reason, at: now() });
    save();
    publish(event);
  }

  /** Deadline action: verify with the file-derived outcome, then archive through the regular pipeline. */
  async function fire(sessionId: string): Promise<void> {
    if (disposed) return;
    refreshFromDisk();
    const item = state.items.find((i) => i.sessionId === sessionId);
    if (!item || item.state !== "countdown") return;
    if (firing.has(item.sessionId)) return;
    firing.add(item.sessionId);
    try {
      if (!acquireLock()) {
        // Another instance owns the action. Retry shortly (bounded: the lock TTL steals stale
        // locks) so a loser whose owner bailed does not leave the entry without a timer.
        log(`pending-archive: deadline lock busy for ${item.sessionId.slice(0, 8)}, retrying`);
        timers.delete(item.sessionId);
        const live = state.items.find((i) => i.sessionId === item.sessionId);
        if (live && live.state === "countdown") armTimer(item.sessionId, LOCK_RETRY_MS, live.deadline ?? now() + LOCK_RETRY_MS);
        return;
      }
      try {
        let row: SessionLookupRow | null = null;
        try { row = (await opts.lookup?.(item.sessionId)) ?? null; } catch { row = null; }
        if (!row) { cancelInternal(item, "unindexed"); return; }
        // Deadline verdict: only a normally finished run is archived; a failed/aborted one is
        // cancelled loudly (an unnoticed error must not be swept away). An interrupted one
        // (toolUse/pending/missing — usually an environmental cut, not the user giving up)
        // goes back to waiting: the next settled run re-arms the countdown (the waiting sweep
        // cancels stale entries after 6h), per "unfinished means keep waiting".
        const status = row.lastRun?.status;
        if (status !== "completed") {
          if (status === "failed" || status === "aborted") {
            cancelInternal(item, status);
            return;
          }
          item.state = "waiting";
          delete item.deadline;
          delete item.settledAt;
          save();
          publish(null);
          return;
        }
        if (item.settledAt !== undefined) {
          // The countdown came from a run terminal event: the file must at least contain that
          // run, otherwise it has not caught up and must not be trusted. The same waiting
          // applies (a lagging file is environmental, not a verdict on the run).
          const terminalAt = typeof row.lastRun?.at === "string" ? Date.parse(row.lastRun.at) : NaN;
          if (!Number.isFinite(terminalAt) || terminalAt < item.settledAt - LAST_RUN_SKEW_MS) {
            item.state = "waiting";
            delete item.deadline;
            delete item.settledAt;
            save();
            publish(null);
            return;
          }
        }
        const outcome = await opts.archive(item.rowId, item.sessionId, item.childIds);
        const archived = [...(outcome.archivedIds ?? []), ...(outcome.alreadyArchived ?? [])];
        if (archived.some((id) => canonicalSessionId(id) === item.sessionId)) {
          const current = state.items.find((i) => i.sessionId === item.sessionId);
          removeItem(item.sessionId);
          let event: PendingEvent | null = null;
          if (current) {
            const title = current.title ?? row.name ?? row.firstMessage?.slice(0, 60);
            const skipped = (outcome.skippedIds ?? [])
              .filter((id) => canonicalSessionId(id) !== item.sessionId).length;
            event = pushEvent({ kind: "archived", sessionId: current.sessionId, ...(title ? { title } : {}), cwd: current.cwd ?? row.cwd, ...(skipped ? { skipped } : {}), at: now() });
          }
          // Children archived with this entry settle their own pending entries too.
          dropForArchived(archived);
          save();
          publish(event);
          return;
        }
        if ((outcome.skippedIds ?? []).some((id) => canonicalSessionId(id) === item.sessionId)) {
          // Still running: back to waiting; the next agent_settled re-arms the countdown.
          const live = state.items.find((i) => i.sessionId === item.sessionId);
          if (live) {
            live.state = "waiting";
            delete live.deadline;
            // Children that did get archived are done even though the main row stayed live.
            dropForArchived(archived);
            save();
            publish(null);
          }
          return;
        }
        retryOrGiveUp(item, "pending-archive: archive pipeline did not archive the session");
      } finally {
        releaseLock();
      }
    } catch (e) {
      const live = state.items.find((i) => i.sessionId === item.sessionId);
      if (live) retryOrGiveUp(live, `pending-archive: deadline action failed (${e instanceof Error ? e.message : String(e)})`);
    } finally {
      firing.delete(sessionId);
      reconcileTimers();
    }
  }

  return {
    init() {
      disposed = false;
      for (const [id] of [...timers]) clearItemTimer(id);
      const disk = readFromDisk();
      loadedMtime = mtimeMs();
      state = disk ?? emptyState();
      // Stale waiting entries: the process that armed them died mid-run, no terminal event can
      // arrive anymore. Cancel instead of lingering forever.
      const cutoff = now() - WAITING_SWEEP_MS;
      const stale = state.items.filter((i) => i.state === "waiting" && i.armedAt < cutoff);
      for (const item of stale) removeItem(item.sessionId);
      if (stale.length) {
        const events = stale.map((item) => pushEvent({ kind: "cancelled", sessionId: item.sessionId, title: item.title, cwd: item.cwd, reason: "expired", at: now() }));
        save();
        for (const event of events) publish(event);
      }
      reconcileTimers();
    },

    dispose() {
      disposed = true;
      for (const [id] of [...timers]) clearItemTimer(id);
    },

    async arm(input) {
      refreshFromDisk();
      const bare = canonicalSessionId(input.sessionId);
      if (!bare || bare.includes(":")) return { mode: "unsupported" };
      const childIds = normalizeChildIds(bare, input.childIds);
      const existing = state.items.find((i) => i.sessionId === bare);
      if (existing) {
        // An explicit child list updates the entry: non-empty merges (a later arming call may
        // bring more descendants), empty clears ("this session only"). Omitting it keeps the
        // entry untouched.
        if (input.childIds !== undefined) {
          const merged = childIds.length
            ? normalizeChildIds(bare, [...(existing.childIds ?? []), ...childIds])
            : [];
          if (merged.length !== (existing.childIds?.length ?? 0)) {
            if (merged.length) existing.childIds = merged;
            else delete existing.childIds;
            save();
            publish(null);
          }
        }
        return { mode: "pending", item: { ...existing } };
      }
      let running = false;
      try { running = await opts.isRunning(bare); } catch { running = false; }
      const item: PendingItem = {
        sessionId: bare,
        rowId: input.rowId ?? bare,
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(input.title ? { title: input.title } : {}),
        ...(childIds.length ? { childIds } : {}),
        armedAt: now(),
        state: "waiting",
      };
      state.items = [...state.items, item];
      save();
      publish(null);
      if (running) {
        armProbe(bare, PROBE_FIRST_MS);
        return { mode: "pending", item: { ...item } };
      }
      // Not running (the client's running flag was optimistic, or the run just ended): count
      // down from now. The deadline decides from the file outcome — never from this click.
      const live = state.items.find((i) => i.sessionId === bare);
      if (live) startCountdown(live);
      return { mode: "pending", item: live ? { ...live } : { ...item } };
    },

    cancel(sessionId, reason = "user") {
      refreshFromDisk();
      const idx = findIndex(sessionId);
      if (idx < 0) return { cancelled: false };
      cancelInternal(state.items[idx], reason);
      return { cancelled: true };
    },

    onRunEnd(sessionId, _verdict) {
      // Any terminal outcome only starts the grace countdown. Whether it ends up archived is
      // decided at the deadline from the file-derived outcome (a failed/aborted run is never
      // archived, so an error the user did not notice cannot be swept away).
      refreshFromDisk();
      const idx = findIndex(sessionId);
      if (idx < 0) return;
      state.items[idx].attempts = 0; // a fresh run gets a fresh budget
      startCountdown(state.items[idx], now());
    },

    /**
     * Grace value changed (extman feature edit): restart the running countdowns with the new
     * window. Running countdowns are rare and short, so "from now" is predictable and simple —
     * the deadline verdict is unchanged.
     */
    rescheduleCountdowns() {
      refreshFromDisk();
      let touched = false;
      for (const item of state.items) {
        if (item.state !== "countdown") continue;
        item.deadline = now() + graceMs();
        clearItemTimer(item.sessionId);
        armTimer(item.sessionId, graceMs(), item.deadline);
        touched = true;
      }
      if (touched) { save(); publish(null); }
    },

    clearFor(ids) {
      refreshFromDisk();
      if (dropForArchived(ids)) { save(); publish(null); }
    },

    snapshot(sinceSeq = 0) {
      refreshFromDisk();
      return {
        items: state.items.map((i) => ({ ...i })),
        events: state.events.filter((e) => e.seq > sinceSeq),
        seq: state.seq,
      };
    },
  };
}

/* ── Process-wide instance slot (extension startup/shutdown + api routes) ─────────────── */

const SLOT = "__smPendingArchive";

interface GlobalSlot {
  instance?: PendingArchiveInstance;
}

function slot(): GlobalSlot {
  const g = globalThis as unknown as Record<string, GlobalSlot | undefined>;
  g[SLOT] ??= {};
  return g[SLOT]!;
}

/** Install (and expose to the api routes) a new instance; disposes the previous one first. */
export function startPendingArchive(opts: PendingArchiveOptions): PendingArchiveInstance {
  stopPendingArchive();
  const instance = createPendingArchive(opts);
  instance.init();
  slot().instance = instance;
  return instance;
}

export function getPendingArchive(): PendingArchiveInstance | null {
  return slot().instance ?? null;
}

export function stopPendingArchive(): void {
  const current = slot().instance;
  if (!current) return;
  try { current.dispose(); } catch { /* ignore */ }
  slot().instance = undefined;
}

/** Test helper: create a lock-free directory for a state file path. */
export function pendingArchiveLockPath(filePath: string): string {
  return join(dirname(filePath), "pending-archive.lock");
}

/** Whether a state file exists (startup diagnostics / tests). */
export function pendingArchiveFileExists(filePath: string): boolean {
  return existsSync(filePath);
}
