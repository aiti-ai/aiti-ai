/**
 * Session hosting inspection / switching core.
 *
 * The chat UI needs one question answered for the current session: which agent
 * drives it, is it alive, is a turn running, and how is the agent process
 * hosted? This module is the single implementation behind
 * `GET/POST /api/sessions/[id]/hosting`.
 *
 * Hosting vocabulary:
 *   in-process         pi-web hosts the agent through the local RPC child (pi only)
 *   subprocess         a backend-owned child process, dies with pi-web
 *   subprocess-detached same, hosted by an agent-starter wrapper (survives restarts)
 *   tui-bridge         the pi TUI owns the file through the attach bridge
 *   null               cold session (no live process)
 *
 * `agentKind` separates pi (in-process is possible) from external backends
 * (claude/qoder/ACP/...), which only expose the two subprocess modes.
 *
 * The module is dependency-injected (`HostingDeps`) so the state matrix and the
 * switch rules are unit-testable without loading the Next.js module graph.
 */

import type { AgentDirectoryInfo } from "../agent-directories.ts";
import type { ProcessInfo } from "../process-info.ts";

export type HostingMode = "in-process" | "subprocess" | "subprocess-detached";
export type HostingModeState = HostingMode | "external" | "tui-bridge" | null;

export type LocalizedText = string | { en?: string; zh?: string };

export type HostingPreference = {
  mode?: "subprocess" | "subprocess-detached";
  providerType?: string;
  agentKey?: string;
  cwd?: string;
  at?: number;
};

export type LiveRpc = {
  isAlive(): boolean;
  isRunning(): boolean;
};

export type LiveHandle = {
  /** Handle's own id (composite / native). */
  readonly id?: string;
  /** Agent process pid, when the backend exposes one (absent → the badge PID row hides). */
  readonly pid?: number;
  alive(): boolean;
  isRunning?(): boolean;
  dispose?(): Promise<void>;
  /** Optional in-memory history access for hosting restarts. */
  getMessages?(): Promise<unknown[]> | unknown[];
  restoreHistory?(messages: unknown[]): void;
  /** Optional backend bootstrap readiness seam (external providers). */
  waitUntilReady?(): Promise<void>;
  cwd?: string;
  source?: string;
};

export type WrapperEntry = {
  providerType?: string;
  agentKey?: string;
  cwd?: string;
  /** Agent process pid (registry hello-frame backfill). */
  pid?: number;
  /** Wrapper shim pid (orphan hunting). */
  wrapperPid?: number;
};

export type WrapperProbe = {
  describe(sessionId: string): WrapperEntry | undefined;
  holds(sessionId: string): Promise<boolean>;
  kill(sessionId: string, signal?: string): Promise<boolean>;
  /** Read-only writer count of the detached wrapper (undefined = wrapper dead / no answer / legacy). */
  writers?(sessionId: string): Promise<number | undefined>;
};

export type HostingProvider = {
  type: string;
  label?: string;
  detachable?: boolean;
  /** false = provider cannot safely restart its native session (read-only switch). */
  hostingSwitch?: boolean;
};

