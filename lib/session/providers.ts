/**
 * SessionProvider — Layer 1 factories that create SessionHandles.
 *
 * A provider knows HOW to bring up (or connect to) an agent backend and wrap
 * it in a SessionHandle. The registry below is the single place where new
 * backends get wired in; API routes and UI never import provider modules
 * directly.
 *
 * Providers shipped (built-in):
 *
 *   local   — current pi-web behavior: createAgentSessionFromServices()
 *             in-process, wrapped by AgentSessionWrapper. Full capabilities.
 *
 *   attach  — connect to an already-running agent process (pi TUI + bridge
 *             extension) over a Unix socket. Prompt/abort/events flow through
 *             the socket; deep SDK operations degrade per capabilities.
 *             (Phase 1 target — see docs for the extension side.)
 *
 *   spawn   — launch `pi --mode rpc` as a detached child process and drive it
 *             via the SDK's RpcClient. Long-term multi-agent frontend path;
 *             also the natural adapter point for external CLIs.
 *
 * Extension-registered providers (slot):
 *
 *   pi-web extensions register backends from their server startup hook via
 *   ctx.sessionProviders.register() — see lib/ext/types.ts. Registry keys are
 *   namespaced as "<extensionId>/<type>" so extensions cannot shadow built-ins
 *   or each other, and are auto-unregistered on extension shutdown/reload.
 */

import type { ChildProcess } from "node:child_process";
import type { AgentStarter } from "../agent-starter/types.ts";
import type { SessionCapabilities, SessionHandle } from "./types.ts";

/**
 * Seed of a backend's queue mirror on reattach: the entries (text + payloads) the
 * host's durable queue mirror already knows for the live queue of an adopted
 * process. clear_queue reports text only, so a backend rebuilding its mirror by
 * clear+re-inject must receive the images from here or they are destroyed.
 */
export interface QueueSeedEntry {
  kind: "steer" | "followUp";
  text: string;
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
}

/** Options accepted by every provider's createSession. */
export interface CreateSessionOptions {
  /** Existing session file to open. Omit to start a fresh session. */
  sessionFile?: string;
  /** Native session id inside the source agent (for resume-style backends). */
  sessionId?: string;
  /** Model to start the session with (cc-switch semantics: applied at creation). */
  model?: { provider: string; id: string };
  /** Named launch profile (cc-switch style, e.g. "deepseek" → backend maps to --settings style injection). */
  profile?: string;
  /** Working directory (required for fresh sessions). */
  cwd?: string;

  // ---- attach/spawn specific ----

  /** Unix socket path to connect to (attach provider). */
  socketPath?: string;
  /** Extra environment for spawned processes (spawn provider). */
  env?: Record<string, string>;
  /** Per-session display environment resolved by the host before spawn. Backends that
   *  build their child env through agentSpawnEnv merge it after the display-mode snapshot
   *  and the persisted session binding, so an explicit picker choice wins at spawn time. */
  sessionEnv?: Record<string, string>;

  // ---- agent process hosting (agent-starter injection) ----

  /**
   * Strategy for starting the agent process, chosen by the core (never by the
   * extension): DirectStarter = a plain child process (today's behavior);
   * WrapperStarter = a detachable, socket-hosted process that survives a
   * pi-web restart. Extensions call `options.agentStarter.spawn(...)` instead of
   * importing child_process.spawn.
   */
  agentStarter?: AgentStarter;
  /**
   * Session-level detach preference (UI toggle / per-extension feature).
   * false = force a direct child for this session; undefined = core default.
   */
  detach?: boolean;
  /**
   * Adopt an already-live agent process instead of spawning one (recovery after
   * a restart: the core attached to the session's detached wrapper and hands
   * the child process facade to the provider).
   */
  attached?: {
    child: ChildProcess;
    sessionId: string;
    agentKey?: string;
    /** True workspace of the adopted process (wrapper registry entry); providers project it onto the handle. */
    cwd?: string;
    /**
     * The live queue the adopted process still holds, as the durable queue sidecar
     * knows it (text + images). A reattached backend rebuilds its queue mirror by
     * clear+re-inject, and the RPC clear reports text only: without this seed the
     * queued attachments are destroyed instead of restored.
     */
    queueSeed?: QueueSeedEntry[];
  };
}

