/**
 * pi-web extension framework — shared contract types.
 *
 * Extensions live in ~/.pi/web/extensions/<id>/ (PI_WEB_EXTENSIONS_DIR
 * overrides). Each exports a default object matching {@link PiWebExtension}.
 * Runtime data goes to ~/.pi/web/data/<id>/ (PI_WEB_DATA_DIR overrides) so
 * code and data never mix.
 *
 * Design aligns with the service-tunnels extension integration (pending-design
 * items for generic slots, core data contract, data dir convention).
 */
import type { ReactNode } from "react";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { QueuePanelProps } from "@/lib/composer/queue-api";
import type { UsageAdapter } from "@/lib/provider-usage/types";
import type { CtxUrgency } from "@/lib/context-urgency";

/**
 * Extension feature declaration (feature management): an extension can declare the
 * capability points it exposes (e.g. tools injected into agent sessions, optional
 * behavior toggles) as manageable features. Users enable/disable them one by one in
 * the extension manager; state persists in <dataRoot>/features.json (read/written
 * solely by the core registry).
 *
 * Tool-level feature convention: when feature.id = "tool.<injected tool name>"
 * (e.g. the in-page devtools extension's aiti_page_exec → "tool.aiti_page_exec"),
 * the core filters disabled tools automatically during collectAgentTools injection
 * and re-checks on execute (rejected immediately once disabled, existing sessions
 * included). Other prefixes (e.g. "behavior.xxx") are queried by the extension
 * itself via featureEnabled to decide behavior.
 */
export interface ExtFeature {
  /** Unique feature id (unique within the extension). Tool-level = "tool.<toolName>". */
  id: string;
  /** Display name (shown in the extension manager UI). */
  label: string;
  /** Description (optional). */
  description?: string;
  /** Group (optional, e.g. "page actions" / "user interaction"; the extension manager groups by it). */
  group?: string;
  /** Value type ("boolean" default = on/off toggle; "string" = text setting, rendered as an input box in the
   *  extension manager; "textlist" = multi-line text, one entry per line (e.g. a list of env vars), rendered as
   *  a multi-line editor with the same value semantics as string). */
  type?: "boolean" | "string" | "textlist";
  /** Default enabled state (boolean type; defaults to true; false = off by default, the user can turn it on). */
  default?: boolean;
  /** Default value (string type; defaults to ""). */
  value?: string;
  /** Input placeholder hint (string type, optional). */
  placeholder?: string;
  /** App-center category tag (consumed by the app-center extension, optional; falls back to the extension-level category, then "other"). */
  category?: string;
}

/** Feature entry in the status API = declaration + current effective state. */
export interface ExtStatusFeature extends ExtFeature {
  /** Effective state (boolean type: explicit user setting wins, otherwise default; string type is always true). */
  enabled: boolean;
  /** Current value (string type: explicit user setting wins, otherwise the declared value; absent for boolean type). */
  value?: string;
}

/**
 * Session backend registration slot: extensions register a SessionProvider in
 * server.startup to plug custom agent backends into the host's multi-agent
 * frontend. The registration key is automatically prefixed with the extension id
 * ("<extId>/<type>") so it can never shadow built-in providers or other
 * extensions; entries are unregistered automatically on extension shutdown/reload.
 *
 * Type contracts live in lib/session/types.ts (SessionHandle /
 * SessionCapabilities) — fail loud: declare unsupported capabilities as false
 * and throw UnsupportedCapabilityError from the method.
 */
export interface ExtSessionProviderRegistration {
  /** Provider short name (no prefix; must not contain "/"). Final key = "<extId>/<type>". */
  type: string;
  /** UI display name (the new-session provider picker). */
  label: string;
  /** Capability ceiling declaration (fail-loud contract; the UI shows/hides controls based on it). */
  maxCapabilities: import("../session/types.ts").SessionCapabilities;
  /** Capabilities gated behind a probe/feature (documentation only; not enforced). */
  capabilityGates?: readonly import("../session/providers.ts").SessionCapabilityGate[];
  /**
   * Capabilities that hold before the session starts (state route's cold/placeholder branch).
   * Narrower than maxCapabilities by design — only protocol-level surfaces such as
   * `setPermissionMode`, whose command path does not need a live handle to be offered.
   */
  staticCapabilities?: Partial<import("../session/types.ts").SessionCapabilities>;
  /**
   * Opt in to detachable hosting (pi-web core agent-starter): the host injects
   * `options.agentStarter` and this provider may host the agent in a wrapper that
   * outlives a pi-web restart, adopting it later through `options.attached`.
   * Absent/false = plain child process (the historical behavior).
   */
  detachable?: boolean;
  /**
   * Durable-anchor opt-in for backends whose session id is a plain uuid generated by
   * the backend itself (no composite "<agent>:<sid>" id). The host writes a
   * placeholder session file at the first turn so the sidebar row survives page
   * refreshes and restarts. Requires `agentKey` (the external agent family it drives).
   */
  externalAnchor?: boolean;
  /** Static model catalog (fetchable without a session; feeds the picker when choosing a backend on the new-session page). Optional; falls back to the local catalog. */
  listModels?(): Promise<Array<{ id: string; provider: string; label?: string }>>;
  /**
   * Single-writer claim on a session file (e.g. a bridge registry hit). Claimed
   * files are never opened locally; the core routes them through createSession.
   */
  ownsFile?(sessionFile: string): Promise<boolean> | boolean;
  /** Drop this backend's durable claim so the core may open the file locally (explicit in-process switch). */
  releaseOwnership?(sessionId: string): Promise<boolean> | boolean;
  /**
   * createSession() only connects to an already-running process and never
   * spawns one (TUI bridge / live app server). Read paths may call it; without
   * this flag a provider is skipped on read-only attaches.
   */
  attachOnly?: boolean;
  /** True when createSession spawns a child process that pi-web owns (idle reaping, E6/E13). Default false. */
  reapable?: boolean;
  /** Manual model catalog refresh (force probe bypassing the cache; data source for the "refresh model list" button on the new-session page). Optional; the button is hidden when absent. */
  refreshModels?(): Promise<Array<{ id: string; provider: string; label?: string }>>;
  createSession(options: {
    sessionFile?: string;
    cwd?: string;
    socketPath?: string;
    env?: Record<string, string>;
    /** Extra options the extension may freely add (passed through; the host does not interpret them). */
    [key: string]: unknown;
  }): Promise<import("../session/types.ts").SessionHandle>;
  shutdown?(): Promise<void>;
}

/**
 * Session annotation slot: extensions attach their own fields to session list
 * rows (e.g. an occupancy marker). Data ownership stays with the extension —
 * the core knows nothing about specific formats (e.g. a bridge registry file).
 * Return a partial field mapping keyed by row id or path; the core merges it
 * into the response.
 */
export interface ExtSessionAnnotatorSlot {
  /**
   * Register the annotator. rows is a lightweight projection of the current
   * session list rows; return Record<rowKey, Partial<fields>> (rowKey matches
   * the row's id or path).
   */
  register(annotator: {
    annotate(rows: Array<{ id: string; path?: string; cwd?: string }>): Promise<Record<string, Record<string, unknown>> | void>;
  }): void;
}

export interface ExtSessionProviderSlot {
  /** Returns the full registry key ("<extId>/<type>") after registration; callers use it as providerType. */
  register(provider: ExtSessionProviderRegistration): string;
  /** Unregister a provider by full key (hot removal, no reload needed). */
  remove(type: string): boolean;
  /** Whether a backend exists that can drive this external agent (all-sessions agentKey, e.g. "claude"). */
  canOpen(agentKey: string): boolean;
  /**
   * Open an external history session as a live session (attach-from-history).
   * On success returns { ok: true, sessionId } (sessionId is the composite id,
   * directly usable with /api/agent/[id]); with no driving backend returns
   * { ok: false, reason: "no_provider" }.
   */
  open(
    compositeId: string,
    options?: { cwd?: string; /** Display name for the placeholder file (pass the real title when All Sessions takes over) */ name?: string },
  ): Promise<{ ok: true; sessionId: string } | { ok: false; reason: "no_provider" | "open_failed"; error?: string }>;
}

/** Structural shape of a runtime-registered usage adapter (lib/provider-usage/types.ts UsageAdapter) —
 *  extensions write plain objects (no host-type import needed; jiti resolves them as-is). */
export interface ExtUsageAdapterRegistration {
  ok: boolean;
  reason?: "invalid-adapter" | "builtin-conflict" | "owned-by-other-extension";
}

export interface ExtUsageAdapterWithOwner {
  adapter: UsageAdapter;
  /** null = built-in static adapter; otherwise the owning extension id. */
  extId: string | null;
}

export interface ExtUsageAdapterSlot {
  /** Register a provider-quota adapter for this extension (id ownership enforced: built-in ids are
   *  rejected, cross-extension takeovers are rejected, re-registering your own id is idempotent). */
  register(adapter: UsageAdapter): ExtUsageAdapterRegistration;
  /** Remove one adapter previously registered by this extension. */
  unregister(id: string): boolean;
  /** All adapters (built-in extId=null + dynamic) — consumers (e.g. the provider-usage overview)
   *  merge these into their catalogs, filtering out their own ownership to avoid double rows. */
  list(): ExtUsageAdapterWithOwner[];
}

/**
 * Resolution result of a dependency declaration entry (registry status output;
 * the extension manager's detail view/warnings consume it directly rather than
 * re-implementing the resolver — single source of truth in the core; older hosts
 * without this field degrade to not rendering it). Resolution rule (dependency &
 * capability model §5.1): an element first matches an extension id exactly (id
 * wins), otherwise it resolves by capability name.
 */
export interface ExtDepResolution {
  /** Original declared element (extension id or capability name). */
  name: string;
  /** Matched by id (including existence while disabled/load-failed) → "ext"; otherwise resolved by capability → "cap". */
  kind: "ext" | "cap";
  /** Hard dependency (dependsOn) = true; optional dependency (optionalDependsOn) = false. */
  hard: boolean;
  /** kind="ext" → target extension id; kind="cap" → effective provider id (absent when missing). */
  target?: string;
  /** ok = in effect (target extension loaded / capability has an effective provider); inactive = target extension exists but is disabled or failed to load; missing = extension does not exist and no capability provider. */
  status: "ok" | "inactive" | "missing";
  /** The effective provider is user-pinned (cap edge only). */
  viaPin?: boolean;
  /** kind="cap": full set of capability providers (id list; >1 with multiple implementations). */
  providers?: string[];
}

/** One image-generation model known to the host (pi built-in catalog + extension-registered). */
export interface ExtImageModelInfo {
  provider: string;
  id: string;
  name?: string;
  /** Output modalities (`image`, optionally `text`). */
  output: string[];
  /** The provider has usable credentials (env / auth.json / registered key). */
  available: boolean;
}

