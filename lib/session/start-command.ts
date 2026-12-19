/**
 * Explicit session start (plan E7/E14): the ONLY entry that intentionally
 * spawns an agent for a cold session. Read routes never call this.
 *
 * Idempotent + single-flight: parallel double clicks / multiple tabs reuse one
 * process. The started handle is registered under every outward id (composite
 * id, placeholder uuid) so SSE / send / state all converge on it.
 */
import { existsSync } from "node:fs";
import { getRpcSession, startRpcSession } from "../rpc-manager.ts";
import { readSessionHeader, resolveSessionPath } from "../session-reader.ts";
import { getPlaceholder } from "./placeholder.ts";
import { findAliveHandleById, openExternalSession, resolveProviderOwnedSession } from "./index.ts";
import { putHandleAt } from "./handle-store.ts";
import { waitSessionReady } from "./ready.ts";
import { findProvidersForAgent, type SessionProvider } from "./providers.ts";
import { getBridgeRunningIds } from "./bridge-running.ts";

export interface StartResult {
  state: Record<string, unknown> | null;
  capabilities?: unknown;
  model?: { id: string; provider: string } | null;
  alreadyRunning?: boolean;
  /** No provider can drive this agent (E10 choice panel trigger). */
  noBackend?: boolean;
  reason?: string;
}

const flights = (): Map<string, Promise<StartResult>> =>
  ((globalThis as { __sessionStartFlights?: Map<string, Promise<StartResult>> }).__sessionStartFlights ??= new Map());

function agentAvailable(agent: string): boolean {
  const candidates: SessionProvider[] = findProvidersForAgent(agent);
  return candidates.some((p) => (p as { available?: boolean }).available !== false);
}

async function doStart(id: string): Promise<StartResult> {
  const existing = findAliveHandleById(id);
  if (existing) {
    await waitSessionReady(existing);
    const state = await existing.send?.({ type: "get_state" }).catch(() => null) as Record<string, unknown> | null ?? null;
    return {
      state,
      ...(existing.capabilities ? { capabilities: existing.capabilities } : {}),
      ...(existing.getModel ? { model: existing.getModel() ?? null } : {}),
      alreadyRunning: true,
    };
  }
  const filePath = await resolveSessionPath(id).catch(() => null);
  const header = filePath ? readSessionHeader(filePath) as unknown as { agent?: string; extId?: string } | null : null;
  const extId = header?.extId ?? (id.includes(":") && !id.startsWith("pi:") ? id : undefined);
  const agent = extId ? extId.slice(0, extId.indexOf(":")) : "";

  // E14: a `pi:<sid>` / agent:"pi" placeholder is a LOCAL session alias — start
  // the pi runtime by native sid, never an external provider subprocess.
  if (agent === "pi" || id.startsWith("pi:")) {
    const sid = extId ? extId.slice(extId.indexOf(":") + 1) : id.slice(id.indexOf(":") + 1);
    const nativeFile = sid ? await resolveSessionPath(sid).catch(() => null) : null;
    if (!nativeFile || !existsSync(nativeFile)) {
      return { state: null, reason: "source session file does not exist" };
    }
    // The native pi file may be claimed by aiti-pi-agent/spawn: startRpcSession
    // would refuse it as a second writer. Drive the local pi provider through
    // its composite id instead (still a pi subprocess, never an external agent).
    const composite = extId && extId.includes(":") ? extId : `pi:${sid}`;
    const handle = await openExternalSession(composite, { sessionId: sid, cwd: undefined }).catch(() => undefined);
    if (!handle?.alive()) {
      const { session } = await startRpcSession(sid, nativeFile, undefined);
      const state = await session.send({ type: "get_state" }).catch(() => null) as Record<string, unknown> | null;
      return { state, alreadyRunning: false };
    }
    if (id !== composite) putHandleAt(id, handle);
    putHandleAt(sid, handle);
    await waitSessionReady(handle);
    const state = await handle.send?.({ type: "get_state" }).catch(() => null) as Record<string, unknown> | null ?? null;
    return {
      state,
      ...(handle.capabilities ? { capabilities: handle.capabilities } : {}),
      ...(handle.getModel ? { model: handle.getModel() ?? null } : {}),
      alreadyRunning: false,
    };
  }

  if (extId && !agentAvailable(agent)) {
    return { state: null, noBackend: true, reason: `no available backend for agent "${agent}"` };
  }
  if (extId) {
    const sid = extId.slice(extId.indexOf(":") + 1);
    const meta = getPlaceholder(extId);
    const handle = await openExternalSession(extId, {
      ...(sid ? { sessionId: sid } : {}),
      ...(meta?.cwd ? { cwd: meta.cwd } : {}),
    });
    if (!handle?.alive()) {
      return { state: null, noBackend: true, reason: `backend "${agent}" could not open the session` };
    }
    // Register all outward ids — the page may address the session by uuid, composite
    // id or native sid; SSE pending waits on any of them.
    if (id !== extId) putHandleAt(id, handle);
    if (sid && sid !== id && sid !== extId) putHandleAt(sid, handle);
    await waitSessionReady(handle);
    const state = await handle.send?.({ type: "get_state" }).catch(() => null) as Record<string, unknown> | null ?? null;
    return {
      state,
      ...(handle.capabilities ? { capabilities: handle.capabilities } : {}),
      ...(handle.getModel ? { model: handle.getModel() ?? null } : {}),
      alreadyRunning: false,
    };
  }

  // Plain local pi session.
  if (!filePath) return { state: null, reason: "Session not found" };
  // A pi file claimed by a provider (aiti-pi-agent/spawn: spawned by this backend
  // earlier, then idle-GC'd / reaped) must come back THROUGH that provider:
  // startRpcSession is refused by the ownsFile single-writer gate ("claimed by
  // backend …"). Without this step every explicit start on such a session failed
  // with the occupancy error even though an ordinary read (get_state) resumed it
  // via the provider path (2026-11-30, the 7ddcece1 start-vs-reload mismatch).
  const owned = await resolveProviderOwnedSession(id, filePath).catch(() => undefined);
  if (owned?.isAlive()) {
    await waitSessionReady(owned);
    const state = await owned.send({ type: "get_state" }).catch(() => null) as Record<string, unknown> | null ?? null;
    const declared = owned as unknown as { capabilities?: unknown; handle?: { capabilities?: unknown } };
    const ownedCapabilities = declared.handle?.capabilities ?? declared.capabilities;
    return {
      state,
      ...(ownedCapabilities ? { capabilities: ownedCapabilities } : {}),
      ...(owned.getModel ? { model: owned.getModel() ?? null } : {}),
      alreadyRunning: false,
    };
  }
  const { session } = await startRpcSession(id, filePath, undefined);
  const state = await session.send({ type: "get_state" }).catch(() => null) as Record<string, unknown> | null;
  return { state, alreadyRunning: false };
}

