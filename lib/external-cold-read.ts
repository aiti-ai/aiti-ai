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
export async function readExternalColdHistory(
  refs: string[],
  opts: { deferMedia?: boolean; force?: boolean; timeoutMs?: number } = {},
): Promise<ExternalColdResult | null> {
  if (process.env.PI_WEB_EXTERNAL_COLD_READ === "0") return null;
  let impl: ExternalHistoryService | undefined;
  try {
    const services = getRegistry().services;
    for (const entry of services.list()) {
      if (!entry.key.endsWith(".externalHistory")) continue;
      const candidate = services.get<ExternalHistoryService>(entry.key);
      if (candidate && typeof candidate.read === "function") {
        impl = candidate;
        break;
      }
    }
  } catch {
    return null;
  }
  if (!impl?.read) return null;
  const read = impl.read;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  for (const ref of [...new Set(refs.filter((r) => typeof r === "string" && r))]) {
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        Promise.resolve(read.call(impl, ref, { deferMedia: opts.deferMedia, force: opts.force })),
        new Promise<null>((_, reject) => {
          timer = setTimeout(() => reject(new Error("externalHistory timeout")), timeoutMs);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (result && Array.isArray(result.messages)) {
        console.debug(`[external-cold-read] ${ref}: ${result.messages.length} messages`);
        return result;
      }
      console.debug(`[external-cold-read] ${ref}: no data`);
    } catch (e) {
      console.warn(`[external-cold-read] ${ref}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return null;
}