export interface ExtImageGenerationInput {
  /** `provider/modelId`; either alone is enough, both missing = first available image model. */
  provider?: string;
  modelId?: string;
  prompt?: string;
  /** Reference images (image-to-image), base64. */
  images?: Array<{ mimeType: string; data: string }>;
  /** Candidate count (1..8); the host loops the provider call. */
  n?: number;
  /** Provider-specific passthrough (size / seed decode it). */
  size?: string;
  seed?: number;
  /** Caller-resolved credential override (e.g. from a secret vault). */
  apiKey?: string;
  timeoutMs?: number;
  caller?: string;
  signal?: AbortSignal;
}

export interface ExtImageGenerationResult {
  ok: boolean;
  provider: string;
  model: string;
  images: Array<{ mimeType: string; data: string }>;
  texts: string[];
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** Readable failure reason when ok=false (never a credential). */
  error?: string;
}

/** Core data capabilities handed to extensions — no reimplementation of session access. */
export interface ExtCoreApi {
  /** Optional refresh: force a rescan bypassing the 5s list-scan cache (when a session was just written to disk, right after archiving, etc. — anywhere the effect must be immediate). */
  listSessions(options?: { refresh?: boolean }): Promise<unknown[]>;
  getRunningSessionIds(): Promise<string[]>;
  /** Attached (alive, possibly idle) rpc session ids — disk-write guards must include these. */
  getAliveSessionIds(): Promise<string[]>;
  /** Ids of live agent processes from the shared on-disk registry (agent-starter), across
   *  pi-web instances. A detached agent can outlive its in-process handle, so disk-mutation
   *  guards (archive/move) must include these too. Optional for older cores. */
  getHostedAgentSessionIds?(): Promise<string[]>;
  /** Actively release an alive-but-idle rpc session (clear the handle before touching disk on
   *  explicit user archive/delete). Running sessions are untouched (returns "running"); externally
   *  held ones such as a TUI bridge return "missing".
   *  `opts.force` bounds the graceful shutdown and destroys an idle wrapper whose close never
   *  settles (an archive must not be blocked by a hung idle handle).
   *  Absent = older core without this capability (the extension keeps its original guard / asks
   *  the user to close it). */
  stopAliveSession?(id: string, opts?: { force?: boolean; timeoutMs?: number }): Promise<"stopped" | "running" | "not-alive" | "missing" | "still-alive">;
  getHomeDir(): Promise<string>;
  /** Full session context (messages + entry ids) for a session id; null when missing. */
  readSession(id: string): Promise<unknown | null>;
  /** Read the current models.json ({providers:{...}}). Extensions never hand-edit the file — go through this API uniformly (cache invalidation included). */
  readModelsConfig(): Promise<Record<string, unknown>>;
  /** Write models.json (normalized + invalidateModelsCache invalidation; changes take effect immediately). */
  writeModelsConfig(data: Record<string, unknown>): Promise<void>;
  /**
   * Image generation (optional; older hosts do not provide it). Lists every
   * image model the host knows: pi's built-in catalog plus providers that
   * extensions registered through `registerImageProvider`.
   */
  listImageModels?(): Promise<ExtImageModelInfo[]>;
  /**
   * Generate images. Never rejects: a failed generation returns
   * `{ ok: false, error }`. `apiKey` lets the caller supply its own credential
   * (the host never reads a vault); `n > 1` loops the provider call.
   */
  generateImages?(input: ExtImageGenerationInput): Promise<ExtImageGenerationResult>;
  /**
   * Register an image provider (pi-ai `ProviderConfigInput` passthrough:
   * `{ baseUrl, apiKey?, models: [{ type: "image", id, api, output, ... }], images: { <api>: { generateImages } } }`).
   * The registration is ledgered per extension and replayed onto every runtime
   * rebuild; it is removed automatically on extension shutdown.
   */
  registerImageProvider?(name: string, config: unknown): Promise<{ ok: boolean; error?: string }>;
  /** A03/B4: rebind a backend session id (backends whose process generates the id, e.g. omp —
   *  once the real id is read back, attach it to the handle as an alias key; the old placeholder
   *  key is kept so draft rows / existing references keep working). `agent` is the session family
   *  (the provider's agentKey, e.g. "omp"): the durable placeholder moves to
   *  `<agent>:<newId>`, so a cold open resolves the backend's own session instead of an empty
   *  shell. Returns false when newId is already taken or oldId is unusable (idempotent-safe). */
  rebindSessionBackend?(oldId: string, newId: string, opts?: { agent?: string }): boolean;
  /** File-access helpers bound to pi-web's allowed-roots security (session cwds etc.). */
  fileAccess: {
    allowRoot(root: string): void;
    isAllowed(p: string): Promise<boolean>;
  };
}

/**
 * ctx.services service locator (dependency-injection plan §4-A, decided 2026-09-06 —
 * a simple locator, no topological sort / PENDING states). The only sanctioned path for
 * cross-extension server-side calls; key contract "<extId>.<name>" (core-provided
 * services use the "core." prefix), with the core validating the prefix to prevent
 * impersonation. Spec and red lines: the host's ext-services authoring guide.
 */
export interface ExtServicesSlot {
  /** Provide a service. The key is forced to carry this extension's "<extId>." prefix (otherwise throws). Returns a disposer (the core unwinds it automatically on extension shutdown/reload). */
  provide<T>(key: string, impl: T): () => void;
  /** Soft dependency: returns undefined when absent (keeps the graceful-degradation philosophy). Design service objects as lazy getters so hot reload/reinstall never leaves them dangling. */
  get<T>(key: string): T | undefined;
  /** Hard dependency: waits for provide (event-driven, no polling) and rejects on timeout. Use to guarantee readiness during startup. */
  require<T>(key: string, timeoutMs?: number): Promise<T>;
  /** Subscribe to service up/down (fired when a provider provides/revokes; replaces hand-written "self-healing resubscribe" loops). */
  onChange(cb: (key: string, phase: "up" | "down") => void): () => void;
}

/** ctx.features: single entry point for feature state read/write (replaces direct __piWebExt.featureValue/setFeatureFlag calls). */
export interface ExtFeaturesSlot {
  /**
   * Read the current effective value of a feature: get(fid) reads this extension;
   * get(extId, fid) reads a given extension. boolean type returns on/off, string
   * type returns the value; unknown/undeclared features follow the "not explicitly
   * set" semantics and return the declared default (boolean defaults to true).
   */
  get(extIdOrFeatureId?: string, featureId?: string): boolean | string | undefined;
  /** Subscribe to feature state changes (any extension; fired after extension-manager edits). Returns an unsubscribe function; invalidated with ctx on extension shutdown. */
  on(cb: () => void): () => void;
}

/** Server context passed to startup/shutdown/api hooks. */
export interface ExtServerContext {
  id: string;
  /** Absolute path of the extension code directory (read-only for assets). */
  dir: string;
  /** Config area (root of ~/.pi/web/data/<id>/): only configuration and critical small state
   *  (covered by the config-backup extension). Data is split into three tiers (config/state/cache),
   *  a breaking change: ctx.dataDir has been removed (accessing it on ctx throws). */
  configDir: string;
  /** Persistent data area (~/.pi/web/data/<id>/state/): data that cannot be regenerated
   *  (archives/history/statistics/databases/user-created artifacts); never assume it may be lost
   *  (unreadable = abnormal) and do not auto-clean (retention policy belongs to the extension). */
  stateDir: string;
  /** Cache area (~/.pi/web/data/<id>/cache/): always safe to delete (the extension rebuilds it automatically on next access after rm -rf); db/venv/logs/large files. */
  cacheDir: string;
  core: ExtCoreApi;
  /** Cross-extension service locator (dependency-injection plan §4-A): provide/get/require/onChange. */
  services: ExtServicesSlot;
  /** Feature state read/write entry point (§4-A): get/on. */
  features: ExtFeaturesSlot;
  /** Session backend registration slot (multi-agent frontend): extensions register custom SessionProviders through it. */
  sessionProviders: ExtSessionProviderSlot;
  /** Usage-adapter registration slot (plan: pi-web-pi-session-provider-quota §4-B2): extensions register
   *  provider-quota adapters at runtime; built-in static ids are protected, ownership is tracked per
   *  extension and entries are removed on shutdown/reload (mirror of the image-provider ledger). */
  usageAdapters: ExtUsageAdapterSlot;
  /** Session annotation slot: extensions attach their own markers to the session list (e.g. TUI-bridge occupancy). */
  sessionAnnotations: ExtSessionAnnotatorSlot;
  /** Generic AI invocation (the core's lowest-level model capability): any system+messages → { text, usage };
   *  the core adds zero business logic and zero statistics. Prompt assembly / context / project state /
   *  token accounting are entirely the calling extension's responsibility. */
  invokeAI?: (params: {
    provider?: string; modelId?: string; system?: string;
    messages: Array<{
      role: "system" | "user" | "assistant";
      /** Plain text, or a multimodal part list ({type:"text"} / {type:"image", data, mimeType}). */
      content: string | Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
    }>;
    maxTokens?: number; temperature?: number; reasoning?: string;
    /** Accounting dimension: extensions may break scenarios down (e.g. "myext-input/complete"); defaults to ext.id */
    caller?: string;
  }) => Promise<{ text: string; provider: string; model: string; usage?: { input: number; output: number; cacheRead: number; cacheWrite: number } }>;
}

/** Context for a single API dispatch (path segments after the extension id). */
export interface ExtApiContext extends ExtServerContext {
  method: string;
  /** Path segments after the extension id, e.g. ["echo"] for /api/extensions/demo/echo. */
  path: string[];
  searchParams: URLSearchParams;
}

export type ExtMiddlewareResult =
  | { handled: true; response: Response }
  | { handled: false }
  ;

/** Report returned by a backend rescan (server.rescanBackends). Both fields
 *  optional; the host aggregates them into the rescan API response. */
export interface ExtBackendRescanReport {
  /** Registry keys ("<extId>/<type>") (re)registered available by this scan. */
  registered?: string[];
  /** Registry keys that stayed/turned unavailable (dependency still missing). */
  unavailable?: string[];
}

export interface ExtServerHooks {
  startup?(ctx: ExtServerContext): Promise<void> | void;
  shutdown?(ctx: ExtServerContext): Promise<void> | void;
  /** Return null/undefined to signal "not found". */
  api?(req: Request, ctx: ExtApiContext): Promise<Response | null | undefined> | Response | null | undefined;
  /** Optional; runs for every request in the middleware, before core DNS-rebinding gate. */
  middleware?(req: Request): Promise<ExtMiddlewareResult> | ExtMiddlewareResult;
  /**
   * Rescan session backends (POST /api/session-backends/rescan): re-run the
   * probe+register pass so CLIs installed after the host booted get picked up
   * (the startup hook only scans once). Idempotent — re-registering the same
   * key overwrites with a fresh availability snapshot. Backend extensions
   * should register unconditionally (available:false + installHint when the
   * CLI is missing) and re-run this same scan here.
   */
  rescanBackends?(ctx: ExtServerContext): Promise<ExtBackendRescanReport | void> | ExtBackendRescanReport | void;
}