/** A capability that is off unless a probe/feature says otherwise. Pure documentation. */
export type SessionCapabilityGate = {
  key: keyof SessionCapabilities;
  /** One user-facing line explaining why it may be unavailable. */
  reason: string;
  /** Probe or feature id that decides it, when one exists. */
  probe?: string;
};

/** Where the newest release of an agent CLI is published (checked at most hourly). */
export type AgentCliReleaseSource =
  | { kind: "npm"; package: string; tag?: string }
  | { kind: "github"; repo: string; tagPrefix?: string }
  | { kind: "acp-registry"; id: string }
  | { kind: "none" };

/** How an installed agent CLI updates (argv runs without a shell). */
export type AgentCliUpdateSource =
  | { kind: "self"; args: readonly string[] }
  | { kind: "npm-global"; package: string }
  | { kind: "bun-global"; package: string }
  | { kind: "homebrew"; keg: string; cask?: boolean }
  | { kind: "manual"; command: string }
  | { kind: "none" };

/**
 * Static CLI metadata a backend declares for install / version / update checks
 * (Backend dropdown, agent badge, agent manager). Pure data: the host owns the
 * probing, caching, release lookup and update execution.
 *
 * `program` + `programArgs` must be exactly what the backend launches: for
 * `{ runner: bun, args: [ompCli] }` declare program "bun", programArgs [ompCli]
 * (declaring only the runner would read the interpreter's version). Npx
 * fallbacks and bundled SDKs declare `managed: true` instead.
 */
export interface AgentCliDescriptor {
  /** Executable the backend actually launches (absolute path preferred) or its command name. */
  program: string;
  /** Args between the executable and the version args (e.g. [cliJsPath] for `node cli.js`). */
  programArgs?: readonly string[];
  /** Args that print the version; default ["--version"]. */
  versionArgs?: readonly string[];
  /** Parse the CLI's version output; default: first semver found.
   *  Runs server-side only (never serialized to the client). */
  parseVersion?: (output: string) => string | null;
  /** Newest release source; omit/none = no online check. */
  release?: AgentCliReleaseSource;
  /** Update plan; omit/none = only a manual hint. */
  update?: AgentCliUpdateSource;
  /** Shown when the CLI is missing; defaults to the provider's installHint. */
  installHint?: string;
  /** pi-web manages this copy (bundled SDK / npx ephemeral): never check or update. */
  managed?: boolean;
}

export interface SessionProvider {
  /** Registry name, also the SessionHandle.source value. */
  readonly type: string;

  /**
   * Resolution priority when multiple providers claim the same agentKey
   * (openExternalSession candidate ordering). Higher = preferred.
   * Rationale: native CLI drivers beat generic bridges for the same agent.
   */
  readonly priority?: number;

  /**
   * UI listing position (backend dropdowns and other pickers). Lower = earlier;
   * default = 1000 (keeps registration order). Only used to move core backends
   * to the front (e.g. the pi spawn family); extension backends that leave this
   * unset keep registration order (backward compatible).
   *
   * Note the difference from {@link priority}: priority is the "claim resolution
   * priority for the same agentKey" (higher wins), order is the "picker display
   * position" (lower is earlier) — opposite directions.
   */
  readonly order?: number;

  /** Human label for UI pickers. */
  readonly label: string;

