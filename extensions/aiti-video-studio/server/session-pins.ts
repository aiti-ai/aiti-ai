/**
 * session-pins — persistent project → pinned chat session bindings.
 *
 * The panel's "@ scene" ask sends to the PINNED session instead of whatever
 * session happens to be open. A pin is an explicit user decision (pick an
 * existing session or create a new one in the current workspace), stored per
 * project key in <configDir>/session-pins.json: atomic writes; a corrupted file
 * is renamed aside and rebuilt rather than failing every request.
 *
 * The server does not verify that a pinned sessionId is still alive — the send
 * path discovers that (404 → stale mark → re-pin). Pins only get format
 * validation here.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface SessionPin {
  sessionId: string;
  name?: string;
  cwd?: string;
  pinnedAt: number;
  /** Set when a send hit 404 (session deleted / unresolvable); kept for display. */
  stale?: boolean;
}

type PinMap = Record<string, SessionPin>;

const MAX_SESSION_ID = 200;
const MAX_NAME = 120;
const MAX_CWD = 500;

function pinsPath(configDir: string): string {
  return join(configDir, "session-pins.json");
}

function validSessionId(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= MAX_SESSION_ID && /^\S+$/.test(v);
}

export function readPins(configDir: string): PinMap {
  const p = pinsPath(configDir);
  if (!existsSync(p)) return {};
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8")) as PinMap;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    // corrupt: move it aside (forensics) and start fresh
    try { renameSync(p, `${p}.corrupt-${Date.now()}`); } catch { /* keep going */ }
    return {};
  }
}
export { type PinMap };

function writePins(configDir: string, map: PinMap): void {
  const p = pinsPath(configDir);
  const tmp = `${p}.tmp`;
  writeFileSync(tmp, JSON.stringify(map, null, 2), "utf8");
  renameSync(tmp, p);
}

export function getPin(configDir: string, projectKey: string): SessionPin | null {
  if (!projectKey) return null;
  return readPins(configDir)[projectKey] || null;
}

export function setPin(
  configDir: string,
  projectKey: string,
  pin: { sessionId: string; name?: string; cwd?: string },
): SessionPin {
  if (!projectKey) throw new Error("project key required");
  if (!validSessionId(pin.sessionId)) throw new Error("sessionId invalid");
  const map = readPins(configDir);
  const entry: SessionPin = { sessionId: pin.sessionId, pinnedAt: Date.now() };
  if (pin.name) entry.name = String(pin.name).slice(0, MAX_NAME);
  if (pin.cwd) entry.cwd = String(pin.cwd).slice(0, MAX_CWD);
  map[projectKey] = entry;
  writePins(configDir, map);
  return entry;
}

export function markPinStale(configDir: string, projectKey: string): SessionPin | null {
  if (!projectKey) return null;
  const map = readPins(configDir);
  const cur = map[projectKey];
  if (!cur) return null;
  cur.stale = true;
  writePins(configDir, map);
  return cur;
}

export function unpin(configDir: string, projectKey: string): boolean {
  if (!projectKey) return false;
  const map = readPins(configDir);
  if (!(projectKey in map)) return false;
  delete map[projectKey];
  writePins(configDir, map);
  return true;
}