/**
 * Per-agent-session extension point (plan M): extensions inject tools/callbacks
 * in-process into every agent session with zero configuration. Tools go in via the
 * SDK `createAgentSessionFromServices` `customTools`; the session lifecycle
 * (start/end/settle) is delivered through rpc-manager callbacks. Best suited to
 * "bridge and agent in the same process" setups (e.g. the in-page devtools extension).
 */
export interface AgentSessionInfo {
  sessionId: string;
  cwd: string;
  /** Inject a user message into the session (steer: takes effect after the current turn completes, as if the user had said it). */
  steer(text: string): Promise<void>;
  /**
   * Subscribe to this session's full agent event stream (in-process direct feed,
   * bypassing the SSE egress filter — the agent events route drops
   * tool_execution_update, which carries bash's live scrolling output; extensions
   * get it verbatim through this). Returns an unsubscribe function.
   */
  subscribeEvent?(listener: (event: { type: string } & Record<string, unknown>) => void): () => void;
  /** Abort the bash command currently running in this session (does not abort the whole turn — the agent continues after receiving the error result). */
  abortBash?(): void;
  /** Abort the current turn (the page's Stop): the running tool's process is killed and the agent
   *  settles with an aborted reply. pi has no per-tool cancel — `abortBash` covers only `!` commands —
   *  so this is what a "stop that command" button has to send. */
  abort?(): void;
  /** The model this session is currently using (reflects model switches in real time; for runtime monitoring/attribution). */
  getModel?(): { provider: string; modelId: string } | null;
}

/** Why the wrapper an extension sees was destroyed (mirrors AgentWrapperEndReason):
 *  "shutdown" = the session truly ended (delete route/global cleanup); "fork" = the
 *  wrapper was swapped after a fork (the original session file still exists); "idle" =
 *  10-minute idle GC (file still exists, wrapper rebuilt on next access). Extensions
 *  should use this to distinguish "session gone" from "wrapper reclaimed"; callbacks
 *  must be idempotent (the same id may receive onAgentSession again after idle GC →
 *  rebuild). */
export type ExtAgentEndReason = "shutdown" | "fork" | "idle";

export interface ExtAgentHooks {
  /** Custom tools injected into every agent session (SDK ToolDefinition[]; tool execute closures call in-process resources directly). */
  agentTools?(info: Pick<AgentSessionInfo, "sessionId" | "cwd">): ToolDefinition[];
  /** Session started (after wrapper creation; register agent identity / bind push sinks here).
   *  ⚠️ **May be invoked repeatedly**: the same id fires again after idle GC → wrapper rebuild,
   *  and after extension hot reload (the host re-attaches surviving sessions after registry
   *  reload). Implementations must be idempotent: overwrite handles/entries, and for
   *  subscribeEvent unsubscribe the old before subscribing the new (the host also reclaims the
   *  previous round of subscriptions **established via `info.subscribeEvent`** before
   *  re-attaching — see the subscription-epoch ledger in ExtRegistryImpl.dispatchAgentSession:
   *  subscriptions made through it are not double-delivered even if the extension never
   *  unsubscribes; subscriptions that bypass it and attach to the wrapper's `onEvent` directly
   *  are not in the ledger and must be unsubscribed by the extension). */
  onAgentSession?(info: AgentSessionInfo): void;
  /** Session wrapper destroyed. Note: this is not the same as "the session file was deleted" —
   *  a fork swapping the wrapper or idle GC reclamation also triggers it; use reason to tell
   *  them apart. Callbacks must be idempotent. */
  onAgentSessionEnd?(info: { sessionId: string; reason?: ExtAgentEndReason }): void;
  /** An agent turn finished (agent_settled) — e.g. forward the final answer back to the bridge or echo it in the UI.
   *  `error` is set (with an empty `text`) when the run failed without producing an answer, e.g. every
   *  provider retry exhausted; callers waiting on the session should stop waiting instead of timing out. */
  onAgentSettled?(info: { sessionId: string; text: string; error?: string }): void;
}

/** Static metadata for UI items; the actual React components come from the client bundle. */
export interface ExtUiItem {
  id: string;
  label?: string;
  title?: string;
  /** slot-specific placement hints (e.g. sidebar badge) */
  badge?: boolean;
  /** Dual-mount slot placement (assistantMessageActions): "top" = the top
   *  meta row, "bottom" = under the message content, "both" = on both sides.
   *  Absent → "bottom". */
  placement?: "top" | "bottom" | "both";
  /** The menu already carries full content (e.g. a search input); the host adds no text label */
  noMenuLabel?: boolean;
  /**
   * Parent-tooltip contributor (inline slots): the host renders a container
   * (e.g. the session-info stats button) whose own tooltip describes host data
   * only. An inline item whose values belong to that same summary declares this
   * callback and the host appends its result on hover — so `CPU 8% · MEM 87%`
   * shows next to the token/cost/context lines instead of only in the chip's
   * own title.
   *
   * Contract: return ONE line of plain text (the host owns line breaks), or
   * null/undefined when there is nothing to add. Called on hover, so the
   * implementation may read live state without re-registering.
   */
  tooltip?: () => string | null | undefined;
  /**
   * Declarative icon (toolbar slot; the host renders it in the standard grayscale line style —
   * looks are normalized by the host to stop per-extension drawing drift):
   * - { svg }: inner SVG markup string with a 24×24 viewBox (lucide line style, stroke=currentColor,
   *   e.g. `<path d="M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4Z"/>`)
   * - emoji string (e.g. "📥")
   * - relative path to an .svg file inside the extension (e.g. "icon.svg"; rendered via CSS-mask,
   *   color follows currentColor)
   */
  icon?: ExtUiItemIcon;
  /** [Lazy-load v2] The boolean feature id gating this "static item" (same semantics as item.feature on
   *  registered items). Off → the host does not render the static item; after materialization the registered
   *  item's own feature takes over gating. Only meaningful for two-phase lazy items (manifest ui[slot][]
   *  declaration + client-registered onClick). */
  feature?: string;
  /**
   * [Lazy-load v2] Dynamic-instance family base id. This static declaration only
   * makes the extension discoverable for the slot (the host materializes it when the
   * slot has a consumer); the client registers per-instance items whose raw id is
   * `<id>:<suffix>` (e.g. aiti-editor `file:<path>`). The host never renders the base
   * id itself and never reports a static/registered mismatch for it — without this
   * flag an empty instance list would leave a dead button plus a double-button warning.
   */
  dynamic?: boolean;
  /** Search keywords / aliases for this entry (optional): bilingual synonyms, abbreviations, model/domain
   *  vocabulary. Consumed by the app center's app + command search, so an extension declares its own
   *  vocabulary instead of depending on the app center's hard-coded override table. Item-level keywords are
   *  merged before (i.e. rank ahead of) the extension-level `keywords`; both are optional. */
  keywords?: string[];
}

/** Declarative icon for toolbar items (see ExtUiItem.icon). */
export type ExtUiItemIcon = string | { svg: string };

/**
 * [Lazy-load v2] The UI slot entry set renderable statically from the manifest
 * (ExtUiDefinition minus behavior/declarative fields) — the host renders a "zero-bundle
 * entry" from it before the client bundle materializes. The manifest's ui field serializes
 * this structure in full (registry.ts `ui: e.ext.ui ?? null`); the client's
 * registerStaticItems collects per slot, with zero server-side changes.
 */
export type ExtUiStaticSlots = Omit<
  ExtUiDefinition,
  "provides" | "i18n" | "clientDependsOn" | "clientImmediately" | "clientLazyVia"
>;

