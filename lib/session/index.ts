/**
 * Session abstraction — public surface.
 *
 * Layer map:
 *   types.ts        — SessionHandle, SessionCapabilities, errors (Layer 2)
 *   providers.ts    — provider registry incl. extension slot (Layer 1)
 *   handle-store.ts — live store for provider-created handles
 *   local.ts        — host-native adapter over rpc-manager (the ONLY built-in)
 *
 * Architecture rule (user directive): the core ships NO concrete agent
 * backends beyond the host-native local world. Every real backend — attach
 * (socket to a running agent), spawn (`pi --mode rpc` child), claude-code
 * resume, cc-connect hub, ... — is an extension registering through
 * ctx.sessionProviders at startup. First-party backends ship as separate
 * extension packages (e.g. session-attach, agent-echo); third parties follow
 * the same slot.
 *
 * Usage:
 *   import { createSessionHandle, listProviderInfos, openExternalSession } from "@/lib/session";
 */

// Layer 2 — contracts
export type {
  SessionHandle,
  SessionCapabilities,
  HandleEvent,
  HandleEventListener,
  HandleModel,
  HandleImage,
  HandleBashResult,
  HandleCommandInfo,
  PromptOptions,
  PromptSubmission,
} from "./types.ts";
export {
  FULL_CAPABILITIES,
  capabilities,
  guard,
  UnsupportedCapabilityError,
  SessionDeadError,
  BridgeOccupiedError,
} from "./types.ts";

// Layer 1 — registry (incl. extension slot lifecycle)
export type { SessionProvider, CreateSessionOptions, SessionCapabilityGate } from "./providers.ts";
export {
  registerProvider,
  registerExtensionProvider,
  unregisterExtensionProviders,
  cleanupAllExtensionProviders,
  getProvider,
  findProvidersForAgent,
  staticCapabilitiesForAgent,
  listProviders,
  shutdownAllProviders,
  DEFAULT_PROVIDER_TYPE,
} from "./providers.ts";

// Composite-id canonicalization (shared with the routes and the handle store)
export { canonicalCompositeId } from "./hosting-core.ts";

// Live handle store (provider-created sessions)
export { putHandle, putHandleAt, getHandle, removeHandle, listHandleIds, listAllHandles, getHandleSessionInfos, getRunningHandleIds, extractFirstUserText, warmHandleFirstMessages } from "./handle-store.ts";

// Relay (agent-to-agent)
export { relayToSession, type RelayResult } from "./relay.ts";

// TUI bridge registry (session file → socket-ownership detection)

// Host-native adapter (wraps AgentSessionWrapper from rpc-manager)
export { createLocalHandle } from "./local.ts";

// Wrapper-compatible adapter (lets existing /api/agent/* routes drive handles)
export { HandleSessionAdapter, handleModelToClient, type WrappedSessionLike } from "./handle-adapter.ts";

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { BROWSER_ENV_KEYS } from "@aiti-ai/ext-shared/browser-env";
import { explicitSessionBrowserEnvironment, relocateSessionBrowserValues } from "../session-browser.ts";
import { getProvider, findProvidersForAgent, listProviders, DEFAULT_PROVIDER_TYPE, type SessionProvider, type SessionCapabilityGate } from "./providers.ts";
import type { CreateSessionOptions, QueueSeedEntry } from "./providers.ts";
import { loadQueue } from "../queue-store.ts";
import { BridgeOccupiedError } from "./types.ts";
import type { SessionCapabilities, SessionHandle } from "./types.ts";
import { getHandle as lookupHandle, putHandle, putHandleAt, listAllHandles } from "./handle-store.ts";
import { HandleSessionAdapter, type WrappedSessionLike } from "./handle-adapter.ts";
import { findBridgeSessionFileById, findSessionPathById, invalidateSessionListCache, readSessionHeader, resolveSessionPath } from "../session-reader.ts"; // relative path + explicit extension: jiti does not resolve the @/ alias, and ESM requires extensions
import { describeDetachSupport, getAgentStarters, getDetachedPreference, getWrapperStarter, nativeSessionId, selectStarter } from "../agent-starter/index.ts";
import type { DetachSupportInfo } from "../agent-starter/index.ts";
import type { ChildProcess } from "node:child_process";
import { ensurePlaceholder, rebindPlaceholder, aliasPlaceholder, autoNamePlaceholder, getPlaceholder, isProvisionalExtSid, placeholderByUuid } from "./placeholder.ts";
import { canonicalCompositeId } from "./hosting-core.ts";

function listProviderNames(): string[] {
  return listProviders().map((p) => p.type);
}

/** Provider info for UI pickers / discovery endpoints. */
export type ProviderInfo = {
  type: string;
  label: string;
  /** Backend opted in to detachable hosting (agent outlives a pi-web restart). */
  detachable?: boolean;
  /** External agent key this backend can drive (all-sessions join key), if any. */
  agentKey?: string;
  maxCapabilities: SessionCapabilities;
  /** Capabilities gated behind a probe/feature (documentation only; see SessionProvider). */
  capabilityGates?: readonly SessionCapabilityGate[];
  /** false = dependency (CLI) missing at scan time — entry renders greyed out. */
  available?: boolean;
  /** Install command / download URL shown for unavailable entries. */
  installHint?: string;
};

export function listProviderInfos(): ProviderInfo[] {
  return listProviders()
    .map((p) => ({
      type: p.type,
      label: p.label,
      ...(p.agentKey ? { agentKey: p.agentKey } : {}),
      ...(p.detachable === true ? { detachable: true } : {}),
      maxCapabilities: p.maxCapabilities,
      ...(p.capabilityGates?.length ? { capabilityGates: p.capabilityGates } : {}),
      ...(p.available === false ? { available: false } : {}),
      ...(p.available === false && p.installHint ? { installHint: p.installHint } : {}),
    }))
    // Picker order: installed backends first, unavailable ones after; the sort is
    // stable, so each group keeps the provider order.
    .sort((a, b) => Number(a.available === false) - Number(b.available === false));
}

/**
 * Split an all-sessions composite id ("claude:<uuid>") into its parts.
 * Plain ids are host-native pi sessions (agent "pi"). Same convention as
 * session-manager's lib/agents/types.ts splitExtId — keep both in sync.
 *
 * A client that round-trips a composite id through another layer prefixes the
 * agent again ("qodercn:qodercn:<uuid>"); the repeated prefix is never part of
 * a native session id, and passing it to session/load makes the CLI reject the
 * session and leaves provider processes orphaned.
 */
export function splitHandleId(id: string): { agent: string; sid: string } {
  const canonical = canonicalCompositeId(id);
  const i = canonical.indexOf(":");
  if (i <= 0) return { agent: "pi", sid: canonical };
  return { agent: canonical.slice(0, i), sid: canonical.slice(i + 1) };
}

/**
 * Host markers every agent process must inherit.
 *
 * Port discovery (service-tunnels) attributes a listening socket to this pi-web
 * instance either through the process tree or through the marker in
 * `/proc/<pid>/environ`. A detached agent leaves the process tree, so the marker
 * is the only remaining link — and agent backends build a curated env (account
 * isolation), which drops it. Re-adding it at the DI seam keeps discovery
 * working for BOTH strategies (it is an opaque id, never a credential).
 */
const HOST_MARKER_ENVS = ["SERVICE_TUNNELS_MARKER", "PI_WEB_CHILD_MARKER"] as const;

function withHostMarkers<T extends { env?: Record<string, string | undefined> }>(options: T): T {
  if (!options.env) return options; // no env override → the child inherits process.env
  const env = { ...options.env };
  let changed = false;
  for (const name of HOST_MARKER_ENVS) {
    const value = process.env[name];
    if (value && env[name] === undefined) {
      env[name] = value;
      changed = true;
    }
  }
  return changed ? { ...options, env } : options;
}