  /**
   * Which external agent this backend can DRIVE, using the same agent keys as
   * the all-sessions index ("claude" | "qoder" | "codex" | ... — see the
   * all-sessions agents adapter registry, AgentAdapter.id).
   *
   * This is the join key between the two registries:
   *
   *   all-sessions row  "claude:<sid>"  (historical, read-only)
   *        │ splitExtId → ("claude", "<sid>")
   *        ▼
   *   findProvidersForAgent("claude") → providers that can resume/drive it
   *        ▼
   *   createSession({ sessionId: "<sid>" }) → live SessionHandle
   *
   * Multiple providers may share one agentKey (e.g. a read-only parser and a
   * CLI-resume spawner); undefined means host-native ("pi") or N/A.
   */
  readonly agentKey?: string;

  /**
   * Upper bound of capabilities this provider can ever offer. Individual
   * handles may report less (e.g. an attached agent lacking model switching).
   */
  readonly maxCapabilities: SessionCapabilities;

  /**
   * Capabilities that are off unless a probe/feature says otherwise. Documentation for the
   * UI and the capability matrix only: nothing validates or enforces these at runtime.
   * A gate for a capability that is already `true` in maxCapabilities is meaningless.
   */
  readonly capabilityGates?: readonly SessionCapabilityGate[];

  /**
   * Capabilities that hold for a session of this backend **before it starts** (the provider
   * owns the surface regardless of process state). Used by the state route for cold /
   * placeholder composite ids so an idle session still shows the controls that only depend
   * on the backend protocol (currently `setPermissionMode`: the composer's mode dropdown).
   *
   * Deliberately narrower than maxCapabilities: claiming the full ceiling for a process
   * that is not running would advertise capabilities that need a live handle (fork, queue
   * management, stats), and the page would offer buttons that fail on first click.
   */
  readonly staticCapabilities?: Partial<SessionCapabilities>;

  /**
   * Availability snapshot for UI pickers (Backend dropdown): false = the
   * dependency (CLI binary) was not found at scan time — the entry renders
   * greyed out/disabled and createSession would fail. Registered providers
   * stay in the registry either way (unconditional registration + status);
   * the snapshot refreshes on server.rescanBackends (the dropdown's rescan
   * entry). Absent/true = available (built-ins without an install probe).
   */
  readonly available?: boolean;

  /**
   * How to install the missing dependency (install command / download URL),
   * shown next to greyed-out entries. Only meaningful when available is false.
   */
  readonly installHint?: string;

  /** Optional CLI check/update metadata (Backend dropdown, agent badge, agent manager). */
  readonly cli?: AgentCliDescriptor;

  /**
   * Static model catalog (fetchable without a session; feeds the picker when
   * choosing a backend on the new-session page). Optional: when absent the
   * catalog is bound to a session (e.g. ACP requires session/new) and the
   * frontend falls back to its local list.
   */
  listModels?(): Promise<Array<{ id: string; provider: string; label?: string; hint?: string; disabled?: boolean; badge?: { en: string; zh: string }; contextWindow?: number }>>;

  /**
   * Manually refresh the model catalog (new-session page "refresh models"
   * button): bypass TTL/cache and force a real probe. Optional: when absent,
   * refresh is unsupported (route responds refreshable:false and the frontend
   * hides the button). Implementations own single-flight/timeout (shared with
   * startup probing); this contract adds no extra debounce.
   */
  refreshModels?(): Promise<Array<{ id: string; provider: string; label?: string; contextWindow?: number }>>;

  /**
   * Bring up a session handle. Implementations should be idempotent per
   * sessionFile where meaningful (returning the same live handle instead of
   * duplicating processes).
   */
  createSession(options: CreateSessionOptions): Promise<SessionHandle>;

  /**
   * Whether this provider claims the given session file (e.g. a TUI bridge
   * registry hit). Claimed = single-writer rule applies: the core must not open
   * it locally and must attach via createSession. The data (registry format)
   * belongs to the extension — the core only asks "who claims it".
   */
  ownsFile?(sessionFile: string): Promise<boolean> | boolean;

  /**
   * createSession() only CONNECTS to an already-running process (TUI bridge
   * socket, live app server) and never spawns a new one. Read paths
   * (`attachIfBridged(..., { create: false })`) call createSession for these
   * providers; providers without the flag are skipped there so that opening a
   * session for viewing cannot pull a process up. Default false.
   */
  readonly attachOnly?: boolean;

