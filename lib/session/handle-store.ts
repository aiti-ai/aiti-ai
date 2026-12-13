/**
 * Live handle store — server-side registry of SessionHandles created through
 * non-local providers (attach/spawn/extension backends).
 *
 * Local sessions stay in rpc-manager's __piSessions map (AgentSessionWrapper
 * world). Provider handles live here so API routes can resolve them by id,
 * exactly like getRpcSession does for local ones.
 *
 * Stored on globalThis for the same reason as __piSessions: Next.js dev HMR
 * recreates modules; the process-global survives.
 */

import type { SessionHandle } from "./types.ts";
import { getHandleActivityView, type HandleActivityView } from "./handle-activity.ts";
import { getPlaceholder, hasPlaceholder, placeholderByUuid, reanchorPlaceholder, rebindPlaceholder, isProvisionalExtSid } from "./placeholder.ts";
import { getWrapperStarter } from "../agent-starter/index.ts";
import { canonicalCompositeId } from "./hosting-core.ts";
import { listProviders } from "./providers.ts";
import { outstandingToolCalls } from "./run-in-flight.ts";

/**
 * Backend run intent — a real agent_start/turn_start frame observed by a
 * HandleSessionAdapter and not yet closed by agent_settled. Backend isRunning()
 * flags are cleared at different points (some on agent_end, some on an error
 * frame) and can go idle while the run is still unwinding or retrying. The
 * intent is shared per handle on globalThis: adapters are per-request objects,
 * so a WeakMap owned by a module would be recreated by Next HMR while live
 * handles survive.
 */
interface HandleRunIntent {
  timer: ReturnType<typeof setTimeout> | null;
  /** Session file whose transcript is checked when the window expires (optional). */
  sessionFile?: string;
}
const runIntentGlobal = globalThis as { __aitiHandleRunIntents?: WeakMap<SessionHandle, HandleRunIntent> };
const runIntents = (runIntentGlobal.__aitiHandleRunIntents ??= new WeakMap<SessionHandle, HandleRunIntent>());

const DEFAULT_HANDLE_RUN_INTENT_MAX_MS = 30 * 60 * 1000;
function handleRunIntentMaxMs(): number {
  const raw = process.env.PI_WEB_RUN_INTENT_MAX_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_HANDLE_RUN_INTENT_MAX_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 2_147_483_647 ? parsed : DEFAULT_HANDLE_RUN_INTENT_MAX_MS;
}

/** Arm/renew the expiry window. A transcript with a tool call still in flight renews it:
 *  a silent tool emits no frames, so the absence of events is not idleness. */
function armRunIntentWindow(handle: SessionHandle, entry: HandleRunIntent): void {
  const maxMs = handleRunIntentMaxMs();
  if (maxMs <= 0) return;
  entry.timer = setTimeout(() => {
    entry.timer = null;
    if (runIntents.get(handle) !== entry) return;
    // A dead backend can never be running: its dangling transcript entry must not keep
    // the intent (and this re-arming timer) alive forever.
    if (!handle.alive()) {
      runIntents.delete(handle);
      notifyHandleRunningChange();
      return;
    }
    if (entry.sessionFile && outstandingToolCalls(entry.sessionFile).length > 0) {
      armRunIntentWindow(handle, entry);
      return;
    }
    console.warn(`[pi-web] handle ${handle.id}: run intent still open after ${maxMs}ms without agent_settled; clearing`);
    runIntents.delete(handle);
    notifyHandleRunningChange();
  }, maxMs);
  entry.timer.unref?.();
}

/** Open a run-intent window for this handle. Idempotent (a repeat may only attach the
 *  session file used for the expiry check); broadcasts the merged running set. */
export function setHandleRunIntent(
  handle: SessionHandle,
  active: boolean,
  options?: { sessionFile?: string },
): void {
  if (active) {
    const existing = runIntents.get(handle);
    if (existing) {
      if (options?.sessionFile) existing.sessionFile = options.sessionFile;
      return;
    }
    const entry: HandleRunIntent = { timer: null, ...(options?.sessionFile ? { sessionFile: options.sessionFile } : {}) };
    runIntents.set(handle, entry);
    armRunIntentWindow(handle, entry);
  } else {
    const entry = runIntents.get(handle);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    runIntents.delete(handle);
  }
  notifyHandleRunningChange();
}