export type ExtSlotName =
  | "toolbar"
  | "sidebar"
  | "sidebarFooter"  // Sidebar bottom quick-action row (models/skills/plugins on one line; the extension manager's entry point)
  | "sessionTopbar"
  | "topbarMobileLeading" // Small screens only: leading top-bar actions, right after the sidebar toggle and before the
                        //   sortable tool-button row (the row overflows into ⋯, so a by-width-measured slot there cannot
                        //   guarantee an always-visible entry). Rendered only when the viewport is `isMobile`; desktop keeps
                        //   the sidebar's own header buttons. extra: TopbarMobileLeadingProps (cwd only)
  | "sessionStatsInline" // Inline trailing indicators inside the session-info stats button (tail of the in/out/cache/cost/context row; e.g. the sysmon extension's CPU/memory chips)
  | "sessionRowActions"
  | "sessionRowLeading"
  | "sessionRowMeta"  // Per-session-row meta (end of the second line holding the spinner/message count): e.g. the plan-tracking extension's plan badge + tags
  | "sidebarProjects" // Full takeover of the left "Projects" session list (session-manager SidebarClone; the dock plan's project-area form)
  | "sidebarContent" // Full takeover of the left sidebar (AppShell layer: Header + DockStack block stack + bottom row; unified sidebar
                     //   dock plan §3.2 — the session-manager SidebarContentDock self-orchestrates, the host ships no dock container;
                     //   without items the host's original sidebar falls back)
  | "dialogs"
  | "banners"
  | "pages"
  | "chatInputTop"   // Above the chat input (the in-page devtools extension: inspect candidate area, etc.)
  | "commands"       // Command catalog (catalog-type slot like "dialogs": no render point anywhere — items live in the
                     //   registry only, consumed by aiti-app-center (action cards) and the input command hints. Extensions
                     //   declare pure commands (label + meta.onClick) without occupying any UI slot, e.g. aiti-folder's
                     //   "open terminal". Lazy extensions should also declare ui.commands[] statically (static items get
                     //   the same materialize-forwarder onClick as other slots).
  | "chatOverlay"    // Overlay above the message area (message scroll navigator etc.; the message-navigation extension
                     //   renders an absolute floating toolbar to the right of the message column)
  | "userMessageActions" // Hover action area under user messages (the prompt-library extension: 📌 save as prompt, etc.)
  | "assistantMessageActions" // Hover action area under assistant messages (the read-aloud extension: 🔊 read this aloud / ⏹ stop reading)
  | "assistantMessageFooter" // End of the assistant message content area (after the "changed files" chips; the git-trace extension:
                    //   lines for changed files captured by trace outside the write/edit accounting. The turn's final-answer
                    //   render point receives the whole turn's assistantEntryIds + writtenFiles from ChatWindow;
                    //   contract = AssistantMessageFooterSlotProps)
  | "toolCallActions" // Action row of an expanded tool call card: per-call extension actions
                    //   (the command-log extension renders Log / download / estimate here).
                    //   extra is data-only (ToolCallActionsSlotProps).
  | "fileViewer"     // File view/edit takeover (the file-editor extension: text file editing; the folder-browser extension: folder browsing; without takeover the core's original viewer is the fallback)
  | "pathPicker"    // Directory-picker capability (the folder-browser extension, same as its FolderSwitcher; consumed by the top bar's "open folder" etc.)
  | "newSessionBackendOptions" // Extension entries inside the new-session welcome page's Backend dropdown (one <option> per item;
                     //   selecting runs meta.onClick, e.g. the ACP agent management entry — no more buttons rendered outside the
                     //   picker. Declarative static items are materialized by the host forwarder before the callback fires)
  | "sessionStats"   // Extension entry rows inside the session-stats dropdown (the usage-report extension: report entry; the token-usage extension: other auxiliary AI usage stat rows)
  | "sessionInfoPanel" // "Remaining quota" section of the session-info popover (the provider-usage extension; the core renders the slot where its own panel used to be — empty slot = section hidden, e.g. feature off)
  | "composerTools"  // Control row under the input box (compact/stop/import-queue on the same row; the git-trace extension: timeline main entry, etc.)
  | "queuePanel"    // Queue panel slot (de-fork P3: the queue-manager extension takes over the full queue UI;
                    //   without takeover the core renders a fallback banner — see the queue-cluster extension plan)
  | "recoveryDialog" // Queue-recovery dialog slot (de-fork B3: the recovery extension takes it over; injected live
                    //   props — items/onResolve/onExport/onImport/onDismiss/mode, render condition stays in core,
                    //   sole-owner so there is no core fallback)
  | "workspacePickerActions" // Action area at the bottom of the CWD picker dropdown (session-manager: manage the workspace list —
                    //   select/hide/delete; the core only renders the dropdown list, all management UI lives in the extension)
  | "modelSelector"  // Chat input model button takeover (e.g. the model-wizard extension): once registered it replaces the native
                      //   ModelSelector; unregistered, the core's native dropdown is the fallback (same springboard pattern as fileViewer)
  | "modelSelectorFooter" // Action area at the bottom of the model-selector dropdown (the model-wizard extension: manage-models
                      //   entry — opens the model wizard; the core only renders the slot, all management UI lives in the
                      //   extension, unregistered = zero render and zero regression. Same pattern as workspacePickerActions;
                      //   rendered inside the shared component so every ModelSelector instance (toolbar / ⓘ sheet /
                      //   AgentsConfig) consistently carries this entry)
  | "settingsModels" // Settings panel "Models" tab takeover (e.g. the model-wizard extension): once registered it replaces the
                      //   native ModelsConfig; unregistered, the core's native two-pane is the fallback
  | "settingsAgentsFeature" // Feature block at the top of the settings Agents page (the subagents extension: the pi-subagents engine
                      //   banner + "open the subagent fleet" entry); unregistered, the core's native "built-in subagents" toggle
                      //   area is the fallback
  | "settingsAgents"  // Full-page takeover of the settings "Subagents" tab (the subagents extension): once registered it replaces
                      //   the native AgentsConfig; unregistered, the core's native two-pane is the fallback (same springboard
                      //   pattern as settingsModels)
  | "terminalDock" // Workspace terminal tab content takeover (the terminal extension: true takeover of the right file area's
                      //   terminal tab — the extension's terminal view renders directly inside the tab; a terminal-specific early
                      //   slice of the floating-dock plan: tab⇄dialog single-instance toggle, placeholder both ways); unregistered,
                      //   the core's guide page is the fallback
  | "sidebarExplorerDock" // Floating-dock extension v0.5.0: vertical dock area below the sidebar file area (host DockSection
                      //   collapsed header + multiple items stacked vertically; the whole block is not rendered with no items.
                      //   Float plan §4.2)
  | "rightFileDock"   // Floating-dock extension v0.5.0: right-column dock area — each item derives a TabBar tab (id
                      //   "dock:<extId>:<itemId>", activation reuses activeFileTabId; mutually exclusive tab switching with
                      //   file/terminal tabs. Float plan §4.3)
  | "sidebarTasks"    // Floating-dock extension v0.5.1: left sidebar "Tasks" area (between the session list and the file area;
                      //   host collapsed header, the whole block is not rendered with no items; hosts the subagents extension's
                      //   subagent tasks. Float plan §4.4.2)
  | "composerAffix" // Affix position on the right edge inside the input box (mobile WeChat-style 🎤; rendered only on the mobile
                    //   input row. The core's own × clear and extension registrations are naturally mutually exclusive, derived
                    //   from "empty/non-empty" — see the mobile WeChat-style input plan §3.2)
  | "composerPrimaryVariants" // Registration-only slot for the primary send/continue button's long-press/hover variant menu
                    //   (no render point: the core owns the gesture and menu chrome, items provide meta label/text/onSelect).
                    //   See the aiti-input primary-variant menu plan (internal doc)
  | "modelInfoLead" // Mobile model-info leading position (the context-meter extension's context ratio bar): rendered in two
                    //   places — before the ModelSelector in the expanded input row and before the ModelSelector in the ⓘ
                    //   InfoSheet model row; not rendered in the desktop ModelSelector.
                    //   Contract = ModelInfoLeadSlotProps (context-meter plan §4.2)
  | "compactLead"   // Desktop position left of the compact button (the context-meter extension's context ratio bar; moved here
                    //   from the composerTools row tail in v0.1.2). Contract reuses ModelInfoLeadSlotProps (isMobile always
                    //   absent); desktop-only render, zero footprint when no extension registers
  | "sessionRequestCard" // Session request card (agent-capability UI de-coring; agent-capability-UI extension plan §2.1):
                    //   the takeover seam for the three "request-answer" floating-card families — interaction primitives /
                    //   tool authorization / captcha. The host routes by request.kind + registered meta.kinds/backend to a
                    //   single item; misses fall to the core's minimal fallback card (a capability never runs bare).
  | "newSessionSelectors" // Extension pickers between Workspace×Backend on the new-session welcome page (branch/worktree picker
                    //   etc.). extra carries data only { cwd, isMobile } (slot-extra data-only red line); all write operations
                    //   go uniformly through the newSessionPreparers send-time pipeline (branch/worktree plan §3)
  | "newSessionWorkspacePicker" // Takeover of the welcome page's Workspace selector (session-manager shares the projects menu):
                    //   once a renderable item registers, it replaces the native <select>; unregistered → native fallback.
                    //   extra carries data only { cwd, selected, isMobile }; choosing a target goes through the
                    //   "pi-web.newSession" client service (setTarget keeps the native "stage, switch on send" semantics)
  | "newSessionPreparers" // Pre-creation preparer pipeline for new sessions (registration surface, no rendering): items
                    //   meta.prepare({cwd}) => { cwd? } rewrites the target directory / { abort } aborts creation —
                    //   ensureNewSession awaits them in order before the POST; errors go through the existing throw→notice
                    //   channel, drafts are kept by the draft-keeper (same plan §3)
  | "noWorkspaceGuide" // Full replacement for the no-workspace placeholder (fresh first screen: no cwd, no session —
                    //   the hardcoded "Get Started" decoration). Items render centered in the main area; with no items
                    //   the built-in decoration stays (backward compatible). extra carries data only { isMobile }.
                    //   Actions go through services (pi-web.newSession.setCwd etc.) — quickstart plan §fresh.
  | "newSessionWidgets" // Top/bottom widget area of the new-session welcome page (mobile/desktop widget semantics): one
                    //   registration surface, two render points (top/bottom); the registration meta declares allowed areas
                    //   (NewSessionWidgetMeta.areas) and grid size (w 1-8 / h 1-3; 4 columns mobile / 8 columns desktop) —
                    //   users can reorder/move across areas/show-hide in the "customize widgets" panel.
                    //   extra carries data only { cwd, isMobile, area } (slot-extra red line); actions go through services
                    //   (e.g. pi-web.session.open). See the new-session widgets plan.
  ;

/**
 * UI slot type contracts (DSH SlotMap feedback; dsh-adapter-assessment §5.2).
 *
 * Extensions (TS-authored client bundles) declare the extra prop types of the
 * slots they use/provide via module augmentation:
 *
 *   // extension side (.ts file in the client bundle)
 *   declare module "pi-web-ext/ext" {
 *     interface ExtSlotContractMap {
 *       chatInputTop: { props: { inputValue: string } }
 *     }
 *   }
 *
 * On the host side, ExtSlot's props type is looked up from the contract by slot
 * name; undeclared slots degrade to a loose Record<string, unknown> (backwards
 * compatible). The contract is "type-level documentation": no runtime effect;
 * load correctness is still guaranteed by the loader.
 */
// The empty interface is the merge anchor for module augmentation
// (declare module "pi-web-ext/ext") — same design as the DSH SlotMap; there must be a mergeable
// empty type. Slot contracts already declared by the host (e.g. queuePanel) merge in directly,
// and extensions add more via augmentation; both sides consume by structural contract
// (extensions live out of repo — see the queue extension's client types).
/** topbarMobileLeading slot props (small-screen leading top-bar actions; e.g. session-manager's new-session button).
 *  Data only (slot-extra red line): the extension acts through client services, not through extra callbacks. */
export interface TopbarMobileLeadingProps {
  /** The cwd a new session would start in (the selected session's, or the fresh composer's); null without a workspace. */
  cwd: string | null;
}

/** workspacePickerActions slot props (action area at the bottom of the CWD picker dropdown). */
export interface WorkspacePickerActionsProps {
  /** Currently visible project list (already filtered by the hidden list; key = stable workspace key, root = display path). */
  projects: { key: string; root: string }[];
  /** Full project list (unfiltered for hidden — the management dialog must list all projects including hidden ones). */
  allProjects: { key: string; root: string }[];
  /** Currently selected cwd (null when nothing is selected). */
  selectedCwd: string | null;
  /** Set of currently hidden workspace roots. */
  hiddenWorkspaces: ReadonlySet<string>;
  /** Select a project (switch to that project's cwd; used by the management dialog's "select"). */
  onSelect: (root: string) => void;
  /** Close the dropdown (call before opening the management dialog). */
  onClose: () => void;
}

/** modelSelector slot props (chat input model button takeover): the takeover component receives the same model
 *  list / selection state / switch callback as the native ModelSelector, and can render "open the model wizard"
 *  plus a guaranteed quick-switch as needed. */
export interface ModelSelectorSlotProps {
  /** Current session (null on the new-session composer; cwd may still be an empty string — data not having arrived never blocks the first frame). */
  currentSession?: { id: string; cwd: string; name?: string; firstMessage?: string } | null;
  model: { provider: string; modelId: string } | null;
  options: { provider: string; modelId: string; name: string }[];
  /** Switch the current session's model (native semantics, guaranteed baseline — the takeover component must keep an entry point so no capability is lost). */
  onChange: (provider: string, modelId: string) => void;
  busy: boolean;
  pending: boolean;
  isAutoSelection: boolean;
  /** Manual model catalog refresh (present on the new-session page when the backend supports refreshModels; the takeover component should forward it to its refresh entry). */
  onRefresh?: () => void;
  /** Refresh in progress (the takeover component disables selection interactions accordingly). */
  refreshing?: boolean;
}