export type HostingDeps = {
  resolveSessionPath(id: string): Promise<string | null>;
  readSessionHeader(file: string): unknown;
  findBridgeSessionFileById(id: string): Promise<string | null>;
  getRpcSession(id: string): LiveRpc | undefined;
  getHandle(id: string): LiveHandle | undefined;
  getWrapperStarter(): Promise<WrapperProbe | undefined>;
  getBridgeRunningIds(): string[];
  /** TUI bridge connector pid for a session file (undefined = not bridged / process gone). */
  bridgePid?(sessionFile: string): number | undefined;
  getDetachedPreference(id: string): HostingPreference | undefined;
  setDetachedPreference(id: string, meta: HostingPreference): void;
  clearDetachedPreference(id: string): void;
  detachSupport(): Promise<{ available: boolean; runner?: string; reason?: string }>;
  findProvidersForAgent(agent: string): HostingProvider[];
  getProvider(type: string): { label?: string } | undefined;
  startRpcSession(id: string, sessionFile: string, cwd?: string, options?: Record<string, unknown>): Promise<unknown>;
  createSessionHandle(options: Record<string, unknown>): Promise<unknown>;
  stopIdleRpcSession(id: string, opts?: { force?: boolean; timeoutMs?: number }): Promise<"stopped" | "running" | "not-alive" | "missing" | "still-alive">;
  /** Destroy a live rpc session regardless of its running state (force stop path; never throws). */
  destroyRpcSession(id: string): "destroyed" | "missing";
  removeHandle(id: string): void;
  /** Register an existing handle under an additional lookup key (native / page id). */
  aliasHandle(id: string, handle: unknown): void;
  /** Every handle currently in the store (key + handle). */
  listHandles(): Array<[string, LiveHandle]>;
  /** Stop any agent-starter wrapper holding this session (even when the cached mode says direct). */
  killWrapperFor(sessionId: string): Promise<"none" | "killed" | "failed">;
  /** Source-index history (session-manager) for a resumed external session. */
  sourceHistory(agent: string, nativeSessionId: string): Promise<unknown[]>;
  /** Seed a provider handle from source-shaped history. */
  seedHistory(handle: unknown, messages: unknown[]): void;
  /** Preserve the captured full history for read routes. */
  rememberHistory(ids: string[], messages: unknown[]): void;
  /** Open an external session through the same path as a cold reopen. */
  openExternalSession?(
    compositeId: string,
    options: Record<string, unknown>,
  ): Promise<unknown>;
  /** Wait for a freshly created handle's backend bootstrap; false = not alive. */
  waitReady(handle: unknown): Promise<boolean>;
  /** Current model of a live handle (carried across a hosting restart). */
  modelOf(handle: unknown): { provider?: string; id?: string } | undefined;
  /** In-memory history of a live handle (captured before stopping it). */
  historyOf(handle: unknown): Promise<unknown[]>;
  /** Replace a new handle's partial history with the captured one. */
  restoreHistory(handle: unknown, messages: unknown[]): void;
  /** Release any durable single-writer claim on the file before an in-process start. */
  releaseOwnership(sessionFile: string, sessionId: string): Promise<boolean>;
  agentDescriptor(agent: string): {
    extId?: string;
    label?: LocalizedText;
    dependencyHint?: LocalizedText;
    description?: LocalizedText;
  } | undefined;
  /** Existing important directories of the agent (Agent Badge tag cloud). */
  agentDirectories?(agent: string, ctx: { extId?: string }): AgentDirectoryInfo[];
  /** Process start time + RSS for the badge's PID row (best-effort). */
  processInfo?(pid: number): Promise<ProcessInfo | undefined>;
};

export type HostingModeOption = {
  mode: HostingMode;
  available: boolean;
  reason?: string;
};

export type HostingInfo = {
  ok: true;
  sessionId: string;
  nativeSessionId: string;
  sessionFile?: string;
  cwd?: string;
  agent: string;
  /** pi can also run in-process; external backends only host subprocesses. */
  agentKind: "pi" | "external";
  agentLabel?: LocalizedText;
  agentHint?: LocalizedText;
  agentDescription?: LocalizedText;
  providerType?: string;
  providerLabel?: string;
  alive: boolean;
  running: boolean;
  /** Live agent process pid; in-process mode reports the pi-web host pid. Absent when cold/unknown. */
  pid?: number;
  /** Detached mode only: the wrapper shim process pid. */
  wrapperPid?: number;
  mode: HostingModeState;
  detached: boolean;
  /** Multi-writer sharing: attached instance/writer count of the detached wrapper. */
  writers?: number;
  detachedPreference: boolean;
  nextStartMode: HostingMode;
  runner?: string;
  detachAvailable: boolean;
  detachReason?: string;
  switchSupported: boolean;
  switchDisabledReason: "running" | "external" | "tui-bridge" | "unsupported" | null;
  modes: HostingModeOption[];
  /** Existing important directories; absent when none are known/found. */
  directories?: AgentDirectoryInfo[];
  /** Best-effort process start time + RSS for `pid`. */
  processInfo?: ProcessInfo;
};