/** Whether an observed backend run has not reached its agent_settled boundary yet. */
export function isHandleRunIntentActive(handle: SessionHandle): boolean {
  return runIntents.has(handle);
}

// ============================================================================
// firstMessage lazy cache (2026-09-14)
//
// Transient rows of backend handles previously hardcoded firstMessage to
// "(backend session)" — local disk sessions show the real first user message
// (when session.name is empty), but spawn-type backends (omp etc., no
// placeholder file, no agentKey) only got the placeholder text. Here the real
// first user message is lazily cached per handle instance: the first
// /api/sessions warms it up (getMessages capability, timeout-protected) and
// subsequent requests hit the cache synchronously.
// ============================================================================

/** Per-handle-instance firstMessage cache (WeakMap: reclaimed automatically when the handle leaves the store). */
const firstMessageCache = new WeakMap<SessionHandle, string>();
/** Warm-up in-flight dedupe (concurrent GETs on the same handle fetch getMessages only once). */
const firstMessageWarming = new WeakSet<SessionHandle>();

/** content (string | array of text blocks) → text. */
function textFromContent(c: unknown): string {
  if (typeof c === "string") return c.trim();
  if (Array.isArray(c)) {
    const t = (c as Array<{ type?: unknown; text?: unknown }>).find((b) => b?.type === "text")?.text;
    if (typeof t === "string" && t.trim()) return t.trim();
  }
  return "";
}

/**
 * Extract the first user message text from a backend getMessages result
 * (shape-adaptive, same discrimination as normalizeHandleMessages): a pi
 * entry ({type,message} nesting) is unwrapped; a direct message shape
 * ({role,content}) is used as-is. Nothing found → "".
 */
export function extractFirstUserText(entries: unknown[]): string {
  for (const item of Array.isArray(entries) ? entries : []) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    let msg: Record<string, unknown> | undefined;
    if (typeof rec.type === "string" && !("role" in rec)) {
      const m = (rec as { message?: unknown }).message;
      if (m && typeof m === "object") msg = m as Record<string, unknown>;
      else continue;
    } else {
      msg = rec;
    }
    if (msg.role !== "user") continue;
    const text = textFromContent(msg.content);
    if (text) return text;
  }
  return "";
}

/** Warm a single handle (timeout-protected; on failure the placeholder is kept silently). */
async function warmOne(h: SessionHandle, timeoutMs: number): Promise<void> {
  firstMessageWarming.add(h);
  try {
    const entries = await Promise.race([
      h.getMessages!(),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("firstMessage warm timeout")), timeoutMs);
      }),
    ]);
    const text = extractFirstUserText(entries as unknown[]);
    if (text) firstMessageCache.set(h, text);
  } catch {
    // read failure/timeout: keep the placeholder, retry on the next GET
  } finally {
    firstMessageWarming.delete(h);
  }
}

/**
 * Warm firstMessage in parallel for live handles missing a cache entry (those
 * with getMessages capability). Cache hits return synchronously; in-flight
 * dedupe prevents concurrent GETs from double-fetching.
 * List/detail routes await this once before assembling rows so the first load
 * already shows the real first message.
 */
export async function warmHandleFirstMessages(timeoutMs = 2000): Promise<void> {
  const targets: SessionHandle[] = [];
  for (const h of store().values()) {
    if (h.alive() && typeof h.getMessages === "function" && !firstMessageCache.has(h) && !firstMessageWarming.has(h)) {
      targets.push(h);
    }
  }
  await Promise.all(targets.map((h) => warmOne(h, timeoutMs)));
}

declare global {
  var __sessionHandles: Map<string, SessionHandle> | undefined;
}

function store(): Map<string, SessionHandle> {
  if (!globalThis.__sessionHandles) {
    globalThis.__sessionHandles = new Map();
    const cleanup = () => {
      for (const h of globalThis.__sessionHandles?.values() ?? []) {
        void h.dispose().catch(() => {});
      }
    };
    process.once("exit", cleanup);
    process.once("SIGINT", cleanup);
    process.once("SIGTERM", cleanup);
  }
  return globalThis.__sessionHandles;
}

/** Store a handle under its id. Overwrites any previous handle with the same id (dev HMR safe). */
export function putHandle(handle: SessionHandle): void {
  const prev = store().get(handle.id);
  if (prev && prev !== handle) {
    void prev.dispose().catch(() => {});
  }
  store().set(handle.id, handle);
  watchHandleRunning(handle);
  armHandleIdle(handle);
  notifyHandleStoreChange();
}