/** modelSelectorFooter slot props (action area at the bottom of the model-selector dropdown): the extension renders the whole
 *  action row (e.g. the model-wizard extension's "manage models"). The host only delivers the collapse callback —
 *  before opening its own overlay such as the wizard, the extension calls onClose to collapse the dropdown,
 *  avoiding two stacked overlays. */
export interface ModelSelectorFooterSlotProps {
  /** Collapse the model dropdown and clear its filter (call before opening the extension's own overlay). */
  onClose: () => void;
  /** Active session id when the selector belongs to a session; null on the new-session page. */
  sessionId?: string | null;
  /** Active backend type hint: the session's agent key or the new-session backend provider key. */
  backendType?: string | null;
  /** Currently selected model (same as the host's `value`). */
  model?: { provider: string; modelId: string } | null;
  /** Every option currently offered by the selector (includes contextWindow metadata when the backend provides it). */
  options?: Array<{ provider: string; providerName?: string; modelId: string; name: string; hint?: string; note?: string; contextWindow?: number }>;
  /** Reload the selector's model catalog in place (e.g. after saving per-model metadata). */
  reloadModels?: () => void | Promise<void>;
}

/** settingsModels slot props (settings "Models" tab takeover). */
export interface SettingsModelsSlotProps {
  /** Current session (the settings panel is instance-level, not session-level; the host always passes null — same shape as ExtRenderProps, reserved for extensions). */
  currentSession?: { id: string; cwd: string; name?: string; firstMessage?: string } | null;
  /** Project cwd backing this settings panel (projectTrustCwd; null without a trusted project). The native ModelsConfig uses it for project-scope enabledModels editing; the takeover render gets the same value for parity. */
  cwd?: string | null;
  onClose: () => void;
}

/** settingsAgentsFeature slot props (takeover of the feature block at the top of the settings Agents page). */
export interface SettingsAgentsFeatureSlotProps {
  currentSession?: { id: string; cwd: string; name?: string; firstMessage?: string } | null;
  /** Current working directory (the Agents page's instance-level cwd). */
  cwd: string;
  /** Current session (null when new/none selected). */
  sessionId: string | null;
}

/** settingsAgents slot props (full-page takeover of the settings "Subagents" tab). */
export interface SettingsAgentsSlotProps {
  /** Current session (the settings panel is instance-level, not session-level; the host always passes null — same shape as ExtRenderProps, reserved for extensions). */
  currentSession?: { id: string; cwd: string; name?: string; firstMessage?: string } | null;
  /** Current working directory (the Agents page's instance-level cwd; the extension may show/filter project-level definitions by it). */
  cwd: string;
  /** Current session (null when new/none selected). */
  sessionId: string | null;
  /** Close the settings panel (the extension decides whether to offer a close entry). */
  onClose: () => void;
}

/** terminalDock slot props (workspace terminal tab content takeover). */
export interface TerminalDockSlotProps {
  currentSession?: { id: string; cwd: string; name?: string; firstMessage?: string } | null;
  /** Tab working directory (the shell starts here). */
  cwd: string;
  /** Tab id (terminalTabs' 32-char hex; ownership state-machine key — the same tabId multiplexes the same shell). */
  tabId: string;
  /** Whether the tab is active (right column expanded and it is the current tab). When inactive the extension may pause rendering (TabBar keeps it mounted via hidden). */
  active: boolean;
  /** Tab restored from sessionStorage (original semantics: restoring does not silently start a shell; the extension offers a "take over" button). */
  restored: boolean;
  /** Tab close finalization (TabBar removes the tab on ✕/restart; the extension should release the ownership record for that tabId). */
  onClosed: () => void;
  /** New shell tab (the extension's "＋ new": force a new tab for the same cwd instead of reusing; when absent the extension hides the entry). */
  openShellTab?: (cwd: string) => void;
}

/** Context snapshot (context-meter seam): the extra.context shared by composerTools / modelInfoLead.
 *  urgency carries the full contextUrgency(percent) result (lib/context-urgency.ts is the single color-scale source). */
export interface ExtContextSnapshot {
  percent: number | null;
  contextWindow: number | null;
  tokens: number | null;
  urgency: CtxUrgency;
}

/** Compaction three-state seam (the streamingActions compaction subset of the ChatInput open-extension plan §3.1;
 *  names = the host ChatInput's existing props, not the proposal draft names onAbort/onCancelCompact).
 *  Field mapping when the proposal lands: onAbort→onAbortCompaction, onCancelCompact→onCancelCompactQueue. */
export interface ExtCompactControls {
  onCompact?: () => void;
  onAbortCompaction?: () => void;
  onCancelCompactQueue?: () => void;
  isCompacting?: boolean;
  compactQueued?: boolean;
}

/** Model-info leading position / left of the compact button (the context-meter extension; the desktop composerTools extra is its superset). */
export interface ModelInfoLeadSlotProps {
  sessionId?: string | null;
  cwd?: string | null;
  /** null = no context data (external backend / idle session) → the extension renders a gray state. */
  context: ExtContextSnapshot | null;
  compact: ExtCompactControls;
  /** Open the session stats panel (AppShell openSessionStatsPanel; the InfoSheet render point already wraps "collapse the
   *  sheet first"). Now service-ized (slot-extra callback decoupling, 2026-09-16): the host extra no longer feeds it;
   *  consumers fall back to the "pi-web.composer" service (rp first); the field remains for older hosts / explicit
   *  pass-through compatibility. */
  openSessionInfo?: () => void;
  isMobile?: boolean;
}

/** Interactive question (the sessionRequestCard ask_user shape; same shape as the original core card component). */
export interface SessionRequestQuestion {
  header?: string;
  question: string;
  multiSelect?: boolean;
  options: Array<{ label: string; description?: string }>;
}

/** Session request payload (sessionRequestCard slot; a unified view over the three protocol event families).
 *  kind is the routing key: `interaction:plan_approval` / `interaction:ask_user` / `interaction:open_url` /
 *  `interaction:generic` / `permission` / `provider_headers` (backend adapters can add kinds without touching the
 *  core — extensions claim by kinds; misses fall to the host's fallback card). */
export interface SessionRequestPayload {
  requestId: string;
  kind: string;
  /** Protocol event family (respond dispatch key). */
  family: "interaction" | "provider_headers";
  /** Source capability name (metadata: respondInteraction / respondProviderHeaders). */
  capability: string;
  toolName?: string;
  prompt?: string;
  /** interaction:plan_approval: the full plan as markdown. */
  plan?: string;
  /** interaction:open_url: the full login/authorization URL. */
  url?: string;
  /** interaction:open_url: the local short URL (prefer copying this). */
  launchUrl?: string;
  questions?: SessionRequestQuestion[];
  input?: unknown;
  /** permission family: the host's option table (ACP optionId/kind/name; without it the extension draws its own Allow/Deny). */
  options?: Array<{ optionId?: string; kind?: string; name?: string }>;
  /**
   * Permission mode in effect for this session (CC-family id). Absent for local pi sessions
   * and for backends that do not report a mode — cards then omit the session-permission row.
   */
  permissionMode?: string;
  /**
   * Modes this agent declares. Present (non-empty) is the contract for the card's
   * "allow all in this session" / "switch mode" row: an undeclared agent gets no new
   * controls, so a card can never offer a mode the backend would reject.
   */
  permissionModes?: Array<{ id: string; name?: string; description?: string }>;
  /** provider_headers family: the captcha init triple + the request reason. */
  captchaConfig?: { sceneId: string; prefix: string; region: string };
  providerId?: string;
  modelRef?: string;
  reason?: "model-request" | "captcha-retry";
}

/** Unified answer input (sessionRequestCard.respond; the core dispatches to the matching protocol command by request.family). */
export interface SessionRequestAnswer {
  /**
   * accept/decline answer the pending request; "switch_mode" only switches the session's
   * permission mode and leaves the request unanswered (the card stays up, its label syncs
   * through permission_mode_changed).
   */
  action: "accept" | "decline" | "switch_mode";
  /** interaction:ask_user: per-question selection (single label / set of labels for multi-select, keyed by question text). */
  answers?: Record<string, string | string[]>;
  /** Additional note (interaction: plan feedback / ask_user note → annotations.notes). */
  message?: string;
  /** permission family: the host option id ("always allow" and similar protocol semantics). */
  optionId?: string;
  /**
   * Switch the session mode before answering (with action "accept") or instead of answering
   * (with action "switch_mode"). The host switches first and answers only on success, so
   * "allow all in this session" cannot leave the request pending against an unchanged mode.
   */
  permissionMode?: string;
  /** provider_headers family: the captcha verification param sent back. */
  captchaVerifyParam?: string;
  /** provider_headers family: the captcha verification region sent back (→ x-aliyun-captcha-verify-region). */
  region?: string;
  /** provider_headers family: failure reason. */
  error?: string;
}

/** sessionRequestCard slot props (the session request card takeover seam). */
export interface SessionRequestCardSlotProps {
  currentSession?: { id: string; cwd: string; name?: string; firstMessage?: string } | null;
  request: SessionRequestPayload;
  respond: (answer: SessionRequestAnswer) => Promise<boolean>;
  /** Session backend source (zcode/cursor/…; matched against the registered meta.backend; undefined = local session). */
  backendSource?: string;
}

/** newSessionSelectors slot props (extension picker row between Workspace×Backend on the new-session welcome page).
 *  extra carries data only: selection side effects always run through the newSessionPreparers registration surface
 *  when the first message is sent. */
export interface NewSessionSelectorSlotProps {
  /** New-session target cwd (AppShell targetNewSessionCwd; null = undecided, the extension does not render). */
  cwd: string | null;
  isMobile: boolean;
}

/** newSessionWorkspacePicker slot props (welcome page Workspace selector takeover).
 *  extra carries data only: selecting a target goes through the "pi-web.newSession" client service (setTarget stages the
 *  target exactly like the native <select>; setCwd moves a fresh composer immediately). */
export interface NewSessionWorkspacePickerSlotProps {
  /** New-session target cwd the host currently renders (newSessionWorkspace ?? newSessionCwd; null = undecided). */
  cwd: string | null;
  /** The workspace actually shown by the selector (the staged target, else the current cwd). */
  selected: string | null;
  isMobile: boolean;
}

/** noWorkspaceGuide slot props — extra carries data only (slot-extra red line): the placeholder state has no
 *  session data; actions go through host services (pi-web.newSession.setCwd etc.). Multiple items render stacked
 *  (the host centers them); with zero renderable items the built-in "Get Started" decoration stays. */
export interface NoWorkspaceGuideSlotProps {
  isMobile: boolean;
}

/** newSessionWidgets slot props — extra carries data only (slot-extra red line): widgets render from the data,
 *  actions always go through services (e.g. `pi-web.session.open(id)` / `ctx.openFile`), never embedded callbacks. */
export interface NewSessionWidgetSlotProps {
  /** New-session target cwd (AppShell targetNewSessionCwd; null = undecided, the extension degrades on its own). */
  cwd: string | null;
  isMobile: boolean;
  /** The area actually rendered this time (the user can move the same widget across areas in the panel). */
  area: "top" | "bottom";
}

