/**
 * Latest pi-mcp-adapter runtime status snapshot emitted by an open session on
 * the host event bus channel `pi-mcp-adapter/status/v1`. Sanitized snapshots
 * only (no config values); kept in a process-global map like `mcp-status.ts`.
 */

export interface McpAdapterRuntimeServer {
  name: string;
  status: string;
  toolCount: number;
  directToolCount?: number;
  resourceCount?: number;
  listenState?: string;
  blockedReason?: string;
  disabled?: boolean;
  catalogStale?: boolean;
  failedAgoSeconds?: number;
}

export interface McpAdapterRuntimeSnapshot {
  sessionId: string;
  cwd: string;
  updatedAt: number;
  servers: McpAdapterRuntimeServer[];
  totalTools?: number;
  connectedCount?: number;
}

const STORE_KEY: symbol = Symbol.for("pi-web:mcp-adapter-runtime-status");
const MAX_SESSIONS = 100;

function snapshots(): Map<string, McpAdapterRuntimeSnapshot> {
  const store = globalThis as Record<symbol, Map<string, McpAdapterRuntimeSnapshot> | undefined>;
  return (store[STORE_KEY] ??= new Map());
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Record one status snapshot from a session; invalid shapes are ignored. */
export function recordMcpAdapterRuntimeSnapshot(sessionId: string, cwd: string, data: unknown): void {
  if (!data || typeof data !== "object" || Array.isArray(data)) return;
  const record = data as Record<string, unknown>;
  if (!Array.isArray(record.servers)) return;
  const servers: McpAdapterRuntimeServer[] = [];
  for (const item of record.servers) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.name !== "string" || typeof entry.status !== "string") continue;
    servers.push({
      name: entry.name,
      status: entry.status,
      toolCount: finiteNumber(entry.toolCount) ?? 0,
      ...(finiteNumber(entry.directToolCount) !== undefined ? { directToolCount: finiteNumber(entry.directToolCount)! } : {}),
      ...(finiteNumber(entry.resourceCount) !== undefined ? { resourceCount: finiteNumber(entry.resourceCount)! } : {}),
      ...(typeof entry.listenState === "string" ? { listenState: entry.listenState } : {}),
      ...(typeof entry.blockedReason === "string" ? { blockedReason: entry.blockedReason.slice(0, 500) } : {}),
      ...(entry.disabled === true ? { disabled: true } : {}),
      ...(entry.catalogStale === true ? { catalogStale: true } : {}),
      ...(finiteNumber(entry.failedAgoSeconds) !== undefined ? { failedAgoSeconds: finiteNumber(entry.failedAgoSeconds)! } : {}),
    });
  }
  const map = snapshots();
  map.delete(sessionId);
  while (map.size >= MAX_SESSIONS) {
    const oldest = map.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(sessionId, {
    sessionId,
    cwd,
    updatedAt: Date.now(),
    servers,
    ...(finiteNumber(record.totalTools) !== undefined ? { totalTools: finiteNumber(record.totalTools)! } : {}),
    ...(finiteNumber(record.connectedCount) !== undefined ? { connectedCount: finiteNumber(record.connectedCount)! } : {}),
  });
}

export function forgetMcpAdapterRuntimeSnapshot(sessionId: string): void {
  snapshots().delete(sessionId);
}

/** Latest snapshot, preferring one from `cwd` when provided. */
export function latestMcpAdapterRuntimeSnapshot(cwd?: string): McpAdapterRuntimeSnapshot | undefined {
  let latest: McpAdapterRuntimeSnapshot | undefined;
  for (const snapshot of snapshots().values()) {
    if (cwd && snapshot.cwd !== cwd) continue;
    if (!latest || snapshot.updatedAt > latest.updatedAt) latest = snapshot;
  }
  if (latest || !cwd) return latest;
  return latestMcpAdapterRuntimeSnapshot();
}

export function resetMcpAdapterRuntimeSnapshotsForTest(): void {
  snapshots().clear();
}