/**
 * Attach the core's chosen agent-process strategy to the createSession options
 * (the DI seam). Providers never import the factory; they call
 * `options.agentStarter.spawn(...)` when present and fall back to their own
 * child_process.spawn when absent (older hosts).
 *
 * Selection is per session and made HERE — never inside a provider:
 *   PI_WEB_AGENT_DETACH=0                   → direct for everyone
 *   provider.detachable === false           → direct (node IPC / non-pipe stdio)
 *   createSession({ detach: false })        → direct for this session
 *   otherwise                               → the wrapper strategy when available
 */
function pickBrowserEnv(source: Record<string, string> | undefined): Record<string, string> | null {
  if (!source) return null;
  const out: Record<string, string> = {};
  for (const key of BROWSER_ENV_KEYS) {
    if (typeof source[key] === "string") out[key] = source[key];
  }
  return Object.keys(out).length ? out : null;
}

async function withAgentStarter(
  provider: SessionProvider | undefined,
  options: CreateSessionOptions,
): Promise<CreateSessionOptions> {
  if (options.agentStarter) return options;
  try {
    const starters = await getAgentStarters();
    const starter = selectStarter(starters, {
      detach: options.detach,
      providerDetachable: provider?.detachable,
    });
    // Tag the spawn with the owning provider so a reattach after a restart can
    // address exactly the provider that started the process (agentKey alone is
    // ambiguous: several backends can drive "pi").
    const owner = provider?.type;
    const stagedBrowser = pickBrowserEnv(options.sessionEnv);
    const tagged = {
      kind: starter.kind,
      spawn: async (command: string, args: string[], spawnOptions?: Record<string, unknown>) => {
        // Per-session browser binding (host settings file) + new-session staged choice.
        // Providers that use the agent-starter get the browser env here, including
        // external CLIs; provider env (global default + user spawn.env) is the base.
        const sid = String((spawnOptions as { sessionId?: unknown } | undefined)?.sessionId ?? options.sessionId ?? "").trim();
        let liveBrowser: Record<string, string> | null = null;
        if (sid) {
          try { liveBrowser = explicitSessionBrowserEnvironment(getAgentDir(), sid); } catch { /* best effort */ }
        }
        const overlay = { ...(stagedBrowser ?? {}), ...(liveBrowser ?? {}) };
        const base = { ...(spawnOptions ?? {}) } as { env?: Record<string, string | undefined> };
        if (Object.keys(overlay).length) {
          const env: Record<string, string | undefined> = { ...(base.env ?? process.env) };
          for (const [key, value] of Object.entries(overlay)) {
            if (value === "") delete env[key];
            else env[key] = value;
          }
          base.env = env;
        }
        return starter.spawn(command, args, {
          ...withHostMarkers(base),
          ...(owner ? { owner } : {}),
        });
      },
    };
    return { ...options, agentStarter: tagged };
  } catch (err) {
    // Never block session creation on a starter probe failure — the provider's
    // own spawn path stays the historical behavior.
    console.warn(`[session] agent-starter unavailable: ${err instanceof Error ? err.message : String(err)}`);
    return options;
  }
}

/**
 * Outcome of the detached-recovery probe.
 *
 *   none      nothing to recover (no registry entry / wrapper gone) → callers
 *             continue with the historical paths
 *   attached  the live agent process is now driven by this handle
 *   blocked   a wrapper holds the session but no provider could adopt it —
 *             callers must FAIL (single-writer rule: a second agent on the same
 *             session file would double-write it)
 */
type DetachedRecovery =
  | { status: "none" }
  | { status: "attached"; handle: SessionHandle }
  | { status: "blocked"; reason: string };

/**
 * Follow a backend that only learns its native session id after start (omp,
 * codebuddy …): the wrapper registry entry is re-keyed so a later recovery can
 * find the still-running process by that id.
 */
function watchBackendRebind(handle: SessionHandle, spawnKey: string): void {
  handle.subscribe((event) => {
    if (event.type !== "session_backend_ready" || typeof event.id !== "string") return;
    const oldId = (event as unknown as { oldId?: unknown }).oldId;
    // An empty oldId means the backend never had an id before the announcement —
    // fall back to the key the session was spawned under.
    const from = typeof oldId === "string" && oldId ? oldId : spawnKey;
    if (!from || from === event.id) return;
    try {
      void relocateSessionBrowserValues(getAgentDir(), [from, spawnKey, nativeSessionId(from)], event.id).catch(() => undefined);
    } catch { /* best effort */ }
    void getWrapperStarter()
      .then((wrapper) => {
        if (!wrapper) return;
        const moved = wrapper.rebind(from, event.id as string);
        if (moved) console.log(`[session] detached registry re-keyed ${from} → ${event.id}`);
      })
      .catch((err) => console.warn(`[session] registry re-key failed: ${err instanceof Error ? err.message : String(err)}`));
  });
}

/**
 * Reattach to a session whose agent process is hosted by a detached wrapper
 * (it outlived a pi-web restart / extension reload).
 *
 * The registry entry names the agent family, so the provider that can drive it
 * is found by agentKey; the child process facade replays the wrapper's journal
 * before any new traffic, so the handle rebuilds the live stream.
 */
// Single-flight for detached (wrapper) attaches: concurrent resolutions of the
// same session (two tabs, POST racing GET, lease + command) would each call
// wrapper.attach — the wrapper supersedes the first client, leaving a zombie
// facade mid-stream whose frames die silently (2026-11-22 steer-loss
// forensics). Share one in-flight attach per native session id. globalThis:
// same dev/HMR rationale as __sessionProviders.
declare global {

  var __detachedAttachInFlight: Map<string, Promise<DetachedRecovery>> | undefined;
}

function attachDetachedInFlightMap(): Map<string, Promise<DetachedRecovery>> {
  if (!globalThis.__detachedAttachInFlight) globalThis.__detachedAttachInFlight = new Map();
  return globalThis.__detachedAttachInFlight;
}

/**
 * Image-bearing entries of the session's durable queue mirror, shaped as the seed
 * a reattached backend receives (attached.queueSeed). Only entries with payloads
 * are worth seeding: the child reports its own text, the images are what the
 * clear+re-inject round-trip cannot recover. Entries without images stay out so
 * the seed never competes with the child's authoritative text lists.
 */
function queueSeedFor(sessionFile: string | undefined): QueueSeedEntry[] | undefined {
  if (!sessionFile) return undefined;
  try {
    const entries: QueueSeedEntry[] = [];
    for (const entry of loadQueue(sessionFile)) {
      if (entry.kind === "composer" || !entry.images?.length) continue;
      entries.push({ kind: entry.kind, text: entry.text, images: entry.images });
    }
    return entries.length > 0 ? entries : undefined;
  } catch {
    return undefined;
  }
}


/**
 * Reuse an alive handle already attached to a detached wrapper.
 *
 * `attachDetachedSessionOnce` only dedupes concurrent flights; once one attach
 * has settled, any later attach door (a second openExternalSession call, a
 * hosting probe, another read route) reached `wrapper.attach` again. The
 * wrapper serves MANY clients, so every attach spawned a second handle on the
 * same agent: events synthesized by the handle that issued a prompt never
 * reached the handle whose listener fed the page's SSE stream (messages
 * appeared as live chunks and vanished at turn end until a reopen), and an
 * adopted duplicate reported itself session-ready before the freshly spawned
 * CLI had finished session/load, so prompts were answered "Session not found".
 * One native session has exactly one handle per pi-web process.
 */
function findAliveHandleForNativeId(nativeId: string): SessionHandle | undefined {
  if (!nativeId) return undefined;
  const suffix = `:${nativeId}`;
  for (const [, handle] of listAllHandles()) {
    if (!handle.alive()) continue;
    const id = handle.id ?? "";
    if (id === nativeId || id.endsWith(suffix)) return handle;
  }
  return undefined;
}