/** Single-flight wrapper; a failed attempt is removed so [retry] can work. */
export function startSession(id: string): Promise<StartResult> {
  const running = flights().get(id);
  if (running) return running;
  const flight = doStart(id).catch((e: unknown) => {
    return { state: null, reason: e instanceof Error ? e.message : String(e) } as StartResult;
  }).finally(() => {
    flights().delete(id);
  });
  flights().set(id, flight);
  return flight;
}

/** Every outward id a session may be addressed by (E14): uuid / composite / native. */
export async function sessionAliases(id: string): Promise<string[]> {
  const aliases = [id];
  try {
    const file = await resolveSessionPath(id).catch(() => null);
    const header = file ? readSessionHeader(file) as unknown as { extId?: string } | null : null;
    const extId = header?.extId ?? (id.includes(":") && !id.startsWith("pi:") ? id : null);
    if (extId) aliases.push(extId);
    if (id.includes(":")) aliases.push(id.slice(id.indexOf(":") + 1));
    if (extId?.includes(":")) aliases.push(extId.slice(extId.indexOf(":") + 1));
  } catch { /* header read is best effort */ }
  return [...new Set(aliases.filter(Boolean))];
}

/** Live signal for the cold-session veil (E8): any backend / rpc / wrapper holding any alias. */
export function sessionAliveSync(ids: string[]): { alive: boolean; rpc?: ReturnType<typeof getRpcSession>; handle?: ReturnType<typeof findAliveHandleById> } {
  // E8 third source: a TUI bridge driving one of these ids (the file is
  // occupied by a terminal process; web reads attach instead of spawning).
  const bridgeIds = new Set(getBridgeRunningIds());
  if (ids.some((id) => bridgeIds.has(id))) return { alive: true };
  for (const alias of ids) {
    const rpc = getRpcSession(alias);
    if (rpc?.isAlive()) return { alive: true, rpc };
  }
  for (const alias of ids) {
    const handle = findAliveHandleById(alias);
    if (handle?.alive()) return { alive: true, handle };
  }
  return { alive: false };
}

export async function sessionAlive(id: string): Promise<boolean> {
  return sessionAliveSync(await sessionAliases(id)).alive;
}
