/**
 * Hosting data client for aiti-agent-badge.
 *
 * - GET /api/sessions/[id]/hosting: agent identity + live hosting snapshot
 * - POST same path: switch a cold/idle pi session's hosting mode
 * - live refresh: aiti-event-bus `running` topic (no polling, no fallback
 *   channel; if the bus is absent the manual refresh button still works)
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { apiUrl, extSvc } from "./host-shim";

export type HostingMode = "in-process" | "subprocess" | "subprocess-detached";
export type HostingModeState = HostingMode | "external" | "tui-bridge" | null;
export type LocalizedText = string | { en?: string; zh?: string };

export type HostingModeOption = {
  mode: HostingMode;
  available: boolean;
  reason?: string;
};

export type AgentDirectoryKind = "config" | "install" | "skills" | "sessions" | "logs" | "data";

export type AgentDirectoryInfo = {
  kind: AgentDirectoryKind;
  path: string;
};

export type ProcessInfo = {
  /** Epoch ms; absent when the platform query failed. */
  startedAt?: number;
  /** Resident set size in bytes; absent when unavailable. */
  rssBytes?: number;
};

/** One backend CLI's cached check snapshot (see /api/agent-cli/check). */
export type AgentCliSnapshot = {
  id: string;
  program: string;
  programArgs?: string[];
  providerTypes?: string[];
  managed?: boolean;
  installHint?: string;
  installedVersion?: string | null;
  latestVersion?: string | null;
  behind?: boolean;
  state?: string;
  inUse?: boolean;
  update?: { runnable: boolean; command?: string };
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
  /** Live agent process pid (in-process mode: pi-web host pid); absent when cold/unknown. */
  pid?: number;
  /** Detached mode only: wrapper shim process pid. */
  wrapperPid?: number;
  mode: HostingModeState;
  /** Multi-writer sharing: attached instance/writer count of the detached wrapper. */
  writers?: number;
  detached: boolean;
  detachedPreference: boolean;
  nextStartMode: HostingMode;
  runner?: string;
  detachAvailable: boolean;
  detachReason?: string;
  switchSupported: boolean;
  switchDisabledReason: "running" | "external" | "tui-bridge" | "unsupported" | null;
  modes: HostingModeOption[];
  /** Existing important directories of the agent; absent when none resolved. */
  directories?: AgentDirectoryInfo[];
  /** Cached CLI check for this backend (versions/update); the panel refreshes it on demand. */
  cli?: AgentCliSnapshot;
  /** Best-effort process start time + RSS for the live pid. */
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

/** Normalized account quota from a backend's get_usage capability (e.g. qoder credits + buckets). */
export type BackendUsage = {
  provider?: string;
  plan?: string;
  buckets?: Array<{ name: string; total?: number; used?: number; remaining?: number; usedPercent?: number }>;
  credits?: { remaining?: number; used?: number; usedPercent?: number; unit?: string; expiresAt?: number };
  quotaExceeded?: boolean;
};

/**
 * Account quota for a backend session via its get_usage capability.
 * Transport = the chat's own POST /api/agent/[id]: it resolves every hosting mode (server-registry
 * handles AND detached wrappers via detached-attach). The bare /api/session-backends handle
 * registry only covers the former — a wrapper-hosted session 404s there and the row would hide.
 * Returns null when unsupported (501 → hide the row) or the fetch fails (caller keeps its last value).
 */
export async function fetchBackendUsage(sessionId: string): Promise<BackendUsage | null> {
  try {
    const res = await fetch(apiUrl(`/api/agent/${encodeURIComponent(sessionId)}`), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "get_usage" }),
      cache: "no-store",
    });
    if (!res.ok) return null;
    const d = await res.json().catch(() => null) as { success?: boolean; data?: { usage?: BackendUsage | null } } | null;
    return d?.data?.usage ?? null;
  } catch {
    return null;
  }
}

export type HostingState = {
  info: HostingInfo | null;
  loading: boolean;
  error: string | null;
  switching: HostingMode | null;
  stopping: boolean;
};

const EMPTY: HostingState = { info: null, loading: false, error: null, switching: null, stopping: false };

export function localizeText(value: LocalizedText | undefined, locale: string): string | undefined {
  if (typeof value === "string") return value || undefined;
  if (!value) return undefined;
  const zh = locale.toLowerCase().startsWith("zh");
  return (zh ? value.zh : value.en) || value.en || value.zh || undefined;
}

