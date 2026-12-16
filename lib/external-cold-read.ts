/**
 * Core-side consumer of the `*.externalHistory` extension service (plan E1/E3/E16).
 *
 * An external agent session (zcode/claude/qoder/... composite id or its
 * placeholder uuid) can be rendered from the session-manager index with zero
 * backend process. The core only knows the service contract — never an
 * agent's storage format.
 *
 * Fail-silent: no service / excluded agent / timeout / error → null; the
 * caller then answers an EMPTY cold page (never implicitly starts a backend).
 */
import { getRegistry } from "./ext/registry.ts";

export interface ExternalColdResult {
  messages: unknown[];
  model?: { id: string; provider: string };
  name?: string;
  /** Adapter-native ids parallel to messages (search-result projection, E17). */
  sourceEntryIds?: string[];
}

interface ExternalHistoryService {
  read?(ref: string, opts?: { deferMedia?: boolean; force?: boolean }): Promise<ExternalColdResult | null>;
  export?(ref: string, opts?: { dir?: string; filename?: string }): Promise<Record<string, unknown> | null>;
  import?(ref: string): Promise<{ sessionId: string; path: string; alreadyImported?: boolean } | null>;
}

export interface ExternalImportResult {
  sessionId: string;
  path: string;
  alreadyImported?: boolean;
}

const DEFAULT_TIMEOUT_MS = 3000;

function excludedAgent(agent: string): boolean {
  const raw = process.env.PI_WEB_EXTERNAL_COLD_READ_EXCLUDE || "";
  if (!raw) return false;
  const wanted = agent.toLowerCase();
  return raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean).includes(wanted);
}

/** Global kill switch + per-agent opt-out. `pi:` rows are local aliases, not external (E14). */
export function externalColdReadEnabled(agent: string): boolean {
  if (process.env.PI_WEB_EXTERNAL_COLD_READ === "0") return false;
  return !excludedAgent(agent);
}

/** Composite external ids (and their `agent:sid` placeholder aliases), excluding `pi:`. */
export function isExternalCompositeId(id: string): boolean {
  if (!id || !id.includes(":") || id.startsWith("pi:")) return false;
  return /^[a-z][\w-]*:/i.test(id);
}

/** Whether any extension currently exposes the cold-history service (fallback gate). */
export function hasExternalHistoryService(): boolean {
  if (process.env.PI_WEB_EXTERNAL_COLD_READ === "0") return false;
  try {
    const services = getRegistry().services;
    return services.list().some((entry) => {
      if (!entry.key.endsWith(".externalHistory")) return false;
      const impl = services.get<ExternalHistoryService>(entry.key);
      return !!impl && typeof impl.read === "function";
    });
  } catch {
    return false;
  }
}

/**
 * Read cold history. `refs` are ordered: the canonical composite id first,
 * then aliases (uuid / native sid). The service is expected to accept the
 * first ref it can resolve; core never guesses an agent storage path.
 */
function findService(method: "read" | "export" | "import"): ExternalHistoryService | null {
  try {
    const services = getRegistry().services;
    for (const entry of services.list()) {
      if (!entry.key.endsWith(".externalHistory")) continue;
      const candidate = services.get<ExternalHistoryService>(entry.key);
      if (candidate && typeof candidate[method] === "function") return candidate;
    }
  } catch { /* registry not bootstrapped */ }
  return null;
}

/** Shared timeout / multi-alias resolution for every externalHistory call. */
async function callService<T>(
  method: "read" | "export" | "import",
  refs: string[],
  invoke: (impl: ExternalHistoryService, ref: string) => Promise<T | null>,
  accept: (value: T) => boolean,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<T | null> {
  const impl = findService(method);
  if (!impl) return null;
  for (const ref of [...new Set(refs.filter((r) => typeof r === "string" && r))]) {
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        invoke(impl, ref),
        new Promise<null>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`externalHistory.${method} timeout`)), timeoutMs);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (result && accept(result)) return result;
      console.debug(`[external-cold-read] ${method} ${ref}: no data`);
    } catch (e) {
      console.warn(`[external-cold-read] ${method} ${ref}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return null;
}

export async function readExternalColdHistory(
  refs: string[],
  opts: { deferMedia?: boolean; force?: boolean; timeoutMs?: number } = {},
): Promise<ExternalColdResult | null> {
  if (process.env.PI_WEB_EXTERNAL_COLD_READ === "0") return null;
  return callService<ExternalColdResult>(
    "read", refs,
    (impl, ref) => Promise.resolve(impl.read!(ref, { deferMedia: opts.deferMedia, force: opts.force })),
    (v) => Array.isArray(v.messages),
    opts.timeoutMs,
  ).then((result) => {
    if (result) console.debug(`[external-cold-read] ${result.messages.length} messages`);
    return result;
  });
}

/** E20: portable JSON payload for a cold external session (no backend process). */
export function exportExternalSession(
  refs: string[],
  opts?: { dir?: string; filename?: string },
): Promise<Record<string, unknown> | null> {
  return callService<Record<string, unknown>>(
    "export", refs,
    (impl, ref) => Promise.resolve(impl.export!(ref, opts)),
    (v) => typeof v === "object" && String(v.format ?? "").startsWith("pi-web/session-export"),
  );
}

/** E10 option 2: import a cold external session as a local pi session. */
export function importExternalSession(refs: string[]): Promise<ExternalImportResult | null> {
  return callService<ExternalImportResult>(
    "import", refs,
    (impl, ref) => Promise.resolve(impl.import!(ref)),
    (v) => typeof v.sessionId === "string" && typeof v.path === "string",
  );
}