export function getHandle(id: string): SessionHandle | undefined {
  const h = store().get(id);
  return h?.alive() ? h : undefined;
}

/** Register the same handle under an additional key (e.g. real native id discovered late). */
export function putHandleAt(key: string, handle: SessionHandle): void {
  store().set(key, handle);
  notifyHandleStoreChange();
}

/**
 * A03/B4: backend session id rebind — for backends whose ids are generated by
 * a process (omp etc.), an alias key is attached to the handle once the real
 * persisted id is read back (the old provisional key is kept: draft rows and
 * existing references keep working).
 * Idempotent: newId already mapped to the same handle → true; owned by another
 * handle → false (overwrite protection); oldId unavailable → false. Core
 * exposes this to extensions via ctx.core.rebindSessionBackend.
 */
export function rebindHandle(oldId: string, newId: string, opts: { agent?: string } = {}): boolean {
  if (!oldId || !newId || oldId === newId) return false;
  const h = getHandle(oldId);
  if (!h) return false;
  if (getHandle(newId) === h) { // already rebound
    syncPlaceholderAnchor(oldId, newId, opts.agent);
    return true;
  }
  if (getHandle(newId)) return false;      // newId owned by another handle → overwrite protection
  putHandleAt(newId, h);
  syncPlaceholderAnchor(oldId, newId, opts.agent);
  return true;
}

/**
 * Keep the durable placeholder in step with the backend's real id (B4).
 *
 * Without this the anchor keeps `<provider type>:<record uuid>` forever: opening the row
 * while the backend runs works (live get_messages), but every cold open — idle reap,
 * instance restart, extension reload — renders an empty session because the composite id
 * names no backend session (reported when an omp row opened blank while its history sat in
 * omp's own store).
 *
 * The uuid is untouched, so bookmarks / `?session=<record uuid>` keep resolving through
 * the alias the registry keeps for the old key.
 */
function syncPlaceholderAnchor(oldId: string, newId: string, agent?: string): void {
  try {
    const rec = placeholderByUuid(oldId);
    if (!rec) return;
    const family = (agent || rec.agent || "").trim();
    if (!family) return;
    reanchorPlaceholder(rec.extId, `${family}:${newId}`, { agent: family });
  } catch { /* anchor sync is best-effort: it must never break the rebind itself */ }
}

/** All live handles as [key, handle] pairs (identity scans). */
export function listAllHandles(): Array<[string, SessionHandle]> {
  return [...store()];
}

/**
 * Dispose every backend handle and clear the store (called after extension reload).
 * Extension hot reload swaps the server code, but live handles are still
 * instances of the old classes (kept alive on globalThis) — without cleanup,
 * existing sessions keep running old logic (observed: a newly added
 * queue_update branch had no effect on old handles). After dispose, the next
 * access rebuilds on demand (createSession → new code); stateful backends like
 * zcode respawn+resume without loss, attach-type backends get
 * disconnect-and-reconnect semantics. Returns the number cleaned up.
 *
 * Running handles are not killed (2026-09-07 incident): reload once disposed an
 * in-flight zcode app-server together with its process and turn — the turn
 * never reached a final state, the UI gave no hint, and the in-memory pending
 * queue was dropped with the instance; from the user's side this looked like
 * "messages get no response". "respawn+resume without loss" only holds between
 * turns. Changed to: an in-flight handle stays in the store with all its alias
 * keys to finish the current turn, then is disposed + removed automatically
 * once settled; only after that does the next access rebuild it with the new
 * code.
 */
export async function disposeAllHandles(): Promise<number> {
  const all = listAllHandles();
  const ids = new Set<string>();
  const deferred = new Set<SessionHandle>();
  for (const [key, h] of all) {
    ids.add(key);
    if (typeof h.isRunning === "function" && h.isRunning()) {
      deferred.add(h);
      continue;
    }
    try { await h.dispose(); } catch { /* best effort */ }
  }
  // Clear the store but keep every key of in-flight handles (placeholder uuid /
  // composite id dual registration)
  const preserved: Array<[string, SessionHandle]> = [];
  for (const [key, h] of store()) {
    if (deferred.has(h)) preserved.push([key, h]);
  }
  store().clear();
  for (const [key, h] of preserved) store().set(key, h);
  for (const h of deferred) armDeferredDispose(h);
  return ids.size;
}