  /**
   * Can the hosting switch safely restart this backend? External providers that
   * cannot resume their native session after a process restart should set false;
   * the hosting panel then stays read-only for them (default true).
   */
  hostingSwitch?: boolean;

  /**
   * Release a durable single-writer claim on a session file.
   *
   * Used by the explicit hosting switch to in-process: the user has chosen the
   * local runtime, so the provider must stop claiming the file (otherwise the
   * core's ownsFile gate would keep routing it back to a subprocess and a
   * second writer could be started). Return true when the provider no longer
   * claims the file; absent = this provider has no durable claim to release.
   */
  releaseOwnership?(sessionId: string): Promise<boolean> | boolean;

  /**
   * Can this provider host its agent as a detached wrapper process?
   *
   * false = no: the backend uses node IPC (`child.send`), non-pipe stdio, or a
   * pidfile — a wrapper child cannot represent those. The core then always
   * injects DirectStarter for this provider (no silent degradation).
   * Undefined/true = the provider honors `options.agentStarter` when given.
   */
  readonly detachable?: boolean;

  /**
   * Durable-anchor opt-in for backends whose session id is NOT composite (a plain
   * uuid the backend itself generates, e.g. omp). The host writes a placeholder
   * session file at the first turn so the row survives page refreshes and restarts
   * (uuid = the handle id, extId = "<agentKey>:<handle id>"). Composite-id backends
   * get anchors through `agentKey` alone and must not set this.
   */
  readonly externalAnchor?: boolean;

  /**
   * E6/E13: the provider really spawns a process of its own (ACP / CLI
   * spawners). Such handles are reaped after the shared idle timeout;
   * desktop/socket attachments (`attachOnly`) must leave this false.
   */
  readonly reapable?: boolean;

  /**
   * Tear down any provider-global resources (socket servers, connection
   * pools). Called on server shutdown.
   */
  shutdown?(): Promise<void>;

  /**
   * Available launch profiles (cc-switch style; e.g. CC scans ~/.claude/<name>.json).
   * Only name/path are returned — profile contents contain credentials and never
   * leave the server.
   */
  listProfiles?(): Promise<Array<{ name: string; path: string }>>;
}

// ============================================================================
// Registry
// ============================================================================

// globalThis storage, same rationale as __piWebExt/__piSessions: under Next.js
// dev/HMR, instrumentation and routes may load different module copies, so a
// module-level Map would split — registration (ext host startup) and lookup
// (API routes) must point at the same instance.
declare global {
  var __sessionProviders: Map<string, SessionProvider> | undefined;
  var __extSessionProviders: Map<string, Set<string>> | undefined;
}

function providerMap(): Map<string, SessionProvider> {
  if (!globalThis.__sessionProviders) globalThis.__sessionProviders = new Map();
  return globalThis.__sessionProviders;
}

function extOwnedMap(): Map<string, Set<string>> {
  if (!globalThis.__extSessionProviders) globalThis.__extSessionProviders = new Map();
  return globalThis.__extSessionProviders;
}


function assertValidType(type: string): void {
  if (!type || type.includes("/")) {
    throw new Error(`Session provider type must be non-empty and contain no "/": got "${type}"`);
  }
}

/** Register a built-in provider. Later registration with the same type replaces earlier (dev HMR). */
export function registerProvider(provider: SessionProvider): void {
  assertValidType(provider.type);
  if (provider.type.includes(".")) {
    // Dots are reserved for namespaced extension providers — keep the two
    // namespaces visually distinct ("local" vs "my-ext/my-backend").
    throw new Error(
      `Built-in provider type must not contain "." (reserved for extension namespaces): "${provider.type}"`,
    );
  }
  providerMap().set(provider.type, provider);
}

