/**
 * Boot resume preferences: the global "resume interrupted tasks on startup"
 * switch and the per-session "resume this session on startup" marks.
 *
 * Stored in `pi-web-boot-resume.json` in the agent directory (beside pi's own
 * files, like `pi-web-session-state.json` and `pi-web-session-display.json`):
 * it is pi-web's state, never written into a session's `.jsonl`, so the pi CLI
 * does not see it and the choice follows the user's agent directory.
 *
 * The file matters at process start (`lib/boot-resume-runner.ts` reads it
 * before any page exists), so reads must stay synchronous, cheap and total:
 * a missing, oversized or corrupt file reads as "everything off" and never
 * keeps the server from starting. Writes are serialized in-process, locked
 * against other instances and replaced atomically; a corrupt file is set
 * aside, never overwritten in place.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import lockfile from "proper-lockfile";
import { writePrivateFileAtomicSync } from "./atomic-file.ts";
import { serializeByKey } from "./key-serializer.ts";

export const BOOT_RESUME_VERSION = 1;
/** The whole file is two switches per session; a megabyte is already far past any real use. */
const MAX_BYTES = 1024 * 1024;
/** Old marks are pruned first; a mark only matters for a session that still exists. */
export const MAX_BOOT_RESUME_SESSIONS = 2000;
const MAX_SESSION_ID_LENGTH = 200;
const HAZARDOUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const QUEUE_KEY = Symbol.for("pi-web:boot-resume-write-queue");
// Same retry budget as the other host state files: writes are serialized before
// the lock, so only another process holds it, and only for one short write.
const LOCK_OPTIONS = {
  realpath: false,
  stale: 10_000,
  retries: { retries: 10, factor: 2, minTimeout: 25, maxTimeout: 500 },
  onCompromised: (error: Error) => {
    console.warn(`[pi-web] the boot resume lock was compromised: ${error.message}`);
  },
};

export interface BootResumeEntry {
  enabled: boolean;
  /** Epoch ms of the last change (pruning order). */
  updatedAt: number;
}

export interface BootResumeFile {
  version: typeof BOOT_RESUME_VERSION;
  global: BootResumeEntry;
  sessions: Record<string, BootResumeEntry>;
}

export interface BootResumeSnapshot {
  globalEnabled: boolean;
  /** Only present when a session id was asked for. */
  sessionEnabled?: boolean;
}

function emptyEntry(): BootResumeEntry {
  return { enabled: false, updatedAt: 0 };
}

function emptyFile(): BootResumeFile {
  return { version: BOOT_RESUME_VERSION, global: emptyEntry(), sessions: {} };
}

export function getBootResumePath(agentDir = getAgentDir()): string {
  return join(agentDir, "pi-web-boot-resume.json");
}

/** A session id usable as a map key (the same hazards as every other id-keyed store). */
export function validBootResumeSessionId(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= MAX_SESSION_ID_LENGTH
    && !HAZARDOUS_KEYS.has(value)
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function normalizeEntry(raw: unknown): BootResumeEntry | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const entry = raw as { enabled?: unknown; updatedAt?: unknown };
  if (typeof entry.enabled !== "boolean") return undefined;
  return {
    enabled: entry.enabled,
    updatedAt: typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt) && entry.updatedAt >= 0
      ? entry.updatedAt
      : 0,
  };
}

function parseFile(text: string): BootResumeFile {
  const parsed = JSON.parse(text) as unknown;
  const file = emptyFile();
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return file;
  const raw = parsed as { global?: unknown; sessions?: unknown };
  file.global = normalizeEntry(raw.global) ?? emptyEntry();
  if (raw.sessions && typeof raw.sessions === "object" && !Array.isArray(raw.sessions)) {
    for (const [id, value] of Object.entries(raw.sessions as Record<string, unknown>)) {
      if (!validBootResumeSessionId(id)) continue;
      const entry = normalizeEntry(value);
      if (entry) file.sessions[id] = entry;
    }
  }
  return file;
}

/** Never throws: missing/corrupt/oversized reads as everything off. */
function readFile(agentDir: string): BootResumeFile {
  const path = getBootResumePath(agentDir);
  let text: string;
  try {
    if (!existsSync(path)) return emptyFile();
    text = readFileSync(path, "utf8");
  } catch {
    return emptyFile();
  }
  if (text.length > MAX_BYTES) return emptyFile();
  try {
    return parseFile(text);
  } catch {
    return emptyFile();
  }
}

/** Keep the newest marks; the rest belong to sessions nobody is likely to resume. */
function prune(file: BootResumeFile): void {
  const entries = Object.entries(file.sessions);
  if (entries.length <= MAX_BOOT_RESUME_SESSIONS) return;
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  file.sessions = Object.fromEntries(entries.slice(0, MAX_BOOT_RESUME_SESSIONS));
}

/** Read the current switches; the per-session value is included only when asked for. */
export function readBootResumeSnapshot(sessionId?: string | null, agentDir = getAgentDir()): BootResumeSnapshot {
  const file = readFile(agentDir);
  if (!sessionId) return { globalEnabled: file.global.enabled };
  return { globalEnabled: file.global.enabled, sessionEnabled: file.sessions[sessionId]?.enabled === true };
}

export function isBootResumeGlobalEnabled(agentDir = getAgentDir()): boolean {
  return readFile(agentDir).global.enabled;
}

export function isBootResumeSessionEnabled(sessionId: string, agentDir = getAgentDir()): boolean {
  if (!validBootResumeSessionId(sessionId)) return false;
  return readFile(agentDir).sessions[sessionId]?.enabled === true;
}

/** Read-modify-write under the lock, serialized per agent directory. */
async function update(agentDir: string, mutate: (file: BootResumeFile) => void): Promise<void> {
  await serializeByKey(QUEUE_KEY, agentDir, async () => {
    mkdirSync(agentDir, { recursive: true });
    const path = getBootResumePath(agentDir);
    try {
      writeFileSync(path, "{}", { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const release = await lockfile.lock(path, LOCK_OPTIONS);
    try {
      let file: BootResumeFile;
      try {
        file = parseFile(readFileSync(path, "utf8"));
      } catch {
        // Same rule as the session UI state: an unparsable file is set aside,
        // never overwritten in place. If it cannot be moved, the next write
        // replaces it (a preferences file, not user data).
        try { renameSync(path, `${path}.corrupt-${Date.now()}`); } catch { /* replaced below */ }
        file = emptyFile();
      }
      mutate(file);
      prune(file);
      writePrivateFileAtomicSync(path, JSON.stringify(file, null, 2));
    } finally {
      await release();
    }
  });
}

export async function setBootResumeGlobal(enabled: boolean, agentDir = getAgentDir()): Promise<BootResumeSnapshot> {
  await update(agentDir, (file) => {
    file.global = { enabled, updatedAt: Date.now() };
  });
  return readBootResumeSnapshot(null, agentDir);
}

export async function setBootResumeSession(
  sessionId: string,
  enabled: boolean,
  agentDir = getAgentDir(),
): Promise<BootResumeSnapshot> {
  if (!validBootResumeSessionId(sessionId)) throw new Error("Invalid session id");
  await update(agentDir, (file) => {
    file.sessions[sessionId] = { enabled, updatedAt: Date.now() };
  });
  return readBootResumeSnapshot(sessionId, agentDir);
}