/** newSessionWidgets registration meta: allowed areas + grid size (declared at registration, read by the host layout
 *  resolver). User customization only overrides "order / area membership / visibility"; sizes are declared by the registrant. */
export interface NewSessionWidgetMeta {
  /** Set of areas the widget may appear in; defaults to ["top","bottom"] (both). */
  areas?: ("top" | "bottom")[];
  /** Default home area; defaults to areas[0]. */
  defaultArea?: "top" | "bottom";
  /** Grid column width 1..8, default 4 — a full row on mobile (4 columns) / half a row on desktop (8 columns) ("1×4"). */
  w?: number;
  /** Grid row height 1..3, default 1 (row-height baseline lives in the NewSessionWidgets component). */
  h?: number;
  /** Minimum cell height in px, reserved before the widget content renders (keeps the
   *  welcome-page layout stable while a lazy widget client materializes). */
  minH?: number;
  /** Display name (customization panel / placeholder when content is empty). */
  title?: string;
  /** Default order weight (ascending; new entries without a saved preference are stably appended by it); defaults to registration order. */
  priority?: number;
}

/** prepare return value of the newSessionPreparers registration surface: {cwd} rewrites the target directory (chained —
 *  later preparers see earlier results); {abort} aborts creation (the text goes verbatim into the existing throw→notice
 *  error channel; drafts are kept by the draft-keeper); {request} adds fields to the POST /api/agent/new body
 *  (reserved keys cwd/type are dropped; later preparers override earlier ones). */
export type NewSessionPrepareResult = { cwd?: string; abort?: string; request?: Record<string, unknown> } | void;

/** composerPrimaryVariants item meta (registration-only slot; no render function).
 *  The host attaches the long-press / hover gesture to the primary send/continue button and
 *  renders the menu; the owning extension supplies already-localized labels. */
export interface ComposerPrimaryVariantMeta {
  /** Menu row label (already localized by the owning extension). */
  label: string;
  /** Optional second line under the label. */
  hint?: string;
  /** Preset text sent through the host's extension-send path when picked (does not clear the composer). */
  text?: string;
  /** Optional callback; wins over text. The host isolates throws. */
  onSelect?: () => void;
}

/** assistantMessageFooter slot props (end of the assistant message content area, after the "changed files" chips).
 *  The turn's final-answer render point receives whole-turn aggregated data from ChatWindow; the other assistant
 *  message render points only get entryId/sessionId/cwd (assistantEntryIds/writtenFiles absent — per-message fallback).
 *  Process messages inside a grouped turn are not mounted at all when "that turn has a final answer" (dedup, see
 *  MessageView suppressMessageFooter); an interrupted turn with no final answer → process messages fall back as usual. */
export interface AssistantMessageFooterSlotProps {
  /** The assistant message's own entry id (absent in not-yet-persisted cases such as the streaming tail — the render point is not mounted then). */
  entryId?: string;
  /** Session id (absent in session-less contexts such as the new-session welcome page). */
  sessionId?: string;
  /** Session cwd (for resolving relative paths). */
  cwd?: string;
  /** Only at the turn's final-answer render point: the whole turn's assistant entry id set (including the final answer
   *  itself, collected from the same source as writtenFiles). Extensions use it to aggregate this turn's changes
   *  against an out-of-band ledger (the git-trace extension's ops). */
  assistantEntryIds?: string[];
  /** Only at the turn's final-answer render point: the host-derived "changed files" absolute paths (write/edit accounting).
   *  Extensions diff against it and only add files the ledger has extra, avoiding duplicate display. */
  writtenFiles?: string[];
}

/** toolCallActions slot props (action row of an expanded tool call card).
 *  Data only; every action (open a window, run a command) goes through a client service. */
export interface ToolCallActionsSlotProps {
  toolCallId: string;
  toolName: string;
  /** Raw call arguments the model sent. */
  input?: unknown;
  /** Session owning the call (absent in session-less contexts). */
  sessionId?: string;
  /** Session cwd. */
  cwd?: string;
  /** True while the call is executing (a start is known and no end arrived). */
  running: boolean;
  /** Wall-clock start (epoch ms) of the running call, when known. */
  startedAt?: number;
  /** Final duration for a settled call, when recorded. */
  durationMs?: number;
  /** A result (possibly partial, while running) is already available. */
  hasResult: boolean;
  /** The message aborted/failed before pi ran this call: no log exists. */
  notRun: boolean;
}

/**
 * Latest-run usage of an external backend session (core get_usage protocol; e.g. qoder credits).
 * Pure data: the slot owner decides how to display it. Absent/null = no backend usage (native
 * pi session, backend without the getUsage capability, or a fresh empty session).
 */
export interface BackendUsageSnapshot {
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  credits?: { remaining?: number; used?: number; usedPercent?: number; unit?: string; expiresAt?: number };
  quotaExceeded?: boolean;
  buckets?: Array<{ name: string; remaining?: number; total?: number; used?: number; usedPercent?: number }>;
  /** Backend-reported plan label (e.g. qoder plan tier); optional. */
  plan?: string;
  /** Backend id that produced the snapshot (e.g. "qoder-cn"); optional. */
  provider?: string;
}

/** sessionStatsInline slot extra — render state (host tier flags + the active session's backend usage data). */
export interface SessionStatsInlineSlotProps {
  /** Host mobile tier (<641px): the stats row collapses to the battery-style context chip — extensions should render nothing. */
  isMobile?: boolean;
  /** Host compact tier (641–959px): row width is reserved for the context percentage — extensions should render nothing. */
  isCompact?: boolean;
  /** Latest-run backend usage of the active session (null/absent = nothing to show). */
  backendUsage?: BackendUsageSnapshot | null;
  /** Backend source of the active session (e.g. "qoder"); absent for native pi sessions. */
  backendSource?: string;
}

/** sessionInfoPanel slot extra — the session-info popover's "remaining quota" section. */
export interface SessionInfoPanelSlotProps {
  /** Model provider of the current session (the provider-usage panel pins it on top). */
  currentProviderId?: string | null;
  /** Model id currently shown by the chat (binds model-scoped controls). */
  currentModelId?: string | null;
  /** Backend/agent tag of the selected session (e.g. "qoder", "qodercn"). */
  agent?: string | null;
  /** Latest-run backend usage (same source as the stats-row chip); absent/null = account-quota block hidden. */
  backendUsage?: BackendUsageSnapshot | null;
  /** Backend source of the active session (e.g. "qoder"); absent for native pi sessions. */
  backendSource?: string;
  sessionId?: string | null;
}

export interface ExtSlotContractMap {
  /** Queue panel (de-fork P3): the core → ext live/trash/actions primitives.
   *  Contract defined in lib/composer/queue-api.ts (single implementation of download-export/import-parse);
   *  the queue-manager extension renders the full queue UI through this slot. */
  queuePanel: { props: QueuePanelProps };
  /** Action area at the bottom of the CWD picker dropdown (session-manager: manage the workspace list). */
  workspacePickerActions: { props: WorkspacePickerActionsProps };
  /** Small-screen leading top-bar action (session-manager: new session). The slot is mobile-gated by the host;
   *  starting the session goes through the "pi-web.newSession" client service (setCwd). */
  topbarMobileLeading: { props: TopbarMobileLeadingProps };
  /** Chat input model button takeover (the model-wizard extension). */
  modelSelector: { props: ModelSelectorSlotProps };
  /** Action area at the bottom of the model-selector dropdown (the model-wizard extension's manage-models entry). */
  modelSelectorFooter: { props: ModelSelectorFooterSlotProps };
  /** Settings "Models" tab takeover (the model-wizard extension). */
  settingsModels: { props: SettingsModelsSlotProps };
  /** Feature block at the top of the settings Agents page (the subagents extension). */
  settingsAgentsFeature: { props: SettingsAgentsFeatureSlotProps };
  /** Full-page takeover of the settings "Subagents" tab (the subagents extension). */
  settingsAgents: { props: SettingsAgentsSlotProps };
  /** Workspace terminal tab content takeover (the terminal extension). */
  terminalDock: { props: TerminalDockSlotProps };
  /** Mobile model-info leading position (the context-meter extension's context ratio bar; context-meter plan §4.2). */
  modelInfoLead: { props: ModelInfoLeadSlotProps };
  /** Desktop position left of the compact button (the context-meter extension; same contract as ModelInfoLeadSlotProps, isMobile always absent = desktop). */
  compactLead: { props: ModelInfoLeadSlotProps };
  /** Session request card (agent-capability UI de-coring): takeover seam for the interaction-primitive / tool-authorization /
   *  captcha floating cards (the session-cards extension, the zcode agent adapter client, etc.). Routing/fallback:
   *  agent-capability-UI extension plan §2.1. */
  sessionRequestCard: { props: SessionRequestCardSlotProps };
  /** Extension picker row on the new-session welcome page (session-manager branch/worktree picker). */
  newSessionSelectors: { props: NewSessionSelectorSlotProps };
  /** Welcome page Workspace selector takeover (session-manager's projects menu); native <select> when unregistered. */
  newSessionWorkspacePicker: { props: NewSessionWorkspacePickerSlotProps };
  /** Top/bottom widget area of the new-session welcome page (built-in recent sessions / extension widgets; mobile-desktop widget semantics). */
  noWorkspaceGuide: { props: NoWorkspaceGuideSlotProps };
  newSessionWidgets: { props: NewSessionWidgetSlotProps };
  /** Inline trailing indicators inside the session-info stats button (aiti-sysmon CPU/memory chips). */
  sessionStatsInline: { props: SessionStatsInlineSlotProps };
  /** "Remaining quota" section of the session-info popover (the provider-usage extension's panel + account-quota details). */
  sessionInfoPanel: { props: SessionInfoPanelSlotProps };
  /** End of the assistant message content area (the git-trace extension: change-file lines captured by trace;
   *  git-trace message-files extension plan §3.2). */
  assistantMessageFooter: { props: AssistantMessageFooterSlotProps };
  /** Action row of an expanded tool call card (the command-log extension: Log / download / estimate actions). */
  toolCallActions: { props: ToolCallActionsSlotProps };
  // sidebarProjects: full-column SessionSidebar takeover (session-manager SidebarClone, props passed through in full) —
  // the contract is SessionSidebarProps itself (not in this map; loose object pass-through).
}

/** Slot props type taken from the contract (undeclared → loose object). */
export type ExtSlotProps<S extends ExtSlotName> =
  S extends keyof ExtSlotContractMap
    ? ExtSlotContractMap[S] extends { props: infer P } ? P : Record<string, never>
    : Record<string, unknown>;

/** Slot props extended with the host built-ins (host built-ins + extension declarations merged). */
export type ExtSlotPropsWithBuiltIn<S extends ExtSlotName> =
  { currentSession?: { id: string; cwd: string; name?: string; firstMessage?: string } | null } & ExtSlotProps<S>;