/**
 * Register a provider on behalf of an extension. The effective registry key is
 * `"<extensionId>/<provider.type>"`, so extensions cannot shadow built-ins or
 * each other. Extension providers are auto-unregistered when the extension
 * shuts down or hot-reloads.
 *
 * Returns the full registry key callers must use in createSessionHandle({ providerType }).
 */
export function registerExtensionProvider(extensionId: string, provider: SessionProvider): string {
  assertValidType(provider.type);
  const key = `${extensionId}/${provider.type}`;
  const wrapped: SessionProvider = {
    ...provider,
    type: key,
  };
  providerMap().set(key, wrapped);
  let owned = extOwnedMap().get(extensionId);
  if (!owned) {
    owned = new Set();
    extOwnedMap().set(extensionId, owned);
  }
  owned.add(key);
  return key;
}

/**
 * Unregister every provider an extension registered (shutdown / reload).
 * Invokes each provider's own shutdown() best-effort before removal.
 * Returns the removed keys. Safe to call for unknown extension ids.
 */
export function unregisterExtensionProviders(extensionId: string): string[] {
  const owned = extOwnedMap().get(extensionId);
  if (!owned) return [];
  const removed = [...owned];
  for (const key of removed) {
    const provider = providerMap().get(key);
    providerMap().delete(key);
    try {
      void provider?.shutdown?.();
    } catch {
      // best-effort; provider is already deregistered
    }
  }
  extOwnedMap().delete(extensionId);
  return removed;
}

/** Remove every extension-registered provider (server / registry teardown). */
export async function cleanupAllExtensionProviders(): Promise<void> {
  for (const extId of [...extOwnedMap().keys()]) {
    unregisterExtensionProviders(extId);
  }
}

export function getProvider(type: string): SessionProvider | undefined {
  return providerMap().get(type);
}

/** Remove a specific provider by full registry key. Returns true if existed. */
export function removeProvider(type: string): boolean {
  return providerMap().delete(type);
}

/**
 * Capabilities a provider declares for its sessions before any handle exists.
 * Providers sharing one agentKey are folded together (union, higher priority first): the
 * composite id alone does not say which of them will serve the session, and the flag is a
 * superset claim — "this backend family can switch modes" — so the union is the honest answer.
 * Undefined when no provider declares anything (local / unknown agents).
 */
export function staticCapabilitiesForAgent(agentKey: string): Partial<SessionCapabilities> | undefined {
  const providers = findProvidersForAgent(agentKey);
  const merged: Partial<SessionCapabilities> = {};
  let declared = false;
  for (const p of providers) {
    if (!p.staticCapabilities) continue;
    for (const [key, value] of Object.entries(p.staticCapabilities)) {
      if (value === true) {
        (merged as Record<string, boolean>)[key] = true;
        declared = true;
      }
    }
  }
  return declared ? merged : undefined;
}

/**
 * All providers that can drive the given external agent (all-sessions agent
 * key, e.g. "claude"). Ordered by registration; first match wins for resume.
 */
export function findProvidersForAgent(agentKey: string): SessionProvider[] {
  return [...providerMap().values()]
    .filter((p) => p.agentKey === agentKey)
    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
}

export function listProviders(): SessionProvider[] {
  const all = [...providerMap().values()];
  // Stable sort by (order ?? 1000, insertion order) — providers without an
  // explicit `order` keep their registration sequence (backward compatible).
  return all
    .map((p, i) => ({ p, i, order: p.order ?? 1000 }))
    .sort((a, b) => a.order - b.order || a.i - b.i)
    .map((x) => x.p);
}

/**
 * Default provider used when a request doesn't specify one. Kept as "local"
 * so existing behavior is untouched until opt-in backends land.
 */
export const DEFAULT_PROVIDER_TYPE = "local";

/** Shutdown every registered provider (server teardown). */
export async function shutdownAllProviders(): Promise<void> {
  await Promise.all(
    [...providerMap().values()].map((p) => p.shutdown?.().catch(() => {})),
  );
}