/** In-flight handles that already have the settle hook armed (prevents double subscription when reload fires repeatedly). */
const deferredDisposeArmed = new WeakSet<object>();

/** After an in-flight handle settles, re-check on a delay before removal — a queued follow-up turn right after agent_end may start immediately. */
function armDeferredDispose(h: SessionHandle): void {
  if (deferredDisposeArmed.has(h)) return;
  deferredDisposeArmed.add(h);
  try {
    h.subscribe((event: { type: string }) => {
      const t = event?.type;
      if (t !== "agent_settled" && t !== "agent_end") return;
      setTimeout(() => {
        if (!h.alive()) return;
        if (typeof h.isRunning === "function" && h.isRunning()) return;
        removeHandleEverywhere(h);
      }, 1000);
    });
  } catch { /* on subscription failure it stays in the store; process-exit cleanup is the safety net */ }
}

/** Remove by object identity + dispose (alias keys cleared too). */
function removeHandleEverywhere(h: SessionHandle): void {
  disarmHandleIdle(h.id);
  for (const [key, stored] of [...store()]) {
    if (stored === h) store().delete(key);
  }
  void h.dispose().catch(() => {});
  notifyHandleStoreChange();
  notifyHandleRunningChange();
}

/**
 * Stale provisional-anchor repair: records written under the pre-rebind
 * "<agent>:new-…" key while the handle already carries the backend's real
 * composite id leave the anchor row and the live handle row both listing one
 * session (`getHandleSessionInfos` matches the placeholder by the current id).
 * Migrate the record and register the placeholder uuid as another door — the
 * same double registration resolvePlaceholderSession performs on first open.
 * Idempotent: after the rebind the record lives under the bound id.
 */
function healProvisionalPlaceholder(key: string, handle: SessionHandle): void {
  const bound = canonicalCompositeId(handle.id);
  if (bound === key || !bound.includes(":")) return; // uuid-anchored / unchanged id
  if (isProvisionalExtSid(bound.slice(bound.indexOf(":") + 1))) return; // backend id not known yet
  if (!isProvisionalExtSid(key.slice(key.indexOf(":") + 1))) return; // only pre-rebind keys
  const rec = getPlaceholder(key);
  if (!rec || rec.extId !== key) return; // no anchor under this key, or already migrated
  const moved = rebindPlaceholder(key, bound);
  if (moved) putHandleAt(moved.uuid, handle);
}

/**
 * Sidebar/session-list rows for live backend sessions (deduped by object).
 * transient:true — no local file backs them.
 */
export function getHandleSessionInfos(): Array<{
  path: string;
  id: string;
  cwd: string;
  name: undefined;
  created: string;
  modified: string;
  messageCount: number;
  firstMessage: string;
  transient: boolean;
}> {
  const seen = new Set<SessionHandle>();
  const seenIds = new Set<string>();
  const out: Array<ReturnType<typeof getHandleSessionInfos>[number] & { agent?: string }> = [];
  // Pre-pass: repair stale provisional anchors before any row is built, so one
  // request never returns both the anchor row and the transient duplicate.
  for (const [key, h] of store()) {
    if (h.alive()) healProvisionalPlaceholder(key, h);
  }
  for (const [key, h] of store()) {
    if (!h.alive() || seen.has(h)) continue;
    // One row per canonical session id: a repeated-prefix alias
    // ("qodercn:qodercn:<uuid>") and, in the twin-handle case, a second handle
    // object for the same backend session must not produce a second row whose
    // stale spelling is then used by the prompt route.
    const canonicalKey = canonicalCompositeId(key);
    if (seenIds.has(canonicalKey)) continue;
    seenIds.add(canonicalKey);
    seen.add(h);
    // Placeholder files now own list display (the disk-scan section) —
    // transient rows bow out to avoid duplicate rows for one session.
    // The check uses handle.id (the real composite id after rebind; the
    // placeholder key migrates with the rebind).
    // Placeholder anchors own list display. Composite backends key theirs by the
    // handle id; uuid-anchored backends (omp) key by uuid = handle id.
    if (hasPlaceholder(h.id) || placeholderByUuid(h.id)) continue;
    // agent tag = provider segment of source: "<extId>/claude-code" → "claude-code"
    const agent = h.source.includes("/") ? h.source.split("/")[1] : h.source;
    out.push({
      path: "",
      id: canonicalKey,
      cwd: h.cwd ?? "",
      name: undefined,
      created: new Date().toISOString(),
      modified: new Date().toISOString(),
      messageCount: 0,
      // With a real first user message (cache hit) → same semantics as local
      // disk sessions: show the first message text when there is no name;
      // not warmed / no messages → keep the placeholder
      firstMessage: firstMessageCache.get(h) ?? `(backend session)`,
      transient: true,
      agent,
    });
  }
  return out;
}