/**
 * i18n type contract (DSH LocaleNamespaceMap feedback): once an extension declares
 * its key table, the key parameter of ctx.t(key) becomes type-checked.
 *
 *   declare module "pi-web-ext/ext" {
 *     interface LocaleNamespaceMap { "my-extension": { "inspect.start": string } }
 *   }
 */
// The empty interface is the module augmentation merge anchor (same as the DSH LocaleNamespaceMap).
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface LocaleNamespaceMap {}

/**
 * Paragraph-click takeover extension point (the host stays thin on message-click recognition).
 *
 * An extension (the message-interaction extension) registers a handler; when the user clicks a
 * message paragraph the core hands the paragraph's plain text + context + anchor rect to every
 * handler (there can be several; the message-interaction extension is the primary taker).
 * Recognition / popup rendering / actions / closing all live in the extension; the core only
 * provides: clickable paragraphs + click event broadcast + the setInline mount point (renders
 * extension nodes in-flow after the paragraph; tr rows are auto-ported to body).
 */
export interface ParagraphClickInfo {
  /** Paragraph plain text after render, with block boundaries as newlines (list items,
   *  including nested ones, stay on separate lines; table rows = cells joined with " | "). */
  text: string;
  /** Session cwd (for resolving relative paths) */
  cwd?: string;
  /** Message role ("user" / "assistant" / undefined) */
  messageRole?: string;
  /** Paragraph anchor (for extension positioning; view coordinates — the extension may listen to scroll/resize to follow) */
  rect: { top: number; left: number; bottom: number; width: number };
  /** Paragraph DOM element (for extensions needing finer positioning/selection/scroll following) */
  element?: HTMLElement;
  /** Stable paragraph identity (generated by useId) — for extension toggle checks / "only one open at a time" dedup */
  paragraphId: string;
  /** Session/message containing the paragraph (reserved; passed through by the message component when the extension needs it, not guaranteed by the core) */
  sessionId?: string;
  messageId?: string;
  /** Inline expansion of the paragraph (rendered in-flow after it; tr rows are auto-ported to body + positioned by the
   *  extension). Note: the core only provides the mount point — positioning/scroll/closing management are all
   *  extension duties. */
  setInline(node: ReactNode | null): void;
  /** Close this paragraph's inline expansion (the extension calls the old paragraph's close before opening a new one) */
  close(): void;
}

/** Candidate tags for paragraph clicks (semantic blocks the core render shell supports; default p/li/tr) */
export type ClickableTag = "p" | "li" | "tr" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6";

/** Paragraph click handler. May carry a hint: the paragraph hover tooltip text (the visual contract of the
 *  core-rendered tip; the text is supplied by the extension — e.g. the message-interaction extension's
 *  "click to quote-reply"; no hint means no tooltip is shown).
 *  tags: declares the semantic block tags that need clicks (defaults to ["p","li","tr"] when undeclared) —
 *  new scenarios (e.g. headings h1-h6) take effect as soon as the extension declares them, no core change needed. */
export type ParagraphClickHandler = ((info: ParagraphClickInfo) => void) & { hint?: string; tags?: ClickableTag[] };

/** Input to the pre-fork gate (context at the moment the fork is initiated). position follows the pi convention:
 *  "before" = branch from before this entry (/fork semantics); "at" = clone including this entry (/clone). */
export interface SessionForkGateInfo {
  /** Agent session id (composite id, consistent with /api/agent/[id]) */
  sessionId: string;
  /** Session file path (not always available client-side; when absent the extension can resolve it server-side via sessionId) */
  sessionFile?: string;
  /** Entry id of the fork branch point */
  entryId: string;
  position: "before" | "at";
  /** The message turns cut away by "edit from here" (the edited message M and every later user message's entryId),
   *  in session order. Extensions use it to scope the rollback range precisely (including the edited turn) rather
   *  than just the ops after entryId (edit-here reverse-rollback plan). */
  cutUserEntryIds?: string[];
}

/** "Edit & resend" pre-gate (e.g. the git-trace extension's three rollback options): return true to allow; false or a
 *  thrown error cancels this marking. Registered via the client ctx.registerSessionForkGate (the bus lives in
 *  lib/ext/fork-gates.ts; consumption point: components/ChatWindow.handleEditFromHereMark before marking
 *  "edit from here"; forking a new session leaves the original untouched and does not trigger this gate). */
export type SessionForkGate = (info: SessionForkGateInfo) => Promise<boolean>;

/** Capability takeover declarations: once an extension declares one, the core hides the matching built-in UI/behavior
 *  and the extension takes over fully. Capability names are a stable contract between core and extensions (not
 *  extension ids) — when adding a capability, register it in EXT_PROVIDES and update the docs (AGENTS.md). */
export const EXT_PROVIDES = {
  /** Session delete: once declared, the sidebar hides the built-in delete button (the delete flow is taken over by the extension, e.g. archive first, then delete on the archive record). */
  sessionDelete: "session-delete",
  /** External agent session source: once declared, session-manager auto-discovers this extension and calls its
   *  api hook in-process to pull the normalized agent-source/manifest|list|session session data. */
  sessionAgentSource: "session-agent-source",
  /** Queue panel: once declared, ChatInput hides the fallback banner and the extension renders the full queue UI through the queuePanel slot. */
  queuePanel: "queue-panel",
} as const;

export type ExtProvidesName = (typeof EXT_PROVIDES)[keyof typeof EXT_PROVIDES];

/**
 * One default keybinding declared by an extension's `package.json`
 * (`piWeb.keybindings`). Additive to protocol 1.0: fields a host does not know
 * are ignored, and an entry that fails validation is skipped with a diagnostic
 * rather than failing the extension.
 *
 * The chord fields mirror VS Code: `key` applies to every platform, and
 * `mac` / `win` / `linux` override it. `mod` means Cmd on macOS and Ctrl
 * elsewhere; `[KeyM]` names a physical key for layouts that move the letter.
 */
export interface ExtKeybindingDeclaration {
  /** The action to run: a host action (e.g. `composer.openModelSelector`) or `ext.<extId>.<name>`. */
  command: string;
  key?: string;
  mac?: string;
  win?: string;
  linux?: string;
  /** Context expression; absent means "always". */
  when?: string;
  /** Fire while the key is held (default: first press only). */
  repeat?: boolean;
  /** Display title override (`i18n:<key>` resolved against this extension's table). */
  title?: string;
}

export interface ExtUiDefinition {
  toolbar?: ExtUiItem[];
  sidebar?: ExtUiItem[];
  /** Sidebar bottom quick-action row (same row as the built-in models/skills/plugins). */
  sidebarFooter?: ExtUiItem[];
  sessionTopbar?: ExtUiItem[];
  /** Small-screen leading top-bar action (host renders it only for isMobile, right after the
   *  sidebar toggle; extra = TopbarMobileLeadingProps, data only). */
  topbarMobileLeading?: ExtUiItem[];
  /** Inline trailing indicators inside the session-info stats button (tail of the tokens/cost/context row; e.g. the sysmon extension's CPU/memory chips).
   *  Contract: inline content only — no block elements or nested interactive elements (renders inside a <button>; clicks bubble and open the
   *  session panel, which is expected). extra = SessionStatsInlineSlotProps (tier flags + backend usage data; extension decides whether to render).
   *  Declarers must load immediately (clientImmediately !== false): the slot mounts on first paint and the host auto-materializes only
   *  immediate extensions on always-mounted slots (components/ext-client-loader.ts pendingForSlotAuto) — a lazy declarer would never render. */
  sessionStatsInline?: ExtUiItem[];
  /** "Remaining quota" section of the session-info popover (provider-usage extension: provider balances + account-quota details; empty slot = section hidden). */
  sessionInfoPanel?: ExtUiItem[];
  sessionRowActions?: ExtUiItem[];
  /** Per-session-row meta (second line · end of spinner/message count; e.g. the plan-tracking extension's plan binding badge + front-matter tags). */
  sessionRowMeta?: ExtUiItem[];
  /** Full takeover of the left "Projects" session list (session-manager SidebarClone). */
  sidebarProjects?: ExtUiItem[];
  /** Full takeover of the left sidebar (AppShell-level sidebarContent; session-manager SidebarContentDock, unified dock plan §3.2). */
  sidebarContent?: ExtUiItem[];
  dialogs?: ExtUiItem[];
  banners?: ExtUiItem[];
  pages?: ExtUiItem[];
  fileViewer?: ExtUiItem[];   // File view/edit takeover items (springboard-rendered by the core FileViewer; items need a match predicate to take effect)
  pathPicker?: ExtUiItem[];   // Directory-picker capability items (springboard-rendered by the core top bar's "open folder"; items carry render({path,onSelect}))
  chatInputTop?: ExtUiItem[];
  /** Control row under the input box (desktop) / bottom action area of the mobile + sheet:
   *  compact/stop/import plus the timeline / run-status entries. Always mounted, so lazy
   *  extensions declare a static icon entry here — the host draws it as a 32×32 icon button
   *  BEFORE the client materializes (zero-bundle placeholder); a click materializes and then
   *  runs meta.onClick / the registered item's meta.onClick. The registered item must reuse
   *  the same id (two-stage entry contract, same as toolbar) or a second button appears. */
  composerTools?: ExtUiItem[];
  /** Registration-only variants of the composer's primary send/continue button (long-press / hover menu).
   *  Items carry ComposerPrimaryVariantMeta; the host renders the menu and owns the gesture. */
  composerPrimaryVariants?: ExtUiItem[];
  /** Action row of an expanded tool-call card (render-type; extra = ToolCallActionsSlotProps,
   *  data only). The row mounts on first expansion, so lazy declarers materialize then
   *  (INTERACTIVE_SLOTS in ext-client-loader). */
  toolCallActions?: ExtUiItem[];
  /** Command catalog — catalog-type slot like "dialogs" (no render point anywhere): items live in the
   *  registry only, consumed by aiti-app-center (action cards) and the input command hints. Pure
   *  command declarations (label + meta.onClick) that occupy no UI slot. */
  commands?: ExtUiItem[];
  /** Floating-dock extension v0.5.0: dock block below the sidebar file area (host DockSection collapsed container; float plan §4.2). */
  sidebarExplorerDock?: ExtUiItem[];
  /** Floating-dock extension v0.5.0: right-column dock block — each item derives a TabBar tab (float plan §4.3). */
  rightFileDock?: ExtUiItem[];
  /** Floating-dock extension v0.5.1: left sidebar "Tasks" block (float plan §4.4.2). */
  sidebarTasks?: ExtUiItem[];
  modelSelector?: ExtUiItem[];  // Chat input model button takeover items (springboard-rendered by the core ChatInput; once registered, replaces the native ModelSelector)
  settingsModels?: ExtUiItem[]; // Settings panel "Models" tab takeover items (springboard-rendered by the core SettingsPanel; once registered, replaces the native ModelsConfig)
  /** Extension pickers between Workspace×Backend on the new-session welcome page (render-type; extra = NewSessionSelectorSlotProps). */
  newSessionSelectors?: ExtUiItem[];
  /** Welcome page Workspace selector takeover (render-type; extra = NewSessionWorkspacePickerSlotProps).
   *  Once a renderable item registers it replaces the native <select>; unregistered → native fallback. */
  newSessionWorkspacePicker?: ExtUiItem[];
  /** Pre-creation preparer pipeline for new sessions (registration-type; meta.prepare({cwd}) => NewSessionPrepareResult). */
  newSessionPreparers?: ExtUiItem[];
  /** Top/bottom widget area of the new-session welcome page (render-type; meta = NewSessionWidgetMeta declares areas/size). */
  newSessionWidgets?: ExtUiItem[];
  /** Take over built-in capabilities (see EXT_PROVIDES): e.g. ["session-delete"] makes the core hide the sidebar's built-in delete button. */
  provides?: string[];
  /** Other extension ids this extension's client bundle depends on (startup-graph inject edges: parallel prefetch /
   *  load-order hints, informational — load correctness never depends on it; only affects prefetch scheduling and
   *  HMR diff display). */
  clientDependsOn?: string[];
  /** Lazy-load declaration: when false, this extension's client bundle is not materialized during startup —
   *  it is fetched and registered only when rendering first reaches a UI slot it declared (on-demand load,
   *  DSH immediately feedback). */
  clientImmediately?: boolean;
  /** Lazy-trigger credential (paired with clientImmediately:false): for extensions with no ui[slot][] static items
   *  whose render surface is delivered to consumer extensions via a client service (e.g. app-center →
   *  session-manager orchestrator), the consumer deterministically ensureMaterialized at an always-mounted mount
   *  point — the "lazy marker ineffective" static diagnostic exempts them (what is exempted is the diagnostic,
   *  not the mechanism: only service-triggered lazy extensions without the credential get false-positived). */
  clientLazyVia?: "service";
  /** Opt-in host idle materialization (paired with clientImmediately:false): the host materializes
   *  this lazy extension in the first idle window after boot (ExtSlots scheduleIdleMaterialize —
   *  media/data-saver aware). For extensions whose registration target is another extension or a
   *  window-level registry (e.g. aiti-editor's provider registry) rather than a host UI slot, and
   *  whose client has no connect side effects. The "lazy marker ineffective" diagnostic exempts
   *  them (deterministic trigger, same class as clientLazyVia). Boot never awaits this: first-paint
   *  cost is untouched; only the idle window pays the fetch. */
  prefetchOnIdle?: boolean;
  /** Per-locale message table looked up via the client ctx.t(key, params). */
  i18n?: Record<string, Record<string, string>>;
}