function attachDetachedSessionOnce(
  sessionId: string,
  sessionFile?: string,
): Promise<DetachedRecovery> {
  const map = attachDetachedInFlightMap();
  // Dedupe by native id: "zcode:sess_x" and "sess_x" are the same hosted process, and
  // callers race in with different spellings. Two parallel flights would each attach the
  // wrapper (the second supersedes the first's connection) and the loser handle dies
  // mid-handshake — one flight per native session, always.
  const dedupeKey = nativeSessionId(sessionId);
  const inflight = map.get(dedupeKey);
  if (inflight) return inflight;
  const attempt = attachDetachedSession(sessionId, sessionFile).finally(() => {
    map.delete(dedupeKey);
  });
  map.set(dedupeKey, attempt);
  return attempt;
}

async function attachDetachedSession(
  sessionId: string,
  sessionFile?: string,
): Promise<DetachedRecovery> {
  if (!sessionId) return { status: "none" };
  const wrapper = await getWrapperStarter();
  if (!wrapper) return { status: "none" };
  // THE id-contract boundary for detached adoption: providers receive the BARE native
  // id, no matter which spelling the caller was addressed by (bare / composite /
  // double-prefixed round-trip). The registry normalizes internally, but a composite
  // leaking into createSession made the zcode revival build a double-prefixed handle
  // id and skip its history seed entirely (2026-11-30 blank-history incident).
  const nativeId = nativeSessionId(sessionId);
  const entry = wrapper.describe(nativeId);
  if (!entry) return { status: "none" };
  // This process already drives the wrapper through a live handle: reusing it is the
  // same single-client contract as the bridge path below. Attaching again would add a
  // second handle on the shared wrapper (see findAliveHandleForNativeId).
  const existingHandle = findAliveHandleForNativeId(nativeId);
  if (existingHandle) return { status: "attached", handle: existingHandle };
  if (!(await wrapper.holds(nativeId))) return { status: "none" };
  // Exact provider first (the one that spawned the process), then other
  // providers that opted into detachable hosting. A backend that ignores
  // `attached` would spawn a SECOND agent on the same session file — never
  // offer the session to it.
  const candidates: SessionProvider[] = [];
  const owner = entry.providerType ? getProvider(entry.providerType) : undefined;
  if (owner && owner.detachable === true) candidates.push(owner);
  for (const provider of findProvidersForAgent(entry.agentKey)) {
    if (provider.detachable === true && !candidates.includes(provider)) candidates.push(provider);
  }
  if (candidates.length === 0) {
    return {
      status: "blocked",
      reason: `session is hosted by a detached ${entry.agentKey} agent, but no installed backend can drive "${entry.agentKey}"`,
    };
  }

  let child: ChildProcess | undefined;
  try {
    child = await wrapper.attach(nativeId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // The wrapper may have exited between the probe and the attach → the file
    // resume path is correct after all.
    if (!(await wrapper.holds(nativeId))) return { status: "none" };
    return { status: "blocked", reason: `detached attach failed: ${message}` };
  }
  let lastError: unknown;
  // The live process still holds its queue, but the reattached handle's mirror
  // restarts empty and warm-up rebuilds it by clear+re-inject (the RPC clear
  // reports text only). Hand the durable sidecar's payloads along or the queued
  // attachments are destroyed by the very step that restores the queue.
  // Every attach door (prompt POST, attach route, external open) may know only
  // the id, and the single-flight below shares one attempt: resolve the file
  // here so the seed never depends on which caller started the flight.
  const queueFile = sessionFile ?? (await findSessionPathById(nativeId).catch(() => null)) ?? undefined;
  const queueSeed = queueSeedFor(queueFile);
  for (const provider of candidates) {
    try {
      const handle = await provider.createSession({
        ...(sessionFile ? { sessionFile } : {}),
        sessionId: nativeId,
        ...(entry.cwd ? { cwd: entry.cwd } : {}),
        attached: {
          child,
          sessionId: nativeId,
          agentKey: entry.agentKey,
          ...(entry.cwd ? { cwd: entry.cwd } : {}),
          ...(queueSeed ? { queueSeed } : {}),
        },
      });
      // A backend that learns its native id late may announce it right after the
      // adopt (omp): keep the registry entry addressable by that id.
      watchBackendRebind(handle, sessionId);
      return { status: "attached", handle };
    } catch (err) {
      lastError = err;
    }
  }
  // No provider could adopt the process: disconnect and leave the agent hosted
  // by its wrapper (killing it would lose the in-flight turn).
  const facade = child as unknown as { release?: () => void };
  try {
    facade.release?.();
  } catch {
    /* already gone */
  }
  return {
    status: "blocked",
    reason: `no backend could adopt the detached ${entry.agentKey} session: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  };
}

/**
 * Open a LIVE session for an all-sessions historical row (attach-from-history).
 *
 * Given a composite id like "claude:<sid>", resolves providers whose agentKey
 * matches the agent and creates a driving handle for the native session.
 * Browse old external sessions in All Sessions → open one → keep working in it
 * through pi-web. Returns undefined when no provider can drive that agent
 * (UI falls back to read-only viewer / import-to-pi flow).
 */
export async function openExternalSession(
  compositeId: string,
  options: Omit<CreateSessionOptions, "sessionFile"> & { sessionId?: string; /** Placeholder-file display name (the real title, passed when taking over from All Sessions) */ name?: string } = {},
): Promise<SessionHandle | undefined> {
  const requestedId = canonicalCompositeId(compositeId);
  compositeId = requestedId;
  const { agent, sid: parsedSid } = splitHandleId(compositeId);
  let sid = parsedSid;
  // Callers that echo the requested composite id back as sessionId hand over the
  // repeated agent prefix too; providers must only ever see the bare native id.
  if (options.sessionId) {
    const repeated = `${agent}:`;
    let next = options.sessionId;
    while (next.startsWith(repeated)) next = next.slice(repeated.length);
    if (next !== options.sessionId) options = { ...options, sessionId: next };
  }
  // Per-session browser binding (host settings; explicit staged choice wins).
  try {
    const browserEnv = explicitSessionBrowserEnvironment(getAgentDir(), options.sessionId ?? sid ?? compositeId);
    if (browserEnv) options = { ...options, sessionEnv: { ...browserEnv, ...(options.sessionEnv ?? {}) } };
  } catch { /* best effort */ }
  // Resume-without-cwd recovery (composite-id URL restore after a host restart): the
  // caller only knows the session id — the workspace lives in the session file header.
  // Resolve it once so backend children spawn in the session's real workspace instead
  // of the host process's cwd (pi buckets session files per project dir — spawning in
  // the wrong cwd makes --session-id resume miss and create a blank same-id session).
  if (!options.cwd && sid) {
    try {
      const { findSessionHeaderById } = await import("../session-reader.ts");
      const header = await findSessionHeaderById(sid);
      if (header?.cwd) options = { ...options, cwd: header.cwd };
    } catch { /* best-effort: providers fall back to their own workspace resolution */ }
  }
  // A handle already alive in this process owns the backend session (any spelling of
  // the id): reuse it instead of attaching the wrapper a second time.
  if (sid) {
    const aliveExisting = findAliveHandleForNativeId(sid);
    if (aliveExisting) {
      putHandleAt(compositeId, aliveExisting);
      return aliveExisting;
    }
  }
  // Detached recovery first: a wrapper-hosted agent outlived the old instance, so
  // reopening the session must attach to it instead of spawning a second agent.
  const recovery = await attachDetachedSessionOnce(sid);
  if (recovery.status === "blocked") {
    throw new BridgeOccupiedError(compositeId, recovery.reason);
  }
  if (recovery.status === "attached") {
    const revived = recovery.handle;
    putHandle(revived);
    if (requestedId !== revived.id) putHandleAt(requestedId, revived);
    // Same placeholder wiring as the from-scratch path below (external agents only).
    const anchorProvider = findProvidersForAgent(agent).find((p) => p.agentKey || p.externalAnchor);
    if (anchorProvider) {
      wireExternalPlaceholder(revived, {
        resume: true,
        cwd: options.cwd,
        name: options.name,
        agentKey: anchorProvider.agentKey,
        externalAnchor: anchorProvider.externalAnchor === true,
      });
    }
    return revived;
  }
  // new- placeholder revival guard (observed 2026-09-07): after the handle store is
  // emptied (extension reload/restart), an unmigrated ?session=agent:new-… URL in the
  // browser would hit the fallback branch below and re-instantiate the placeholder id
  // as a brand-new session — duplicate rows for the same session (placeholder row +
  // ephemeral row), and further messages fork a second backend session (history split).
  // A rebound placeholder id keeps an alias in the registry → open the real session
  // instead; no alias (an ephemeral session that never sent a first message, with no
  // content to reuse) → refuse and fall back to the historical behavior (404).
  if (isProvisionalExtSid(sid)) {
    const alias = getPlaceholder(compositeId);
    if (!alias || alias.extId === compositeId) return undefined;
    compositeId = canonicalCompositeId(alias.extId);
    sid = splitHandleId(compositeId).sid;
    options = { ...options, sessionId: sid }; // the caller-supplied placeholder sid is voided
  }
  // An alive handle already exists for this backend session (opened through any of
  // its doors: placeholder uuid / composite id / old placeholder alias) — reuse it
  // rather than rebuild: putHandle's overwrite semantics would dispose the previous
  // one, and the two doors would kill each other.
  // Extracted so the wrapper launch-race recovery below can re-run the same
  // reuse pass after the winning open has registered its handle.
  const reuseAliveHandle = (): SessionHandle | undefined => {
    for (const [key, existing] of listAllHandles()) {
      if (!existing.alive() || existing.id !== compositeId) continue;
      if (key !== compositeId) putHandleAt(compositeId, existing);
      if (requestedId !== compositeId) putHandleAt(requestedId, existing);
      return existing;
    }
    return undefined;
  };
  const reused = reuseAliveHandle();
  if (reused) return reused;
  const candidates = findProvidersForAgent(agent);
  if (candidates.length === 0) return undefined;
  // A hosting switch may have persisted "direct subprocess" for this external
  // agent; otherwise the provider default (wrapper when detachable) applies.
  const hostingPref = getDetachedPreference(sid);
  const prefDetach = hostingPref ? hostingPref.mode !== "subprocess" : undefined;
  let lastError: unknown;
  for (const provider of candidates) {
    try {
      const handle = await provider.createSession(
        await withAgentStarter(provider, {
          ...options,
          sessionId: options.sessionId ?? sid,
          ...(options.detach === undefined && prefDetach !== undefined ? { detach: prefDetach } : {}),
        }),
      );
      putHandle(handle);
      // Placeholder-alias revival path: the handle is stored under the real composite
      // id and double-registered under the requested id (old placeholder key), so
      // later GET/POST/SSE on /api/agent/<oldId> and /api/sessions/<oldId> hit the
      // table directly.
      if (requestedId !== handle.id) putHandleAt(requestedId, handle);
      // Takeover/restore paths also write a placeholder (resume semantics, extId
      // known): ⚡ taking over a history row, ?session= restore, and composite-id GET
      // all converge here.
      if (provider.agentKey || provider.externalAnchor) {
        wireExternalPlaceholder(handle, {
          resume: true,
          cwd: options.cwd,
          name: options.name,
          agentKey: provider.agentKey,
          externalAnchor: provider.externalAnchor === true,
        });
      }
      return handle;
    } catch (e) {
      lastError = e;
      // Wrapper launch race (2026-11-23): a parallel cold-open of the same session
      // loses the wrapper spawn flight and lands here just after the winner's
      // createSession returned — the loser's 404 then silently degraded the UI to
      // the read-only viewer. Give the winner's putHandle a beat and reuse its
      // handle; if it never registered (crashed mid-flight), one recovery attach
      // adopts the wrapper process it left behind. Neither applies → keep the
      // original error and stop trying other providers (they would hit the same
      // already-hosted wrapper).
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes("(launch in flight)")) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        const raced = reuseAliveHandle();
        if (raced) return raced;
        const retry = await attachDetachedSessionOnce(sid);
        if (retry.status === "attached") {
          const revived = retry.handle;
          putHandle(revived);
          if (requestedId !== revived.id) putHandleAt(requestedId, revived);
          const anchorProvider = findProvidersForAgent(agent).find((p) => p.agentKey || p.externalAnchor);
          if (anchorProvider) {
            wireExternalPlaceholder(revived, {
              resume: true,
              cwd: options.cwd,
              name: options.name,
              agentKey: anchorProvider.agentKey,
              externalAnchor: anchorProvider.externalAnchor === true,
            });
          }
          return revived;
        }
        break;
      }
    }
  }
  throw lastError ?? new Error(`No provider could open ${compositeId}`);
}

/**
 * Stop a wrapper-hosted session (delete path for placeholder/external rows, which
 * bypass the shared cascade engine). Returns false when nothing was hosted.
 */
export async function stopDetachedSession(sessionId: string): Promise<boolean> {
  if (!sessionId) return false;
  const wrapper = await getWrapperStarter().catch(() => undefined);
  if (!wrapper) return false;
  if (!wrapper.describe(sessionId)) return false;
  return wrapper.kill(sessionId).catch(() => false);
}

/** Detach availability for UI surfaces (new-session toggle, greying). */
export async function detachSupport(): Promise<DetachSupportInfo> {
  return describeDetachSupport();
}

/**
 * Re-host a cold session that carries a survive-restart preference marker.
 *
 * The marker is written when the user explicitly starts the session detached
 * ("Start · survive restarts"); when that wrapper later exits, the next open
 * re-hosts detached instead of silently downgrading to a plain local child.
 * Uses the provider recorded on the marker, falling back to any detachable
 * provider of the "pi" family. Throws when the spawn fails — callers degrade
 * to their local path (never block opening the session).
 */
export async function openDetachedPreferred(
  sessionId: string,
  sessionFile: string,
): Promise<SessionHandle | undefined> {
  const pref = getDetachedPreference(sessionId);
  const provider =
    (pref?.providerType ? getProvider(pref.providerType) : undefined) ??
    findProvidersForAgent("pi").find((p) => p.detachable === true);
  if (!provider) return undefined;
  return createSessionHandle({
    providerType: provider.type,
    sessionId,
    sessionFile,
    ...(pref?.cwd ? { cwd: pref.cwd } : {}),
    detach: true,
  });
}

/** Does this cold session prefer survive-restart hosting (preference marker present)? */
export function prefersDetached(sessionId: string): boolean {
  const pref = getDetachedPreference(sessionId);
  return !!pref && pref.mode !== "subprocess";
}

/**
 * After the bridge claims a session, shut down an unexpected local wrapper for the
 * same session (single-writer recovery).
 *
 * Background (reproduced 2026-08-30): when the TUI bridge registers later than the
 * web app's first open (opening the session seconds after `pi -c` starts, or a
 * browser SSE reconnect landing in the TUI restart gap), the SSE/prompt routes
 * start a local runtime first via startRpcSession during the registry-miss window.
 * The bridge then finishes registering → split-brain: POST goes to the bridge
 * (attach preferred) while GET/SSE still favor the local twin — users see "first
 * connect fails, switching away and back fixes it". Attaching successfully shuts
 * the twin down; the next poll self-heals.
 */
async function shutdownStrayLocalRuntime(sessionId: string, sessionFile: string): Promise<void> {
  try {
    const { getRpcSession } = await import("../rpc-manager.ts");
    for (const key of new Set([sessionId, sessionFile])) {
      const twin = getRpcSession(key);
      if (twin?.isAlive()) {
        console.warn(`[session] bridge claimed "${sessionFile}" — shutting down stray local runtime (race-window twin)`);
        await twin.shutdown().catch(() => {});
      }
    }
  } catch { /* rpc-manager unavailable (heavily trimmed environments) — skip the cleanup */ }
}

/** Options for {@link attachIfBridged}. */
export type AttachIfBridgedOptions = {
  /**
   * false = read-only attach: reuse live handles, adopt live detached wrappers and
   * providers that can only CONNECT to an already-running process (`attachOnly`),
   * but never let a provider create/spawn one. Default true (write paths).
   */
  create?: boolean;
};

/**
 * When a session file is owned by a running TUI bridge, lazily create an attach
 * handle and store it (key = file path). Ownership is negotiated through
 * provider.ownsFile — the registry format belongs to the extension; the core
 * knows nothing about it.
 *
 * Semantics (single-writer invariant, read vs create): see AttachIfBridgedOptions.
 *   - no claim           → undefined (caller takes the local path)
 *   - claimed + attached → adapter
 *   - claimed + failed   → BridgeOccupiedError (refuse local open, never fork silently)
 *
 * Concurrent callers for the SAME session join one in-flight attach (see the
 * inflight map below) instead of each opening their own wrapper client.
 */
export async function attachIfBridged(
  sessionFile: string,
  options: AttachIfBridgedOptions = {},
): Promise<WrappedSessionLike | undefined> {
  // Read paths (session open / history replay) must not pull an agent process up:
  // a provider without `attachOnly` can only satisfy createSession by spawning.
  const create = options.create !== false;
  // Reuse an already-attached handle — otherwise creating a new connection per
  // request would dispose the old handle currently watched by SSE (putHandle's
  // overwrite semantics). A wrapper serves ONE client: re-attaching on every
  // read superseded the existing handle and made detached sessions flicker
  // (messages appear, then state/reset empties the view).
  const existingHandle = lookupHandle(sessionFile);
  if (existingHandle?.alive()) return new HandleSessionAdapter(existingHandle, sessionFile);
  const uuidFromFile = sessionFile.match(/_([0-9a-f-]{36})\.jsonl$/)?.[1];
  const existingByUuid = uuidFromFile ? findAliveHandleById(uuidFromFile) : undefined;
  if (existingByUuid) return new HandleSessionAdapter(existingByUuid, sessionFile);

  // Concurrent-view dedupe: opening a session fires several parallel requests
  // (GET /api/sessions/[id], /state, /context, meta fallback …) and each one
  // used to run its own attach here. A wrapper serves a SINGLE client — every
  // new attach supersedes the previous connection, so the loser fails mid-
  // adoption ("process exited (signal)") and surfaces as a spurious 409
  // ("bridge unreachable") exactly on first view after a restart/reload/handle
  // eviction. Joining one flight makes the race a no-op: one attach, everyone
  // gets the same adapter. Same pattern as startRpcSession's locks.
  // The dedupe key carries the create/attach mode: a read-only caller must never
  // join a write flight (it would get a freshly spawned process) and vice versa.
  const flightKey = `${create ? "create" : "attach"}:${sessionFile}`;
  const inflight = attachInflight().get(flightKey);
  if (inflight) return inflight;
  const flight = attachIfBridgedUncached(sessionFile, { create });
  attachInflight().set(flightKey, flight);
  // Bound the whole flight. An attach that hangs forever (a lost-wakeup race in
  // a backend connect, a provider probe wedged) used to stick in the in-flight
  // map: every later caller of this session joined the same never-settling
  // promise, and the instance's session/agent state routes wedged with it.
  // On timeout the flight degrades to undefined (every caller already treats
  // that as "no live handle — fall through to the disk view") and logs the
  // call site; the underlying operation keeps running and, when it lands, the
  // alive-handle lookup picks it up on a later request.
  const attachTimeoutMs = create ? 60_000 : 15_000;
  const __callSite = new Error("attach-call-site").stack;
  // A settled flight must not be reported as timed out. The timer below used to
  // fire once after EVERY attach — success path included — logging a live
  // session as "timeout, serving the disk view" hundreds of times an hour
  // (prod: ~1.8k/24h, >50% of its journal volume). Clearing the timer when the
  // race settles closes that path: the finally microtask always precedes the
  // timer's macrotask, so only a genuinely pending flight can reach the log.
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  const bounded = Promise.race([
    flight,
    new Promise<undefined>((resolve) => {
      timeoutTimer = setTimeout(() => {
        console.error(
          `[pi-web] attach timeout: flight ${flightKey} pending >${attachTimeoutMs}ms (create=${create}) — serving the disk view\ncallstack:\n${__callSite}`,
        );
        resolve(undefined);
      }, attachTimeoutMs);
    }),
  ]);
  bounded.finally(() => {
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
    // Only clear while this flight is still the registered one (a newer flight
    // must not be dropped by a late settler).
    if (attachInflight().get(flightKey) === flight) attachInflight().delete(flightKey);
  }).catch(() => {});
  return bounded;
}

declare global {
  var __attachIfBridgedInflight: Map<string, Promise<WrappedSessionLike | undefined>> | undefined;
}

function attachInflight(): Map<string, Promise<WrappedSessionLike | undefined>> {
  if (!globalThis.__attachIfBridgedInflight) globalThis.__attachIfBridgedInflight = new Map();
  return globalThis.__attachIfBridgedInflight;
}

/** The actual attach body, guarded by attachIfBridged's in-flight dedupe. */
async function attachIfBridgedUncached(
  sessionFile: string,
  options: { create: boolean },
): Promise<WrappedSessionLike | undefined> {
  // Detached recovery (core-internal, before any provider probe): a session whose
  // agent is hosted by a wrapper is attached by uuid, and the wrapper's journal
  // replay rebuilds the stream — no extension registry (ownsFile) involved.
  const detachedUuid = sessionFile.match(/_([0-9a-f-]{36})\.jsonl$/)?.[1];
  if (detachedUuid) {
    // Reuse first (2026-11-22 queue-echo regression): a wrapper serves a SINGLE client —
    // every fresh attach supersedes the previous connection, killing the live handle
    // the open SSE stream is subscribed to (queue_update frames died with it; the
    // queue panel only recovered after a full page reload). The file-path reuse below
    // never hits spawn handles (they are keyed by uuid only), so check the uuid key
    // here: an alive handle already attached to this wrapper IS the current client.
    const existingByUuid = lookupHandle(detachedUuid);
    if (existingByUuid?.alive()) return new HandleSessionAdapter(existingByUuid, sessionFile);
    const recovery = await attachDetachedSessionOnce(detachedUuid, sessionFile);
    if (recovery.status === "blocked") {
      // Fail loud: the agent is alive elsewhere, opening locally would double-write.
      throw new BridgeOccupiedError(sessionFile, recovery.reason);
    }
    if (recovery.status === "attached") {
      const revived = recovery.handle;
      putHandle(revived);
      // File-path key only for bridge-held (attach) handles: their file is written by the
      // TUI bridge, so file-keyed lookups must reuse the live attachment. Detachable spawn
      // handles (pi spawn, file-backed) must NOT take the file key — it would shadow the
      // local file read in the state/context routes (attachIfBridged reuse) and degrade
      // them to handle projections: synthesized ext-N entry ids (pi fork/edit-from-here
      // needs the real pi entry ids) and a state shape without capabilities.
      if (revived.source === "aiti-attach-agent/attach") putHandleAt(sessionFile, revived);
      return new HandleSessionAdapter(revived, sessionFile);
    }
  }

  const candidates = listProviders().filter((p) => p.ownsFile);
  for (const provider of candidates) {
    let claimed = false;
    try {
      claimed = await provider.ownsFile!(sessionFile);
    } catch (e) {
      console.error(`[session] ${provider.type}.ownsFile failed:`, e instanceof Error ? e.message : e);
      continue;
    }
    if (!claimed) continue;
    // Read-only attach: a provider that may spawn has no way to serve this file
    // without starting a process. Skip it — the caller reads the JSONL from disk
    // (same history/model; a live session still reuses its handle above).
    if (!options.create && provider.attachOnly !== true) continue;
    try {
      // The attach handle's id must be the public session uuid (not the file path) —
      // /api/agent/[id]'s resolveAnySession(id) looks up the handle store by id; a
      // mismatched id makes GET/SSE all 404 and the frontend chat window never sees
      // live state. Double-key registration: uuid (authoritative) + file path
      // (compat with the existing lookupHandle(sessionFile) reuse semantics).
      // Nested subagent files (…/<parent>/<child>/run-N/session.jsonl) carry no uuid in
      // the name: keying the handle by the path hid it from every uuid lookup and left
      // its cwd empty (the workspace-identity poisoning documented in
      // app/api/sessions/[id]/route.ts). The header holds both, and reading it is a
      // bounded first-line read.
      let header: ReturnType<typeof readSessionHeader> = null;
      try { header = readSessionHeader(sessionFile); } catch { /* unreadable/missing header: keep the filename fallback */ }
      const sessionUuid = sessionFile.match(/_([0-9a-f-]{36})\.jsonl$/)?.[1] ?? header?.id ?? sessionFile;
      const sessionCwd = header?.cwd;
      const handle = await provider.createSession(
        await withAgentStarter(provider, {
          sessionFile,
          sessionId: sessionUuid,
          ...(sessionCwd ? { cwd: sessionCwd } : {}),
        }),
      );
      putHandle(handle);
      if (sessionUuid !== sessionFile) putHandleAt(sessionFile, handle);
      // Single-writer cleanup: the bridge claimed the session → the local twin started
      // in the race window must go (run in the background, don't block the return)
      void shutdownStrayLocalRuntime(sessionUuid, sessionFile);
      return new HandleSessionAdapter(handle, sessionFile);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // Ghost-claim defense: ownsFile claims ownership but createSession itself cannot
      // resolve a bridge socket — the claim has diverged from registry reality (stale
      // module graph/stale state); treat it as unclaimed (local open is safe: in a
      // genuine ownership scenario readBridgeRegistry's pid+socket dual liveness check
      // prunes dead entries first).
      if (/no bridge socket/i.test(msg)) {
        console.warn(`[session] ${provider.type} claimed "${sessionFile}" but resolves no bridge socket — treating claim as stale`);
        continue;
      }
      throw new BridgeOccupiedError(sessionFile, msg);
    }
  }
  return undefined;
}

/**
 * When a session file is owned by a running TUI bridge, lazily create an attach
 * handle and store it (key = file path).
 * Single-writer rule: while the TUI owns the session, the web app never opens the
 * file locally.
 * Returns the adapter, or undefined (callers take the local path when there is no
 * bridge / the socket is unreachable).
 */

/**
 * Resolve a live session by id across BOTH registries: local sessions
 * (rpc-manager) win first, then provider handles wrapped in the
 * wrapper-compatible adapter. Returns undefined when neither has it.
 *
 * /api/agent/[id] and /events use this so the existing chat flow drives any
 * backend without frontend changes.
 */
/** Find an alive handle by plain, native or composite id (detached provider handles may be keyed any of these). */
export function findAliveHandleById(id: string): SessionHandle | undefined {
  if (!id) return undefined;
  // Every spelling a caller may hand over: the raw id, its canonical composite form and
  // the bare native id (a repeated agent prefix must not hide a live process).
  const canonical = canonicalCompositeId(id);
  const wanted = new Set<string>([id, canonical]);
  const colon = canonical.indexOf(":");
  if (colon > 0) wanted.add(canonical.slice(colon + 1));
  for (const candidate of wanted) {
    const direct = lookupHandle(candidate);
    if (direct?.alive()) return direct;
  }
  for (const [key, handle] of listAllHandles()) {
    if (!handle?.alive()) continue;
    for (const candidate of wanted) {
      if (!candidate) continue;
      if (key === candidate || handle.id === candidate) return handle;
      if (key.endsWith(`:${candidate}`) || handle.id.endsWith(`:${candidate}`)) return handle;
    }
  }
  return undefined;
}

export function resolveAnySession(id: string): WrappedSessionLike | undefined {
  // Local registry is consulted by callers first (they import getRpcSession);
  // this helper is the handle-side fallback.
  const handle = findAliveHandleById(id);
  if (!handle) return undefined;
  // Only a real file path can key the queue sidecar (this helper is also reached with
  // composite / bare ids, which write nothing).
  return new HandleSessionAdapter(handle, id.endsWith(".jsonl") ? id : undefined);
}

/**
 * Resolve attach by id (socket first): on handle-store miss, read the bridge
 * registry to reverse-look-up the registry key (= sessionFile, independent of the
 * file having been written) and attach. Empty/unindexed sessions get a live
 * attachment for /api/agent/[id] (GET/SSE) this way; the file is history replay only.
 */
export async function resolveAttachBySessionId(id: string): Promise<WrappedSessionLike | undefined> {
  // File-less backends (omp/codebuddy/…): the session has no pi session file, so
  // the only door is the detached-wrapper registry, keyed by the native id.
  const detached = await resolveDetachedSession(id).catch(() => undefined);
  if (detached) return detached;
  const bridgeFile = await findBridgeSessionFileById(id);
  if (!bridgeFile) return undefined;
  try {
    const bridged = await attachIfBridged(bridgeFile);
    return bridged?.isAlive() ? bridged : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve a session whose agent process is hosted by a detached wrapper, by its
 * native id. This is the reattach door for backends WITHOUT a pi session file
 * (omp, codebuddy, ACP bridges): no file means no `attachIfBridged` uuid and no
 * placeholder row, so the wrapper registry is the only place that knows the
 * process is still alive.
 */
export async function resolveDetachedSession(id: string): Promise<WrappedSessionLike | undefined> {
  if (!id) return undefined;
  // Reuse across every spelling first (raw / canonical / native / suffix match): a live
  // handle for this session means the wrapper is already claimed — re-attaching would
  // supersede its connection (attach war + replay storm) for zero gain.
  const existing = findAliveHandleById(id);
  if (existing?.alive()) return new HandleSessionAdapter(existing);
  // Routes see composite ids ("claude:<sid>") while the registry is keyed by the
  // native id — try every spelling (raw, canonical composite, bare native) before giving up.
  const canonical = canonicalCompositeId(id);
  const native = canonical.includes(":") ? canonical.slice(canonical.indexOf(":") + 1) : canonical;
  const candidates = [...new Set([id, canonical, native].filter(Boolean))];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const existingForCandidate = lookupHandle(candidate);
    if (existingForCandidate?.alive()) return new HandleSessionAdapter(existingForCandidate, candidate);
    const recovery = await attachDetachedSessionOnce(candidate);
    if (recovery.status === "blocked") throw new BridgeOccupiedError(id, recovery.reason);
    if (recovery.status !== "attached") continue;
    putHandle(recovery.handle);
    if (candidate !== id) putHandleAt(id, recovery.handle);
    return recovery.handle.alive() ? new HandleSessionAdapter(recovery.handle) : undefined;
  }
  return undefined;
}

/**
 * Re-open a spawn/attach-owned session through its claiming provider instead of
 * letting the caller fall through to a local-runtime twin. A provider that
 * answers ownsFile() claims single-writer rights on the file: the correct door
 * is createSessionHandle (adopt the live wrapper, or resume a fresh subprocess
 * with the native id) — NEVER startRpcSession, whose in-process twin would
 * accept prompts into a session whose events and replies bypass the chat page
 * entirely (2026-11-22 steer-loss forensics: a reload disposed the handle, a
 * racing access created the twin, and the steer vanished into it).
 */
export async function resolveProviderOwnedSession(
  id: string,
  filePath: string | undefined,
): Promise<WrappedSessionLike | undefined> {
  if (!filePath) return undefined;
  for (const provider of listProviders()) {
    if (typeof provider.ownsFile !== "function") continue;
    let claimed = false;
    try {
      claimed = await provider.ownsFile(filePath);
    } catch {
      /* a probing provider must never block the others */
      continue;
    }
    if (!claimed) continue;
    try {
      const handle = await createSessionHandle({
        providerType: provider.type,
        sessionId: id,
        sessionFile: filePath,
      });
      if (handle?.alive()) return new HandleSessionAdapter(handle, filePath);
    } catch {
      /* this claiming provider could not re-open it — try the next one */
    }
  }
  return undefined;
}

/**
 * Create a session handle through the registry and store it for later lookup.
 * Falls back to the default provider when `providerType` is omitted.
 * Non-default handles are stored in the global handle store; default ("local")
 * sessions stay in rpc-manager's registry.
 *
 * Single-flight per (provider, native id, file): opening a cold session fires
 * several requests at once (get_state, get_commands, prompt, ...), and each one
 * reaching provider.createSession starts its OWN detachable wrapper. Two
 * systemd-run launches for one unit name race: the loser is refused ("unit
 * already loaded") and its failure cleanup unlinks the winner's socket/registry
 * → a live wrapper becomes unreachable while its unit name stays taken, so every
 * reopen fails (2026-11-23 orphan incident). Concurrent callers now share one
 * creation and receive the same handle.
 */
export async function createSessionHandle(
  options: CreateSessionOptions & { providerType?: string },
): Promise<SessionHandle> {
  const type = options.providerType ?? DEFAULT_PROVIDER_TYPE;
  const key = `${type}\u0000${options.sessionId ? `id:${options.sessionId}` : `file:${options.sessionFile ?? ""}`}`;
  const flights = createSessionFlights();
  const inflight = flights.get(key);
  if (inflight) return inflight;
  const flight = createSessionHandleUncached(options, type);
  flights.set(key, flight);
  try {
    return await flight;
  } finally {
    if (flights.get(key) === flight) flights.delete(key);
  }
}

declare global {
  // globalThis: same dev/HMR rationale as __sessionProviders and the attach flight map.
  var __createSessionHandleInFlight: Map<string, Promise<SessionHandle>> | undefined;
}

function createSessionFlights(): Map<string, Promise<SessionHandle>> {
  if (!globalThis.__createSessionHandleInFlight) globalThis.__createSessionHandleInFlight = new Map();
  return globalThis.__createSessionHandleInFlight;
}

/**
 * Providers that resume a pi session JSONL by path: the builtin local runtime and
 * the subprocess backend (`spawn`, registered by aiti-pi-agent). Other backends
 * (ACP and friends) own their storage — handing them a pi file would be wrong.
 */
export function resumesPiSessionFiles(type: string, providerType?: string): boolean {
  return type === DEFAULT_PROVIDER_TYPE || (providerType ?? type) === "spawn";
}

/**
 * Spawn-time path resolution: a caller that only knows the session id must not make
 * the provider guess the project bucket from cwd — the bucket name is a directory
 * encoding detail that has silently disagreed with pi before. Locate the file by id
 * (bounded header scan, cached by callers) and hand it to the provider; a miss keeps
 * the old behaviour (`--session-id`), where the backend has its own fallback.
 */
async function withResolvedSessionFile<T extends CreateSessionOptions>(
  options: T,
  type: string,
  providerType?: string,
): Promise<T> {
  if (options.sessionFile || !options.sessionId) return options;
  if (!resumesPiSessionFiles(type, providerType)) return options;
  const located = await findSessionPathById(options.sessionId).catch(() => null);
  return located ? { ...options, sessionFile: located } : options;
}

async function createSessionHandleUncached(
  options: CreateSessionOptions & { providerType?: string },
  type: string,
): Promise<SessionHandle> {
  const provider = getProvider(type);
  if (!provider) {
    throw new Error(
      `Unknown session provider "${type}". Known providers: ${listProviderNames().join(", ")}` +
        (listProviders().length === 0 ? " (none registered — backend extensions not loaded?)" : ""),
    );
  }
  // Resolve the file once: adoption and spawn must both see it (and the backend
  // must not derive the project bucket from cwd).
  let effective = await withResolvedSessionFile(options, type, provider.type);
  // Per-session browser binding for providers that do not go through agent-starter
  // (e.g. codex spawns a CLI per turn from sessionEnv); explicit staged choice wins.
  if (effective.sessionId) {
    try {
      const browserEnv = explicitSessionBrowserEnvironment(getAgentDir(), effective.sessionId);
      if (browserEnv) effective = { ...effective, sessionEnv: { ...browserEnv, ...(effective.sessionEnv ?? {}) } };
    } catch { /* best effort */ }
  }
  // A detached agent may already host this session (extension reload, recycle,
  // a second door into the same id): adopt it instead of starting a second
  // process on the same session file.
  const detached =
    effective.sessionId && type !== DEFAULT_PROVIDER_TYPE
      ? await attachDetachedSessionOnce(effective.sessionId, effective.sessionFile)
      : ({ status: "none" } as DetachedRecovery);
  if (detached.status === "blocked") {
    throw new BridgeOccupiedError(effective.sessionFile ?? effective.sessionId ?? type, detached.reason);
  }
  const handle =
    detached.status === "attached"
      ? detached.handle
      : await provider.createSession(await withAgentStarter(provider, effective));
  if (type !== DEFAULT_PROVIDER_TYPE) {
    putHandle(handle);
    // A detached wrapper recorded the spawn under the id we asked for; if the
    // backend later reports its real native id, move the registry entry so the
    // session stays recoverable by the id its file carries.
    if (detached.status === "none") watchBackendRebind(handle, options.sessionId ?? handle.id);
    // The backend may only learn its real native id after the first message (e.g.
    // lazy CLI initialization) — listen for session_backend_ready and additionally
    // register the handle under the real composite id; the original key is kept and
    // references already handed out stay valid.
    handle.subscribe((event) => {
      if (event.type === "session_backend_ready" && typeof event.id === "string" && event.id !== handleKeyOf(handle)) {
        putHandleAt(event.id, handle);
      }
    });
    // External agent backends (agentKey = the external agent they can drive): write
    // a pi placeholder file (persistent anchor). attach/spawn drive local pi
    // sessions whose files already exist, so no placeholder is written.
    // uuid-anchored backends (handle id is a plain uuid, e.g. omp) opt in explicitly.
    if (provider.agentKey || provider.externalAnchor) {
      wireExternalPlaceholder(handle, {
        resume: !!options.sessionId,
        cwd: options.cwd,
        agentKey: provider.agentKey,
        externalAnchor: provider.externalAnchor === true,
      });
    }
  }
  return handle;
}

/**
 * Placeholder-file wiring for external handles (lib/session/placeholder.ts).
 *   - resume (extId known and not a new- placeholder): write on creation;
 *   - fresh (new- placeholder key): write only once the session_backend_ready
 *     rebind yields the real id — an empty session that never sent a first
 *     message leaves no orphan placeholder;
 *   - on rebind the placeholder key migrates along (rebindPlaceholder), kept in
 *     sync with putHandleAt double registration.
 *   - Naming priority: explicit caller name (the real title when taking over from
 *     All Sessions) > truncated first user message from the handle (the new-session
 *     rebind-after-first-turn case) > [agent] sid fallback.
 */
async function placeholderNameFor(handle: SessionHandle, explicit?: string): Promise<string | undefined> {
  if (explicit?.trim()) return explicit.trim();
  try {
    const msgs = (await handle.getMessages?.()) ?? [];
    // Two shapes reach this helper: local pi entries ({role, content}) and backend
    // entries ({type:"message", message:{role, content}} — omp/pi-fork normalize).
    const first = msgs.find((m) => {
      const e = m as { role?: unknown; message?: { role?: unknown } };
      return e?.role === "user" || e?.message?.role === "user";
    }) as { content?: unknown; message?: { content?: unknown } } | undefined;
    const c = first?.message?.content ?? first?.content;
    const text = typeof c === "string"
      ? c
      : Array.isArray(c)
        ? ((c as Array<{ type?: unknown; text?: unknown }>).find((b) => b?.type === "text")?.text as string | undefined ?? "")
        : "";
    if (typeof text === "string" && text.trim()) return text.trim().slice(0, 60);
  } catch { /* getMessages missing/failed → fallback name */ }
  return undefined;
}

function wireExternalPlaceholder(
  handle: SessionHandle,
  opts: {
    resume: boolean;
    cwd?: string;
    name?: string;
    /** External agent family (required for uuid-anchored backends). */
    agentKey?: string;
    /** Opt-in: the handle id is a plain uuid generated by the backend (no "<agent>:<sid>"). */
    externalAnchor?: boolean;
  },
): void {
  const initialId = canonicalCompositeId(handle.id);
  const colon = initialId.indexOf(":");
  const composite = colon > 0;
  // Composite ids carry the agent; uuid-anchored backends declare the agent family and
  // keep the durable row identity equal to the handle id (browser URL / handle key).
  if (!composite && !(opts.externalAnchor && opts.agentKey)) return;
  const fallbackAgent = composite ? initialId.slice(0, colon) : String(opts.agentKey);
  const extId = composite ? initialId : `${fallbackAgent}:${handle.id}`;
  const uuid = composite ? undefined : handle.id;
  const provisional = composite && isProvisionalExtSid(initialId.slice(colon + 1));
  const explicitName = opts.name?.trim() || undefined;
  // A backend can learn its real native id only after the handshake and rewrite
  // handle.id in place (session_backend_ready). Resolve the key when writing, not
  // when wiring: anchoring a fresh session under the stale "<agent>:new-…" id
  // leaves getHandleSessionInfos unable to match it (it checks the current handle
  // id), so the anchor row and the live handle row list one session twice — and
  // the row keeps the "[agent] new-…" title.
  const currentExtId = (): string => {
    if (!composite) return extId;
    const current = canonicalCompositeId(handle.id);
    return current.includes(":") ? current : extId;
  };
  const writeNow = (aliasFrom?: string) => {
    void placeholderNameFor(handle)
      .catch(() => undefined)
      .then((firstMessageName) => {
        const writable = currentExtId();
        // A B4 rebind may already have moved this anchor onto the backend's real id
        // (`omp:<native>`): keep writing that key instead of resurrecting a second
        // placeholder under the record uuid (two rows for one session).
        const anchoredExtId = (uuid ? placeholderByUuid(uuid)?.extId : undefined) ?? writable;
        // cwd priority: explicit argument > handle.cwd (the provider resolved the
        // session's original workspace at createSession time; cursor/claude resumes
        // both backfill it) > module-level fallback directory
        const p = ensurePlaceholder({
          extId: anchoredExtId,
          agent: composite ? anchoredExtId.slice(0, anchoredExtId.indexOf(":")) : fallbackAgent,
          ...(uuid ? { uuid } : {}),
          ...(explicitName ? { name: explicitName } : {}),
          ...(opts.cwd || handle.cwd ? { cwd: opts.cwd || handle.cwd } : {}),
        });
        // The first write often precedes the first user message (fresh sessions
        // anchor at session_backend_ready): fill the title in when it exists.
        // autoNamePlaceholder refuses once a specific name is on record.
        if (p && !explicitName && firstMessageName) autoNamePlaceholder(anchoredExtId, firstMessageName);
        // fresh-session rebind (no existing placeholder under the new- key): record
        // the placeholder alias so unmigrated ?session=agent:new-… URLs in browsers
        // still resolve back to this session after the store is emptied
        if (p && aliasFrom && aliasFrom !== anchoredExtId) aliasPlaceholder(aliasFrom, anchoredExtId);
        if (p) invalidateSessionListCache(); // make the next /api/sessions round see the placeholder row immediately
      });
  };
  if (!composite) {
    // uuid-anchored: the backend id is stable (resume is the backend's own business).
    // Write on the first turn so an empty session leaves no orphan row; opening an
    // existing anchor writes immediately (idempotent).
    if (opts.resume) {
      writeNow();
      return;
    }
    let written = false;
    handle.subscribe((event) => {
      if (event.type === "agent_start" || event.type === "session_backend_ready") {
        if (written) return;
        written = true;
        writeNow();
        return;
      }
      // First turn settled: the backend usually exposes the user message only now —
      // patch the display name (ensurePlaceholder renames in place, no extra row).
      if (written && (event.type === "agent_settled" || event.type === "agent_end")) writeNow();
    });
    return;
  }
  if (opts.resume && !provisional) writeNow();
  handle.subscribe((event) => {
    if (event.type === "session_backend_ready" && typeof event.id === "string") {
      const prevEvent = event as unknown as { oldId?: unknown };
      const prevId = typeof prevEvent.oldId === "string" ? prevEvent.oldId : undefined;
      const boundId = canonicalCompositeId(event.id);
      if (prevId && getPlaceholder(prevId)) rebindPlaceholder(prevId, boundId); // rebind + keep the old key as an alias
      else if (getPlaceholder(boundId)) {
        // The anchor already sits under the real id (a resume wrote it): the
        // pre-rebind ?session= URL must still resolve, or opening it later
        // instantiates a second handle for the same session.
        if (prevId && prevId !== boundId) aliasPlaceholder(prevId, boundId);
      } else writeNow(prevId && prevId !== boundId ? prevId : undefined);
      invalidateSessionListCache();
      return;
    }
    // Fresh composite sessions anchor at the rebind, before the first user message
    // exists; patch the title once the first turn settles (same cadence as the
    // uuid-anchored branch) so the row reads as its message, not "[agent] new-…".
    if (!opts.resume && (event.type === "agent_settled" || event.type === "agent_end")) writeNow();
  });
}

/**
 * Placeholder-session resolution: uuid → placeholder file header.extId → real agent
 * backend. Returns undefined for non-placeholder uuids (caller takes the local
 * path, at the cost of one extra header read). The opened handle is
 * double-registered under the placeholder uuid — later synchronous lookups from
 * POST /events hit directly.
 */
export async function resolvePlaceholderSession(id: string): Promise<WrappedSessionLike | undefined> {
  const fp = await resolveSessionPath(id).catch(() => null);
  if (!fp) return undefined;
  const header = readSessionHeader(fp) as unknown as { extId?: string } | null;
  if (!header?.extId || !header.extId.includes(":")) return undefined;
  // Legacy placeholders may carry the repeated agent prefix; normalize so the
  // alias key and child lookup stay canonical.
  const extId = canonicalCompositeId(header.extId);
  const existing = resolveAnySession(id);
  if (existing?.isAlive()) return existing;
  const sid = extId.slice(extId.indexOf(":") + 1);
  const handle = await openExternalSession(extId, { ...(sid ? { sessionId: sid } : {}) }).catch(() => undefined);
  if (!handle?.alive()) return undefined;
  putHandleAt(id, handle);
  return resolveAnySession(id);
}

/**
 * Cold-resume composite external ids (e.g. zcode:sess_x) directly, without relying
 * on the placeholder file. During the window after process restart/extension reload
 * when the handle registry is empty, events/POST routes use this to drive a backend
 * resume directly instead of 404ing. Returns undefined = not a composite id, a
 * placeholder sid, no provider able to drive the agent, or the backend won't open.
 */
export async function resolveExternalCompositeSession(id: string): Promise<WrappedSessionLike | undefined> {
  const canonical = canonicalCompositeId(id);
  if (!canonical.includes(":") || canonical.startsWith("pi:")) return undefined;
  const existing = resolveAnySession(canonical) ?? resolveAnySession(id);
  if (existing?.isAlive()) return existing;
  const { sid } = splitHandleId(canonical);
  if (!sid || isProvisionalExtSid(sid)) return undefined;
  const handle = await openExternalSession(canonical, { sessionId: sid }).catch(() => undefined);
  if (!handle?.alive()) return undefined;
  putHandleAt(canonical, handle);
  if (id !== canonical) putHandleAt(id, handle);
  return resolveAnySession(canonical);
}

/** The registry key a handle was first stored under (identity compare). */
function handleKeyOf(handle: SessionHandle): string {
  for (const [key, h] of [...listAllHandles()]) {
    if (h === handle) return key;
  }
  return handle.id;
}