export type SwitchResult = {
  ok: true;
  mode: HostingMode;
  info: HostingInfo;
};

export type StopResult = {
  ok: true;
  info: HostingInfo;
};

export class HostingError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "HostingError";
    this.status = status;
    this.code = code;
  }
}

type SessionHeaderLike = {
  extId?: unknown;
  agent?: unknown;
  cwd?: unknown;
};

function readHeader(deps: HostingDeps, file: string): SessionHeaderLike | null {
  try {
    const value = deps.readSessionHeader(file);
    return value && typeof value === "object" ? (value as SessionHeaderLike) : null;
  } catch {
    return null;
  }
}

/**
 * Canonical composite id: collapses a repeated agent prefix
 * ("qodercn:qodercn:<uuid>" → "qodercn:<uuid>"). The repeated prefix is a
 * client round-trip artifact, never part of a native session id; storing it as
 * a handle key or placeholder extId makes the same backend session appear under
 * two ids (duplicate sidebar rows, prompts routed to a handle whose id the
 * backend cannot parse).
 */
export function canonicalCompositeId(id: string): string {
  const colon = id.indexOf(":");
  if (colon <= 0) return id;
  const agent = id.slice(0, colon);
  let sid = id.slice(colon + 1);
  const repeated = `${agent}:`;
  while (sid.startsWith(repeated)) sid = sid.slice(repeated.length);
  return sid ? `${agent}:${sid}` : id;
}

/** Composite-id / placeholder-header identity resolution (no filesystem assumption). */
export function resolveSessionIdentity(id: string, header: SessionHeaderLike | null): {
  agent: string;
  nativeSessionId: string;
  external: boolean;
} {
  const colon = id.indexOf(":");
  if (colon > 0) {
    const prefix = id.slice(0, colon);
    // A client can round-trip a composite id through another prefixing layer
    // ("qodercn:qodercn:<uuid>"). The repeated prefix is not part of the native
    // session id; forwarding it breaks session/load and the preference/cache keys.
    let native = id.slice(colon + 1);
    const repeated = `${prefix}:`;
    while (native.startsWith(repeated)) native = native.slice(repeated.length);
    // "pi:<uuid>" is a local pi reference, not an external agent.
    if (prefix === "pi") {
      return { agent: "pi", nativeSessionId: native, external: false };
    }
    return { agent: prefix, nativeSessionId: native, external: true };
  }
  const extId = typeof header?.extId === "string" ? header.extId : "";
  const extColon = extId.indexOf(":");
  if (extColon > 0) {
    const agent = extId.slice(0, extColon);
    let native = extId.slice(extColon + 1);
    const repeated = `${agent}:`;
    while (native.startsWith(repeated)) native = native.slice(repeated.length);
    return { agent, nativeSessionId: native, external: true };
  }
  const headerAgent = typeof header?.agent === "string" && header.agent ? header.agent : "pi";
  return { agent: headerAgent, nativeSessionId: id, external: headerAgent !== "pi" };
}

function pickProvider(
  deps: HostingDeps,
  agent: string,
  preferredType?: string,
  requireDetachable = false,
): HostingProvider | undefined {
  const providers = deps.findProvidersForAgent(agent).filter((p) => !requireDetachable || p.detachable === true);
  if (preferredType) {
    const preferred = providers.find((p) => p.type === preferredType);
    if (preferred) return preferred;
  }
  return providers[0];
}

function providerLabelOf(deps: HostingDeps, type?: string): string | undefined {
  if (!type) return undefined;
  try {
    return deps.getProvider(type)?.label;
  } catch {
    return undefined;
  }
}

