import { getBrowserStorage } from "./browser-storage.ts";

/**
 * Per-workspace memory for the new-session Backend dropdown.
 *
 * The backend picked on the welcome page is remembered per workspace root, so
 * returning to a workspace preselects what was last used there instead of
 * carrying one global choice across unrelated projects (e.g. an ACP agent in
 * one repo, plain pi in another).
 *
 * Storage is a single JSON map under STORAGE_KEY. A stored "" means the
 * built-in pi backend was chosen explicitly — kept distinct from "no entry"
 * so a later migration fallback cannot resurrect an older non-default pick.
 *
 * The legacy global key is the pre-per-workspace format: it is only consulted
 * while the map is still empty (one-time carry-over on upgrade) and removed on
 * the first per-workspace write.
 *
 * Best-effort like workspace-memory: blocked or corrupt storage degrades to
 * "no memory" and never throws.
 */

const STORAGE_KEY = "pi-web:last-session-backend-by-workspace";
const LEGACY_KEY = "pi-web:last-session-backend";

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function readMap(storage: StorageLike): Record<string, string> {
  const raw = storage.getItem(STORAGE_KEY);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string") out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * The backend type remembered for a workspace, or null for "no memory" (the
 * caller keeps its default). An explicit built-in pick also reads as null.
 */
export function getWorkspaceBackend(
  workspace: string | null,
  storage: StorageLike | null = getBrowserStorage(),
): string | null {
  if (!storage) return null;
  try {
    const map = readMap(storage);
    if (workspace && Object.prototype.hasOwnProperty.call(map, workspace)) {
      return map[workspace] || null;
    }
    // One-time upgrade path: pre-per-workspace builds kept a single global choice.
    if (Object.keys(map).length === 0) return storage.getItem(LEGACY_KEY) || null;
    return null;
  } catch {
    return null;
  }
}

/**
 * Remember a workspace's backend pick; null records an explicit choice of the
 * built-in pi backend. A null workspace only drops the legacy key.
 */
export function setWorkspaceBackend(
  workspace: string | null,
  backend: string | null,
  storage: StorageLike | null = getBrowserStorage(),
): void {
  if (!storage) return;
  try {
    if (workspace) {
      const map = readMap(storage);
      map[workspace] = backend ?? "";
      storage.setItem(STORAGE_KEY, JSON.stringify(map));
    }
    // Once a workspace map exists it is authoritative; a stale global value
    // would only confuse the empty-map fallback above.
    storage.removeItem(LEGACY_KEY);
  } catch {
    // storage unavailable — memory is best-effort
  }
}