export interface PiWebExtension {
  id: string;
  name: string;
  /**
   * Deprecated as a hand-written field: the version source of truth is
   * package.json (the release flow maintains it). The registry falls back to
   * this entry value only when package.json has none — new extensions must
   * not declare it (hand-written values historically drifted stale vs the
   * package version).
   */
  version?: string;
  server?: ExtServerHooks & { agent?: ExtAgentHooks };
  ui?: ExtUiDefinition;
  /** Relative path (from the extension dir) to a prebuilt ESM client bundle. */
  client?: string;
  /** Short icon/emoji (e.g. "🧰") or an icon file path relative to the extension dir (e.g. "icon.svg", lucide line style); optional. */
  icon?: string;
  /**
   * App-center category tag (consumed by the app-center extension; single tag-style value). When the value is one of
   * the app center's internal category ids (session/code/ai/auto/debug/ui/system/other) a localized label is shown;
   * other values display verbatim as custom categories; absent falls to the default category other. Item-level
   * (meta.category / ui item category) and feature-level tags take precedence over this value.
   */
  category?: string;
  /**
   * Search keywords / aliases for the whole extension (optional, passed through on `manifest()`). The app center
   * merges them into every card's search haystack (bilingual names, abbreviations, domain words), so extensions
   * declare their own vocabulary instead of being listed in the app center's override table. Item-level
   * `keywords` (ui items / features) stay separate and take precedence per entry.
   */
  keywords?: string[];
  /**
   * One-line extension description (input side: entry declaration, optional). The app center's info sheet reads it;
   * absent → the host falls back to the extension's package.json `description`. Passed through on `manifest()`.
   */
  description?: string;
  /** Feature management declaration: the list of features the extension exposes that users can enable/disable (see ExtFeature). */
  features?: ExtFeature[];
  /**
   * Default keybindings declared with the extension (protocol 1.0 additive
   * field, also readable from `package.json`'s `piWeb.keybindings`). They are
   * part of the client manifest, so a key works on the first frame — before the
   * extension's own bundle is fetched. Disabling the extension removes them.
   */
  keybindings?: ExtKeybindingDeclaration[];
  /**
   * Conflicting-plugin declaration: lists third-party extensions/packages whose functionality conflicts with this
   * extension and must be disabled. When the platform assembles SDK extension load results, any extension whose
   * source package name or path matches an identifier (scoped names in full) is removed entirely (not initialized).
   * Identifiers are npm package names (e.g. "pi-subagents", scoped written as "@scope/name"). The declarer itself
   * lives in the host extension system, naturally isolated from SDK load results.
   */
  conflicts?: string[];
  /**
   * Feature-level hard dependencies (dependency & capability model §2): elements are extension ids **or capability
   * names** (cap.* prefix convention; id matches win). When a dependency is disabled/uninstalled the extension
   * manager shows a warning; an unresolved (missing) one is flagged "dependency unsatisfied" in the extension
   * manager. Declarative only: it does not block loading this extension (§9: avoid declaration conflicts paralyzing
   * features); runtime enforcement is up to the extension probing the manifest itself.
   */
  dependsOn?: string[];
  /**
   * Optional dependencies (npm optionalDependencies semantics): present → the consumer may enable extra
   * functionality; absent/disabled → no effect at all. Purely declarative, triggers no warnings (shown only in
   * the extension manager's detail view).
   */
  optionalDependsOn?: string[];
  /**
   * Server-side startup priority (unified SSE port plan §3-A): higher starts earlier (default 0; the same priority
   * keeps scan order, stable sort). Shutdown is the symmetric reverse (lower priority stops first). Purpose:
   * host infrastructure-level extensions (e.g. the event-bus extension = 100) must finish startup before consuming
   * extensions — the bus's service egress/routes are in place first, and consumers must not spin up their own
   * because the bus arrived late. Only affects start/shutdown order; does not touch dependsOn semantics
   * (which stays a declarative warning).
   */
  startupPriority?: number;
  /**
   * Provided capabilities (capability, multiple implementations): several extensions may declare the same capability,
   * and a consumer's dependsOn can point at the capability name; the platform resolves the effective provider
   * (arbitration: user pin > takeover declarer > newest semver > extension id lexicographic). Convention: capability
   * names carry the "cap." prefix (not enforced; id matches win).
   */
  provides?: string[];
  /**
   * Exclusively taken-over features: multiple declarers of the same feature → conflict; the platform arbitrates a
   * single effective one (same arbitration rules as provides). Does not block loading (providers still load); only
   * arbitrates the effective one + a conflict panel note in the extension manager. Note this differs from
   * ui.provides (EXT_PROVIDES built-in takeovers, a legacy special case) — those are takeover declarations for
   * core built-in capabilities; evolution path in the ext deps-capabilities plan §7.
   */
  takeover?: string[];
  /**
   * Public API declaration: the listed API paths (the path after /api/extensions/<id>/, joined with "/",
   * e.g. "cpu-meter.js") allow cross-origin GET (bypassing request-security's cross-site gate). Purpose:
   * assets/read-only endpoints for "server-side injection into arbitrary pages" (e.g. the standalone script the
   * service-tunnels extension injects) — a cross-origin <script src> carries Sec-Fetch-Site: cross-site with no
   * Origin, so the default gate always blocks it → the browser's ORB blocks it a second time. Security boundary:
   * GET only + exact path match; writes and undeclared paths still go through the default gate.
   */
  publicApi?: string[];
}

/** Extension source roots: local (home) > extra (env middle layer) > dev (dev-exts development layer) > pi-plugin (web extensions shipped in installed pi packages) > bundled (program directory baseline). */
export type ExtensionSource = "user" | "extra" | "dev" | "pi-plugin" | "bundled";

/** A successfully-loaded extension plus its resolved directories. */
export interface LoadedExtension {
  id: string;
  name: string;
  /** package.json version when available, else the entry-declared fallback; undefined when neither exists. */
  version?: string;
  dir: string;
  /** Package root whose package.json describes this extension (pi-plugin source); equals dir for directory-scan sources. */
  packageRoot?: string;
  /** Human-readable discovery location (only set for pi-plugin candidates: settings scope / scanned root). */
  sourceLocation?: string;
  /** Protocol declaration carried by the pi-plugin manifest (piWeb.protocol); falls back to package.json aitiExtProtocol. */
  protocolDeclaration?: string;
  /** Config area (root of dataRoot/<id>/). */
  configDir: string;
  /** Persistent data area (dataRoot/<id>/state/, non-regenerable data; never assume it may be lost). */
  stateDir: string;
  /** Cache area (dataRoot/<id>/cache/, safe to delete wholesale and rebuild). */
  cacheDir: string;
  /** The root actually loaded from (user / extra / dev / pi-plugin / bundled) — with the same name, a higher-priority root shadows lower-priority ones. */
  source: ExtensionSource;
  ext: PiWebExtension;
}

/** Entry exposed in the client manifest. */
export interface ManifestExtension {
  id: string;
  name: string;
  version?: string;
  clientUrl: string | null;
  ui: ExtUiDefinition | null;
  source?: ExtensionSource;
  error?: string;
  icon?: string | null;
  /** Feature-level hard dependency declarations (runtime-probeable: the client gets the full manifest to check whether dependencies/capabilities are satisfied). */
  dependsOn?: string[];
  /** Optional dependency declarations (runtime-probeable: decides whether to enable extra functionality). */
  optionalDependsOn?: string[];
  /** Provided capability declarations. */
  provides?: string[];
  /** Exclusively taken-over feature declarations. */
  takeover?: string[];
  /** App-center category tag (passed through from PiWebExtension.category; absent = untagged). */
  category?: string;
  /** Extension-level search keywords (passed through from PiWebExtension.keywords; absent = none declared).
   *  The app center merges them into every card's search haystack; item-level keywords stay on the items. */
  keywords?: string[];
  /** Extension description (app-center info sheet): entry declaration first, package.json `description` as fallback; absent when neither exists. */
  description?: string;
  /** Default keybindings declared by the extension (registry defaults; the user layer and the core table stack above/under them). */
  keybindings?: ExtKeybindingDeclaration[] | null;
  /** Feature states (extension-manager managed): fetched together when the host client loads; extensions read a shared store, no separate requests. */
  features?: { id: string; type?: "boolean" | "string" | "textlist"; label?: string; description?: string; placeholder?: string; category?: string; enabled: boolean; value?: string }[] | null;
}