async function readJson(response: Response): Promise<any> {
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.ok) {
    throw new Error(body?.error || `HTTP ${response.status}`);
  }
  return body;
}

export async function fetchHosting(sessionId: string): Promise<HostingInfo> {
  const response = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/hosting`), {
    headers: { accept: "application/json" },
    cache: "no-store",
  });
  return (await readJson(response)) as HostingInfo;
}

export async function switchHosting(sessionId: string, mode: HostingMode): Promise<SwitchResult> {
  const response = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/hosting`), {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ mode }),
  });
  return (await readJson(response)) as SwitchResult;
}

/** Stop the session's live agent process (idle only; the session file/history is kept). */
export async function stopHosting(sessionId: string): Promise<StopResult> {
  const response = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/hosting`), {
    method: "DELETE",
    headers: { accept: "application/json" },
  });
  return (await readJson(response)) as StopResult;
}

type SubscribeTopics = (
  handler: (frame: Record<string, unknown>) => void,
  types: string[],
) => { ready?: boolean; off?: () => void } | undefined;

export function useHosting(sessionId: string | null | undefined) {
  const [state, setState] = useState<HostingState>(EMPTY);
  const requestRef = useRef(0);
  const infoRef = useRef<HostingInfo | null>(null);

  useEffect(() => {
    infoRef.current = state.info;
  }, [state.info]);

  const refresh = useCallback(async (silent = false) => {
    if (!sessionId) return;
    const seq = ++requestRef.current;
    if (!silent) setState((prev) => ({ ...prev, loading: true, error: null }));
    try {
      const info = await fetchHosting(sessionId);
      if (seq !== requestRef.current) return;
      setState((prev) => ({ ...prev, info, loading: false, error: null }));
    } catch (error) {
      if (seq !== requestRef.current) return;
      setState((prev) => ({
        ...prev,
        loading: false,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }, [sessionId]);

  useEffect(() => {
    requestRef.current++;
    if (!sessionId) {
      setState(EMPTY);
      return;
    }
    setState(EMPTY);
    void refresh();
    return () => { requestRef.current++; };
  }, [sessionId, refresh]);

  // Live running-set updates: the bus frame is the only automatic trigger.
  // Mode changes made elsewhere are picked up by the manual refresh button.
  const running = state.info?.running ?? false;
  const nativeSessionId = state.info?.nativeSessionId;
  useEffect(() => {
    if (!sessionId) return;
    const subscribe = extSvc<SubscribeTopics>("aiti-event-bus.subscribe-topics");
    if (typeof subscribe !== "function") return;
    let last = running;
    let subscription: { off?: () => void } | undefined;
    try {
      subscription = subscribe((frame) => {
        if (!frame || frame.type !== "running" || !Array.isArray(frame.runningSessionIds)) return;
        const ids = frame.runningSessionIds as string[];
        const now = ids.includes(sessionId) || (nativeSessionId ? ids.includes(nativeSessionId) : false);
        if (now === last) return;
        last = now;
        void refresh(true);
      }, ["running"]);
    } catch {
      return;
    }
    return () => {
      try { subscription?.off?.(); } catch { /* already gone */ }
    };
  }, [sessionId, nativeSessionId, running, refresh]);

  const switchMode = useCallback(async (mode: HostingMode): Promise<{ ok: boolean; error?: string }> => {
    if (!sessionId) return { ok: false, error: "session id is missing" };
    setState((prev) => ({ ...prev, switching: mode, error: null }));
    try {
      const result = await switchHosting(sessionId, mode);
      setState((prev) => ({ ...prev, info: result.info ?? prev.info, switching: null, error: null }));
      return { ok: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setState((prev) => ({ ...prev, switching: null, error: message }));
      return { ok: false, error: message };
    }
  }, [sessionId]);

  const stopProcess = useCallback(async (): Promise<{ ok: boolean; error?: string }> => {
    if (!sessionId) return { ok: false, error: "session id is missing" };
    setState((prev) => ({ ...prev, stopping: true, error: null }));
    try {
      const result = await stopHosting(sessionId);
      setState((prev) => ({ ...prev, info: result.info ?? prev.info, stopping: false, error: null }));
      return { ok: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setState((prev) => ({ ...prev, stopping: false, error: message }));
      return { ok: false, error: message };
    }
  }, [sessionId]);

  return { ...state, refresh, switchMode, stopProcess };
}

export type HostingController = ReturnType<typeof useHosting>;