export function removeHandle(id: string): void {
  disarmHandleIdle(id);
  const h = store().get(id);
  // Drop an open run window before the handle leaves the store: its timer would
  // otherwise keep the handle object alive until it fires (up to 30 minutes).
  if (h) setHandleRunIntent(h, false);
  if (h) void h.dispose().catch(() => {});
  store().delete(id);
  notifyHandleStoreChange();
}

export function listHandleIds(): string[] {
  return [...store().keys()];
}

/** Ids of backend sessions currently executing a turn (one data source for the
 * sidebar running indicator). Returns ALL outward ids registered for a handle:
 * Map key + handle.id.
 * The sidebar row id differs per backend:
 *   - attach: outward row id = handle.id (uuid), while the Map key is a session
 *     file path (dirty; `/`-prefixed keys are filtered out)
 *   - external agents (zcode/cursor/…): outward row id = placeholder uuid (the
 *     putHandleAt(uuid) key), while handle.id is the composite id (e.g.
 *     `zcode:sess_xxx`) — the two differ, so returning only handle.id would
 *     never match.
 * Both key and handle.id must therefore be collected so
 * runningSessionIds.has(row.id) hits. `/`-prefixed keys are attach session file
 * paths (internal reuse only), never exposed to running. */
export function getRunningHandleIds(): string[] {
  const ids = new Set<string>();
  for (const [key, h] of store()) {
    if (!h.alive() || (!h.isRunning() && !isHandleRunIntentActive(h))) continue;
    if (!key.startsWith("/")) ids.add(key);
    if (h.id && !h.id.startsWith("/")) ids.add(h.id);
  }
  return [...ids];
}

/**
 * Compact run activity of live backend handles (running-sessions dropdown).
 * Pending UI and tools are read from the handle's synchronous caps; input and
 * queue come from the events the adapter forwarded (lib/session/handle-activity.ts).
 */
export function getHandleActivityInfos(): HandleActivityView[] {
  const out: HandleActivityView[] = [];
  const seen = new Set<SessionHandle>();
  for (const [, h] of store()) {
    if (!h.alive() || seen.has(h)) continue;
    seen.add(h);
    const view = getHandleActivityView(h, h.isRunning() || isHandleRunIntentActive(h));
    if (view) out.push(view);
  }
  return out;
}

// ── handle-side running broadcast (merged into /api/agent/running[events]) ─────────────
type RunningListener = (ids: string[]) => void;
// Carried on globalThis (2026-09-15): the running-set broadcaster
// (lib/running-broadcast.ts, activated by the instrumentation / running snapshot
// route entry) and handle changes (notifyHandleRunningChange) may live in
// different module-graph realms — the listener set must be shared process-wide,
// otherwise cross-realm notifications never reach the broadcaster.
const runningListeners = (): Set<RunningListener> =>
  ((globalThis as { __piHandleRunningListeners?: Set<RunningListener> }).__piHandleRunningListeners ??= new Set());

export function subscribeRunningHandles(listener: RunningListener): () => void {
  runningListeners().add(listener);
  return () => runningListeners().delete(listener);
}

// ── handle-store change broadcast (registration / removal) ─────────────────────
//
// Distinct from the running set: a provider handle can be REGISTERED while idle
// (adopted wrapper, first spawn), and a pending SSE must attach as soon as the
// handle exists — not only when a turn starts. globalThis for the same HMR
// cross-realm reason as the running listeners below/above.
type StoreListener = () => void;
const storeListeners = (): Set<StoreListener> =>
  ((globalThis as { __piHandleStoreListeners?: Set<StoreListener> }).__piHandleStoreListeners ??= new Set());

/** Subscribe to handle registration/removal. Returns an unsubscribe function. */
export function subscribeHandleStore(listener: StoreListener): () => void {
  storeListeners().add(listener);
  return () => storeListeners().delete(listener);
}

