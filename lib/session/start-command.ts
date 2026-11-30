/**
 * Explicit session start (plan E7/E14): the ONLY entry that intentionally
 * spawns an agent for a cold session. Read routes never call this.
 *
 * Idempotent + single-flight: parallel double clicks / multiple tabs reuse one
 * process. The started handle is registered under every outward id (composite
 * id, placeholder uuid) so SSE / send / state all converge on it.
 */
import { existsSync } from "node:fs";
import { startRpcSession } from "../rpc-manager.ts";
import { readSessionHeader, resolveSessionPath } from "../session-reader.ts";
import { getPlaceholder } from "./placeholder.ts";
import { findAliveHandleById, openExternalSession, resolveAnySession } from "./index.ts";
import { putHandleAt } from "./handle-store.ts";
import { waitSessionReady } from "./ready.ts";
import { findProvidersForAgent, type SessionProvider } from "./providers.ts";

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
    const { session } = await startRpcSession(sid, nativeFile, undefined);
    const state = await session.send({ type: "get_state" }).catch(() => null) as Record<string, unknown> | null;
    return { state, alreadyRunning: false };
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

/** Live signal for the cold-session veil (E8): any backend / rpc / wrapper holding this id. */
export function sessionAlive(id: string): boolean {
  if (findAliveHandleById(id)?.alive()) return true;
  const wrapped = resolveAnySession(id);
  return Boolean(wrapped?.isAlive());
}