async function detachProbe(deps: HostingDeps): Promise<{ available: boolean; runner?: string; reason?: string }> {
  try {
    return await deps.detachSupport();
  } catch (err) {
    return { available: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/** Best-effort agent pid from a live handle: a direct `pid` field or the wrapped RPC child process. */
function pidOfHandle(handle: LiveHandle | undefined): number | undefined {
  if (!handle) return undefined;
  const candidate = handle as { pid?: unknown; child?: { pid?: unknown } };
  if (typeof candidate.pid === "number" && candidate.pid > 0) return candidate.pid;
  const childPid = candidate.child?.pid;
  return typeof childPid === "number" && childPid > 0 ? childPid : undefined;
}

/**
 * Inspect one session. Read-only: never attaches a wrapper, never starts a
 * runtime, never mutates a preference marker.
 */
export async function describeHostingWith(deps: HostingDeps, id: string): Promise<HostingInfo> {
  if (!id || typeof id !== "string") {
    throw new HostingError(400, "invalid_session", "session id is required");
  }

  const sessionFile = await deps.resolveSessionPath(id).catch(() => null);
  const header = sessionFile ? readHeader(deps, sessionFile) : null;
  const identity = resolveSessionIdentity(id, header);
  const nativeId = identity.nativeSessionId;

  const rpc = deps.getRpcSession(nativeId) ?? (nativeId !== id ? deps.getRpcSession(id) : undefined);
  const rpcAlive = !!rpc && rpc.isAlive();
  const rpcRunning = rpcAlive && rpc.isRunning();

  const handle = deps.getHandle(nativeId) ?? (nativeId !== id ? deps.getHandle(id) : undefined);
  const handleAlive = !!handle && handle.alive();
  const handleRunning = handleAlive && typeof handle.isRunning === "function" && handle.isRunning() === true;

  const piLocal = !identity.external && identity.agent === "pi";
  const bridgeFile = piLocal && !id.includes(":") ? await deps.findBridgeSessionFileById(nativeId).catch(() => null) : null;
  const bridgeRunning = piLocal && deps.getBridgeRunningIds().includes(nativeId);

  const wrapper = await deps.getWrapperStarter().catch(() => undefined);
  const wrapperEntry = wrapper ? wrapper.describe(nativeId) : undefined;
  const detachedAlive = !!wrapperEntry && !!wrapper && await wrapper.holds(nativeId).catch(() => false);
  // Multi-writer hosting: how many instances share this detached agent right now.
  const detachedWriters = detachedAlive && wrapper?.writers
    ? await wrapper.writers(nativeId).catch(() => undefined)
    : undefined;

  const support = await detachProbe(deps);
  const preference = deps.getDetachedPreference(nativeId);
  const provider = piLocal
    ? pickProvider(deps, "pi", preference?.providerType, true)
    : pickProvider(deps, identity.agent, handle?.source ?? preference?.providerType, false);
  const detachableProvider = piLocal
    ? provider
    : pickProvider(deps, identity.agent, provider?.type ?? preference?.providerType, true);

  let mode: HostingModeState = null;
  if (bridgeFile) mode = "tui-bridge";
  else if (rpcAlive) mode = "in-process";
  else if (detachedAlive) mode = "subprocess-detached";
  else if (handleAlive) mode = "subprocess";

  let providerType: string | undefined;
  if (mode === "in-process") providerType = "local";
  else if (mode === "subprocess-detached") providerType = wrapperEntry?.providerType;
  else if (mode === "subprocess") providerType = handle?.source;
  else if (mode === "tui-bridge") providerType = "aiti-attach-agent/attach";
  else if (mode === null) {
    if (!piLocal) providerType = preference?.providerType ?? provider?.type;
    else if (preference) providerType = preference.providerType;
  }

  const alive = rpcAlive || handleAlive || detachedAlive || !!bridgeFile;
  const running = rpcRunning || handleRunning || bridgeRunning;

  // Process identity for the badge panel: the agent pid when the hosting layer
  // knows one, the pi-web host pid for in-process, the TUI connector pid for
  // bridge mode. Cold sessions have no process → the field stays absent.
  const pid = mode === "in-process"
    ? process.pid
    : mode === "subprocess-detached"
      ? (typeof wrapperEntry?.pid === "number" && wrapperEntry.pid > 0 ? wrapperEntry.pid : pidOfHandle(handle))
      : mode === "subprocess"
        ? pidOfHandle(handle)
        : mode === "tui-bridge"
          ? (bridgeFile ? deps.bridgePid?.(bridgeFile) : undefined)
          : undefined;
  const wrapperPid = mode === "subprocess-detached"
    && typeof wrapperEntry?.wrapperPid === "number" && wrapperEntry.wrapperPid > 0
    ? wrapperEntry.wrapperPid
    : undefined;

  const cwd = (typeof header?.cwd === "string" && header.cwd)
    || (wrapperEntry?.cwd)
    || (handle?.cwd)
    || undefined;

  const descriptor = (() => {
    try {
      return deps.agentDescriptor(identity.agent);
    } catch {
      return undefined;
    }
  })();

  const directories = (() => {
    try {
      return deps.agentDirectories?.(identity.agent, { extId: descriptor?.extId });
    } catch {
      return undefined;
    }
  })();

  const processInfo = pid !== undefined && deps.processInfo
    ? await deps.processInfo(pid).catch(() => undefined)
    : undefined;

  const modes: HostingModeOption[] = [
    {
      mode: "in-process",
      available: piLocal,
      ...(piLocal ? {} : { reason: "only_pi" }),
    },
    {
      mode: "subprocess",
      available: !!provider,
      ...(provider ? {} : { reason: "no_provider" }),
    },
    {
      mode: "subprocess-detached",
      available: !!detachableProvider && support.available,
      ...(detachableProvider ? {} : { reason: "no_provider" }),
      ...(detachableProvider && !support.available ? { reason: "detach_unavailable" } : {}),
    },
  ];

  const switchSupported = mode !== "tui-bridge"
    && (piLocal || (!!detachableProvider && detachableProvider.hostingSwitch !== false));
  let switchDisabledReason: HostingInfo["switchDisabledReason"] = null;
  if (mode === "tui-bridge") switchDisabledReason = "tui-bridge";
  else if (running) switchDisabledReason = "running";
  else if (!piLocal && (!detachableProvider || detachableProvider.hostingSwitch === false)) switchDisabledReason = "external";
  else if (!switchSupported) switchDisabledReason = "unsupported";

  const detachedPreference = !!preference && preference.mode !== "subprocess";
  let nextStartMode: HostingMode;
  if (preference) nextStartMode = preference.mode === "subprocess" ? "subprocess" : "subprocess-detached";
  else if (piLocal) nextStartMode = "in-process";
  else nextStartMode = provider?.detachable ? "subprocess-detached" : "subprocess";

  return {
    ok: true,
    sessionId: id,
    nativeSessionId: nativeId,
    ...(sessionFile ? { sessionFile } : {}),
    ...(cwd ? { cwd } : {}),
    agent: identity.agent,
    agentKind: piLocal ? "pi" : "external",
    agentLabel: descriptor?.label ?? identity.agent,
    ...(descriptor?.dependencyHint ? { agentHint: descriptor.dependencyHint } : {}),
    ...(descriptor?.description ? { agentDescription: descriptor.description } : {}),
    ...(providerType ? { providerType } : {}),
    ...(providerLabelOf(deps, providerType) ? { providerLabel: providerLabelOf(deps, providerType) } : {}),
    alive,
    running,
    ...(pid !== undefined ? { pid } : {}),
    ...(wrapperPid !== undefined ? { wrapperPid } : {}),
    mode,
    detached: detachedAlive,
    ...(detachedAlive && detachedWriters !== undefined ? { writers: detachedWriters } : {}),
    detachedPreference,
    nextStartMode,
    ...(support.runner ? { runner: support.runner } : {}),
    detachAvailable: support.available,
    ...(support.reason ? { detachReason: support.reason } : {}),
    switchSupported,
    switchDisabledReason,
    modes,
    ...(directories && directories.length ? { directories } : {}),
    ...(processInfo ? { processInfo } : {}),
  };
}

async function stopLiveIdle(deps: HostingDeps, info: HostingInfo, opts?: { force?: boolean }): Promise<void> {
  const force = opts?.force === true;
  const rpc = deps.getRpcSession(info.nativeSessionId) ?? deps.getRpcSession(info.sessionId);
  if (rpc?.isAlive()) {
    if (rpc.isRunning() && force) {
      // Force stop: abandon the running turn outright — destroy the wrapper
      // (abortBash + cancelExtensionUi + dispose) instead of the graceful
      // idle-only shutdown. This is the stop button's last-resort path for a
      // turn that can no longer be unwound (e.g. a tool execute blocked
      // forever on a UI answer).
      deps.destroyRpcSession(info.nativeSessionId);
    } else if (rpc.isRunning()) {
      throw new HostingError(409, "session_running", "the session is running; stop the current turn before switching hosting");
    } else {
      const verdict = await deps.stopIdleRpcSession(info.nativeSessionId);
      if (verdict === "running") {
        throw new HostingError(409, "session_running", "the session is running; stop the current turn before switching hosting");
      }
      if (verdict === "still-alive" && !force) {
        throw new HostingError(503, "stop_failed", "the current in-process runtime did not stop");
      }
      // still-alive under force: fall through — handle removal + wrapper kill below
    }
  }

  // Purge every handle/alias for this native id (composite ids differ by caller).
  const native = info.nativeSessionId;
  const targets = new Set([native, info.sessionId]);
  for (const [key, handle] of deps.listHandles()) {
    const matches = targets.has(key)
      || targets.has(handle.id ?? "")
      || (native && (key.endsWith(`:${native}`) || (handle.id ?? "").endsWith(`:${native}`)));
    if (!matches) continue;
    if (handle.alive() && typeof handle.dispose === "function") {
      try {
        await handle.dispose();
      } catch {
        /* removal below is still required */
      }
    }
    deps.removeHandle(key);
  }
  // The direct-mode handle lookup may have missed aliases; remove the canonical ids too.
  deps.removeHandle(native);
  if (info.sessionId !== native) deps.removeHandle(info.sessionId);
}

/**
 * Stop a session's live agent process (the session file/history is kept).
 *
 * This backs the hosting panel's stop button next to the PID row, and it
 * deliberately does NOT depend on the turn stopping first: a running turn is
 * abandoned outright (force path). The composer's stop can hang forever when
 * a tool execute is blocked on a UI answer (e.g. ask_user with no answerer),
 * and this button exists precisely as the way out of that dead end. Stop goes
 * through the hosting layer — wrapper.kill() (control frame + registry/socket/
 * unit cleanup), handle.dispose(), stopIdleRpcSession() — not a raw pid
 * signal, so no stale registry entries or orphaned wrappers are left behind.
 * TUI-owned sessions must still be stopped in the terminal.
 */
export async function stopHostingWith(deps: HostingDeps, id: string): Promise<StopResult> {
  const info = await describeHostingWith(deps, id);
  if (!info.alive) {
    throw new HostingError(409, "not_alive", "the session has no live process to stop");
  }
  if (info.mode === "tui-bridge") {
    throw new HostingError(409, "tui_bridge", "the session is owned by a TUI terminal; stop it in the terminal");
  }
  await stopLiveIdle(deps, info, { force: true });
  // Even when the cached mode says direct, a stale wrapper may still hold the
  // native session (same rationale as the switch path).
  const wrapperState = await deps.killWrapperFor(info.nativeSessionId);
  if (wrapperState === "failed") {
    throw new HostingError(503, "stop_failed", "the detached agent process did not stop");
  }
  return { ok: true, info: await describeHostingWith(deps, id) };
}

/**
 * Switch one cold/idle pi session to another hosting mode.
 *
 * Running sessions are rejected: the hosting strategy is fixed at spawn time
 * and switching mid-turn would drop the turn. Idle live processes are stopped
 * first, then the target mode is started immediately (the user explicitly
 * asked for a switch, so a preference-only change would look like a no-op).
 */
export async function switchHostingWith(deps: HostingDeps, id: string, mode: HostingMode): Promise<SwitchResult> {
  if (mode !== "in-process" && mode !== "subprocess" && mode !== "subprocess-detached") {
    throw new HostingError(400, "invalid_mode", "mode must be in-process, subprocess, or subprocess-detached");
  }

  const info = await describeHostingWith(deps, id);
  if (!info.switchSupported) {
    if (info.mode === "tui-bridge") {
      throw new HostingError(409, "tui_bridge", "the session is owned by a TUI bridge");
    }
    throw new HostingError(400, "unsupported_agent", `hosting switching is not supported for agent "${info.agent}"`);
  }
  if (info.running) {
    throw new HostingError(409, "session_running", "the session is running; stop the current turn before switching hosting");
  }
  if (mode === "in-process" && info.agentKind !== "pi") {
    throw new HostingError(400, "mode_not_supported", "in-process hosting applies to pi sessions only");
  }
  if (!info.sessionFile && info.agentKind === "pi") {
    throw new HostingError(404, "session_file_missing", "the session has no file to reopen");
  }

  const oldHandle = info.alive ? (deps.getHandle(info.nativeSessionId) ?? deps.getHandle(info.sessionId)) : undefined;
  const oldModel = oldHandle ? deps.modelOf(oldHandle) : undefined;
  const oldHistory = oldHandle ? await deps.historyOf(oldHandle).catch(() => []) : [];
  if (info.alive) await stopLiveIdle(deps, info);
  // Even when the cached mode says direct, a stale wrapper may still hold the
  // native session. Stop it so the replacement process is the only writer.
  {
    const wrapperState = await deps.killWrapperFor(info.nativeSessionId);
    if (wrapperState === "failed") {
      throw new HostingError(409, "stop_failed", "the previous agent process did not stop");
    }
  }
  // External CLIs briefly lock their native session after the old process
  // exits; starting the replacement immediately makes session/load abort
  // (qoder: "The operation was aborted"). Give the lock one short settle pass.
  if (info.alive && info.agentKind !== "pi") {
    await new Promise((resolve) => setTimeout(resolve, 2500));
  }

  if (mode === "in-process") {
    const sessionFile = info.sessionFile;
    if (!sessionFile) {
      throw new HostingError(404, "session_file_missing", "the session has no file to reopen");
    }
    const released = await deps.releaseOwnership(sessionFile, info.nativeSessionId);
    if (!released) {
      throw new HostingError(409, "provider_claim", "a backend still claims this session file; upgrade the backend before switching to in-process");
    }
    deps.clearDetachedPreference(info.nativeSessionId);
    await deps.startRpcSession(info.nativeSessionId, sessionFile, info.cwd, {});
  } else {
    const preference = deps.getDetachedPreference(info.nativeSessionId);
    const provider = info.agentKind === "pi"
      ? pickProvider(deps, "pi", info.detachedPreference ? preference?.providerType : undefined, true)
      : pickProvider(
          deps,
          info.agent,
          info.providerType ?? preference?.providerType,
          mode === "subprocess-detached",
        );
    if (!provider) {
      throw new HostingError(
        400,
        "no_provider",
        info.agentKind === "pi"
          ? "no installed pi backend can host a subprocess for this session"
          : `no installed backend can host "${info.agent}" as a ${mode === "subprocess-detached" ? "detached " : ""}subprocess`,
      );
    }
    if (mode === "subprocess-detached") {
      const support = await detachProbe(deps);
      if (!support.available) {
        throw new HostingError(409, "detach_unavailable", support.reason || "detached hosting is not available on this host");
      }
    } else if (info.agentKind === "pi") {
      deps.clearDetachedPreference(info.nativeSessionId);
    }
    const handleOptions = {
      providerType: provider.type,
      sessionId: info.nativeSessionId,
      ...(info.sessionFile ? { sessionFile: info.sessionFile } : {}),
      ...(info.cwd ? { cwd: info.cwd } : {}),
      ...(oldModel?.id ? { model: oldModel } : {}),
      detach: mode === "subprocess-detached",
    };
    const externalId = `${info.agent}:${info.nativeSessionId}`;
    let created = info.agentKind !== "pi" && deps.openExternalSession
      ? await deps.openExternalSession(externalId, {
          sessionId: info.nativeSessionId,
          ...(info.cwd ? { cwd: info.cwd } : {}),
          ...(oldModel?.id ? { model: oldModel } : {}),
          detach: mode === "subprocess-detached",
        })
      : await deps.createSessionHandle(handleOptions);
    if (!created) throw new HostingError(503, "backend_not_ready", "the external backend did not open the session");
    if (!await deps.waitReady(created)) {
      // A freshly spawned wrapper can briefly report "process exited (signal)"
      // while its child is still starting; the wrapper stays alive. Retry once
      // through the attach path instead of leaving the session unusable.
      deps.removeHandle(info.nativeSessionId);
      if (info.sessionId !== info.nativeSessionId) deps.removeHandle(info.sessionId);
      created = info.agentKind !== "pi" && deps.openExternalSession
        ? await deps.openExternalSession(externalId, {
            sessionId: info.nativeSessionId,
            ...(info.cwd ? { cwd: info.cwd } : {}),
            ...(oldModel?.id ? { model: oldModel } : {}),
            detach: mode === "subprocess-detached",
          })
        : await deps.createSessionHandle(handleOptions);
      if (!await deps.waitReady(created)) {
        throw new HostingError(503, "backend_not_ready", "the backend process stopped while switching hosting");
      }
    }
    // External providers register the handle under its composite id; the page
    // and the wrapper registry address the native/plain id. Alias both before
    // describe() runs, otherwise a live direct child looks cold.
    deps.aliasHandle(info.nativeSessionId, created);
    if (info.sessionId !== info.nativeSessionId) deps.aliasHandle(info.sessionId, created);
    if (oldHistory.length > 0) {
      const newHistory = await deps.historyOf(created).catch(() => []);
      if (newHistory.length < oldHistory.length) deps.restoreHistory(created, oldHistory);
    }
    // The previous process may itself have held only a partial replay; the source
    // index is authoritative for external agents. Seed when it is larger.
    const source = await deps.sourceHistory(info.agent, info.nativeSessionId).catch(() => []);
    if (source.length > 0) {
      const current = await deps.historyOf(created).catch(() => []);
      if (current.length < source.length) deps.seedHistory(created, source);
    }
    const finalHistory = await deps.historyOf(created).catch(() => []);
    const remember = finalHistory.length >= oldHistory.length ? finalHistory : oldHistory;
    if (remember.length > 0) deps.rememberHistory([info.nativeSessionId, info.sessionId], remember);
    if (mode === "subprocess-detached") {
      deps.setDetachedPreference(info.nativeSessionId, {
        mode: "subprocess-detached",
        providerType: provider.type,
        agentKey: info.agent,
        ...(info.cwd ? { cwd: info.cwd } : {}),
      });
    } else if (info.agentKind !== "pi") {
      deps.setDetachedPreference(info.nativeSessionId, {
        mode: "subprocess",
        providerType: provider.type,
        agentKey: info.agent,
        ...(info.cwd ? { cwd: info.cwd } : {}),
      });
    }
  }

  return { ok: true, mode, info: await describeHostingWith(deps, id) };
}