/** Broadcast "the handle store changed" (after put/remove). */
export function notifyHandleStoreChange(): void {
  for (const listener of storeListeners()) {
    try { listener(); } catch { /* one failing listener must not break registration */ }
  }
}

/** Rebuild the handle running set and broadcast (mirrors rpc-manager.notifyRunningChange; broadcasts the merged full set). */
export function notifyHandleRunningChange(): void {
  const ids = getRunningHandleIds();
  const snapshot = JSON.stringify(ids);
  if (snapshot === lastRunningSnapshot) return;
  lastRunningSnapshot = snapshot;
  for (const l of runningListeners()) l(ids);
}
let lastRunningSnapshot = "";

/** Attach a running-event listener to the handle at putHandle time (agent_start/end/settled/turn_*) — attached only once. */
const runningWatched = new WeakSet<object>();
export function watchHandleRunning(handle: { id: string; subscribe(listener: (e: { type: string }) => void): () => void }): void {
  if (runningWatched.has(handle)) return;
  runningWatched.add(handle);
  handle.subscribe((event) => {
    const t = event.type;
    // Only a turn boundary re-arms the clock: it guards the race where a turn
    // starts exactly while the timer fires (isRunning() may not be set yet).
    // Endpoint telemetry (message_update, resource samples, lifecycle
    // notifications) deliberately does not — see the governor header.
    if (t === "agent_start" || t === "turn_start") noteHandleActivity(handle.id);
    if (t === "agent_start" || t === "agent_end" || t === "agent_settled" || t === "turn_start" || t === "turn_end") {
      notifyHandleRunningChange();
      // Common backend-extension timing (verified on zcode/codex/claude-code/
      // cursor/opencode/qoder): settled/end events fire first, then prompt()'s
      // finally clears the running flag — a synchronous recount still sees
      // isRunning() true, the snapshot equals the previous one and is swallowed
      // by dedupe, and no event ever fires after the flag clears → the running
      // set goes stale and the sidebar spinner never disappears (reproduced
      // 2026-09-16). Recount one tick later to catch the flag flip after the
      // event; snapshot dedupe guarantees no redundant broadcasts.
      const timer = setTimeout(() => notifyHandleRunningChange(), 0);
      timer.unref?.();
    }
  });
}

// ============================================================================
// Idle governor (2026-11-19) — unified lifecycle for wrapper-hosted sessions.
//
// Mirrors the in-process rpc wrapper GC (rpc-manager resetIdleTimer) with the
// SAME env knob (PI_WEB_IDLE_TIMEOUT_MS): a page lease renewal or a fresh
// handle re-arms a full timeout, a fire while the session runs re-arms, and a
// fire while idle really stops the agent process. Scope: only handles the
// wrapper registry knows (spawn-type backends hosted by agent-starter) — those
// are the ones that can outlive pi-web and linger forever. Bridge handles
// (keyed by a file path), external desktop backends (zcode/codex own their
// processes) and plain direct children (they die with pi-web) are not pi-web's
// to reap.
//
// Endpoint events do NOT re-arm the timer (2026-11-30): every wrapper-hosted
// ACP backend streams telemetry (zcode emits a `process/resourceSample`
// notification every 60s), so the old "any event = activity" rule kept silent
// sessions alive past every window; the same heartbeat also defeated the
// wrapper-side reaper. Liveness = a page lease (renewHandleIdle), a turn
// start (guards the fire/starter race), plus the mid-turn guard at fire time.
//
// The stop MUST go through wrapper.kill: handle.dispose() on a detachable
// child only RELEASES it (detach), which leaves the process running — exactly
// the leftover this governor exists to prevent.
//
// While a pi-web handle is attached here, the wrapper's own reaper is
// disarmed (the client connection suppresses it); the two timers never fight.
// ============================================================================

interface HandleIdleEntry {
  timer: NodeJS.Timeout;
  handle: SessionHandle;
}

declare global {
  // globalThis: survives dev HMR module recreation, same as __sessionHandles.
  // eslint-disable-next-line no-var
  var __handleIdleTimers: Map<string, HandleIdleEntry> | undefined;
}

function idleMap(): Map<string, HandleIdleEntry> {
  if (!globalThis.__handleIdleTimers) globalThis.__handleIdleTimers = new Map();
  return globalThis.__handleIdleTimers;
}

