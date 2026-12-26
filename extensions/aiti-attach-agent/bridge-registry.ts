/**
 * Bridge registry — maps live TUI session files to their pi-web bridge sockets.
 *
 * Written by the pi TUI /web bridge extension (pi-web-bridge.ts) when a bridge
 * starts; cleaned up on session_shutdown. Read by pi-web core when opening a
 * session: a registry hit means "this session is owned by a running TUI with a
 * bridge — attach to the socket instead of opening the file locally"
 * (single-writer rule; prevents two runtimes appending to one .jsonl).
 *
 * Cross-platform: socket is a Unix domain socket path OR a Windows named pipe
 * (\\.\pipe\NAME) — node:net treats both as ConnectOpts paths.
 *
 * File: ~/.pi/agent/bridge-registry.json
 * {
 *   "/abs/path/session.jsonl": { socket, pid, startedAt },
 * }
 */

import { existsSync, readFileSync } from "node:fs";
import { readFile, writeFile, rename, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

export interface BridgeEntry {
  /** Unix socket path or Windows named pipe. */
  socket: string;
  /** Owning pi process — used for cheap staleness checks. */
  pid: number;
  startedAt: number;
}

type Registry = Record<string, BridgeEntry>;

/**
 * pi agent dir (PI_CODING_AGENT_DIR with pi's `~` expansion). Inlined: this module ships
 * inside the plugin package and must not depend on the pi-web shared layer.
 */
export function agentDir(): string {
  const configured = process.env.PI_CODING_AGENT_DIR;
  if (!configured) return join(homedir(), ".pi", "agent");
  if (configured === "~") return homedir();
  if (configured.startsWith("~/") || configured.startsWith("~\\")) return join(homedir(), configured.slice(2));
  return configured;
}

function registryPath(): string {
  return process.env.PI_BRIDGE_REGISTRY || join(agentDir(), "bridge-registry.json");
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // A zombie still answers signal 0 — its pid exists but no bridge can. Linux exposes the
  // state; elsewhere the signal check is all there is.
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
    return state !== "Z";
  } catch {
    return true;
  }
}

/** Read the whole registry, dropping entries whose owning pid is gone. */
export async function readBridgeRegistry(): Promise<Registry> {
  const file = registryPath();
  if (!existsSync(file)) return {};
  try {
    const raw = JSON.parse(await readFile(file, "utf8")) as Registry;
    const out: Registry = {};
    for (const [k, v] of Object.entries(raw)) {
      if (v?.pid && isPidAlive(v.pid)) out[k] = v;
      else await removeBridgeEntry(k).catch(() => {}); // self-clean stale
    }
    return out;
  } catch {
    return {};
  }
}

export async function writeBridgeEntry(sessionFile: string, entry: BridgeEntry): Promise<void> {
  const reg = await readBridgeRegistry();
  reg[sessionFile] = entry;
  await atomicWriteJson(registryPath(), reg);
}

/**
 * Atomic replace-write (tmp + rename): a non-atomic direct write lets concurrent
 * readers (dev/prod pi-web instances + several TUI processes all sharing this registry)
 * see a half-written JSON — readBridgeRegistry would then parse-fail to an empty table,
 * and the next read-modify-write would wipe every entry (all attaches break).
 */
async function atomicWriteJson(file: string, reg: Registry): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(reg, null, 2), "utf8");
  await rename(tmp, file);
}

export async function removeBridgeEntry(sessionFile: string): Promise<void> {
  const file = registryPath();
  if (!existsSync(file)) return;
  try {
    const reg = JSON.parse(await readFile(file, "utf8")) as Registry;
    delete reg[sessionFile];
    await atomicWriteJson(file, reg);
  } catch { /* best-effort */ }
}

/** Registry claims ownership but the bridge is unreachable — callers must error out, never fall back to a local open (single-writer rule). */
export class BridgeOccupiedError extends Error {
  readonly sessionFile: string;
  constructor(sessionFile: string, detail: string) {
    super(`Session is owned by another pi process (bridge unreachable: ${detail}). Refusing to open locally.`);
    this.name = "BridgeOccupiedError";
    this.sessionFile = sessionFile;
  }
}

/** Socket/pipeline name for the TUI bridge (cross-platform). */
export function bridgeSocketName(pid: number): string {
  return process.platform === "win32"
    ? `\\\\.\\pipe\\pi-tui-bridge-${pid}`
    : `/tmp/pi-tui-bridge-${pid}`;
}

/** Actively probe socket connectability (authoritative liveness — pids get reused, processes can hang). */
function probeSocketAlive(socketPath: string, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createConnection({ path: socketPath });
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      s.destroy();
      resolve(ok);
    };
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
    setTimeout(() => done(false), timeoutMs);
  });
}

/**
 * Find a live bridge for a session file. Returns the socket name ONLY when
 * the owning process is alive AND the socket accepts connections — anything
 * else is treated as stale (self-cleaned) so the session opens locally.
 *
 * Liveness layers:
 *   1. pid check (cheap, read time) — filters obvious deaths
 *   2. active socket probe (authoritative) — catches pid reuse & hung processes
 */
export async function findBridgeSocketForSession(sessionFile: string): Promise<string | undefined> {
  const reg = await readBridgeRegistry();
  const entry = reg[sessionFile];
  if (!entry) return undefined;
  // Double-check (readBridgeRegistry only checked the pid): an unconnectable socket = dead bridge
  if (!(await probeSocketAlive(entry.socket))) {
    await removeBridgeEntry(sessionFile).catch(() => {});
    return undefined;
  }
  return entry.socket;
}

/** Live bridge entry (with pid), reused by ownsFile/createSession. */
export async function findLiveBridgeEntry(
  sessionFile: string,
): Promise<{ socket: string; pid: number } | undefined> {
  const socket = await findBridgeSocketForSession(sessionFile);
  if (!socket) return undefined;
  const reg = await readBridgeRegistry();
  return reg[sessionFile] ? { socket, pid: reg[sessionFile].pid } : undefined;
}

/** TUI bridge startup: register (socket name derived from pid, cross-platform). */
export async function registerBridge(sessionFile: string): Promise<void> {
  await writeBridgeEntry(sessionFile, {
    socket: bridgeSocketName(process.pid),
    pid: process.pid,
    startedAt: Date.now(),
  });
}

/** TUI bridge shutdown: unregister. */
export async function unregisterBridge(sessionFile: string): Promise<void> {
  await removeBridgeEntry(sessionFile);
}