/**
 * Same contract as rpc-manager.resolveSessionIdleTimeoutMs (kept local to avoid
 * the rpc-manager import cycle): unset/blank → 10 minutes, "0" → disabled,
 * otherwise the value clamped to Node's timer range; invalid falls back with a
 * warning.
 */
export function resolveHandleIdleTimeoutMs(rawValue: string | undefined = process.env.PI_WEB_IDLE_TIMEOUT_MS): number {
  if (rawValue !== undefined && rawValue.trim() !== "") {
    const parsed = Number(rawValue);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 2_147_483_647) return parsed;
    console.warn(`[pi-web] invalid PI_WEB_IDLE_TIMEOUT_MS "${rawValue}", falling back to 10 minutes`);
  }
  return 10 * 60 * 1000;
}

/**
 * E6/E13: only processes pi-web itself spawned may be reaped. Provider-level
 * `reapable` is authoritative; desktop / socket attachments stay untouched.
 */
function isReapableHandle(handle: SessionHandle): boolean {
  if (handle.reapable === false) return false;
  if (handle.reapable === true) return true;
  return listProviders().some((p) => p.type === handle.source && p.reapable === true);
}

/**
 * Start/re-start the idle clock for one handle: putHandle (a fresh handle) and
 * a page lease renewal. Endpoint events deliberately do not come here — see
 * the governor header (telemetry heartbeats are not user activity).
 */
function armHandleIdle(handle: SessionHandle): void {
  const timeoutMs = resolveHandleIdleTimeoutMs();
  if (!(timeoutMs > 0)) return;
  // Wrapper-hosted OR explicitly reapable (a process we spawned ourselves).
  void getWrapperStarter()
    .catch(() => undefined)
    .then((wrapper) => {
      const wrapped = Boolean(wrapper?.describe(handle.id));
      if (!wrapped && !isReapableHandle(handle)) return;
      const prev = idleMap().get(handle.id);
      if (prev?.timer) clearTimeout(prev.timer);
      const timer = setTimeout(() => {
        void reapIdleHandle(handle);
      }, timeoutMs);
      timer.unref?.();
      idleMap().set(handle.id, { timer, handle });
    });
}

function disarmHandleIdle(id: string): void {
  const prev = globalThis.__handleIdleTimers?.get(id);
  if (prev?.timer) clearTimeout(prev.timer);
  globalThis.__handleIdleTimers?.delete(id);
}

/** A turn just started: re-arm so the mid-run guard never races the timer. */
function noteHandleActivity(id: string): void {
  const entry = globalThis.__handleIdleTimers?.get(id);
  if (entry) armHandleIdle(entry.handle);
}

/**
 * Page lease renewal for provider handles (E19): an open page keeps its backend
 * alive exactly as it keeps a local rpc wrapper alive — no implicit spawn.
 */
export function renewHandleIdle(id: string): boolean {
  const handle = getHandle(id) ?? [...store().values()].find((h) => h.id === id && h.alive());
  if (!handle?.alive()) return false;
  armHandleIdle(handle);
  return true;
}

/** Fire while idle: really stop the hosted process and drop the handle. */
async function reapIdleHandle(handle: SessionHandle): Promise<void> {
  idleMap().delete(handle.id);
  if (!handle.alive()) {
    removeHandleEverywhere(handle);
    return;
  }
  // Mid-turn guard, same as the in-process GC's isRunning re-arm: a turn that
  // streamed nothing for the whole timeout (a long silent tool call) must not
  // be cut off; re-arm and let the next fire (or its events) decide. A run
  // intent (an observed agent_start/turn_start without agent_settled yet)
  // counts too: backends clear isRunning() at different points, some before
  // the run finishes unwinding.
  if (isHandleRunIntentActive(handle) || (typeof handle.isRunning === "function" && handle.isRunning())) {
    armHandleIdle(handle);
    return;
  }
  try {
    const wrapper = await getWrapperStarter().catch(() => undefined);
    if (wrapper?.describe(handle.id)) {
      await wrapper.kill(handle.id).catch(() => false);
    }
    // A reapable direct child needs no extra call here: removeHandleEverywhere()
    // below disposes it (our own process — E6/E13), and doing both would run
    // dispose twice (harmless for real handles, but a misleading contract).
  } catch { /* best effort — the removal below still runs */ }
  removeHandleEverywhere(handle);
}
