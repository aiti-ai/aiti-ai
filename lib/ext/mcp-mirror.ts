/**
 * Extension point for MCP download mirror selection (capability `mcp.mirror`).
 *
 * Any extension may declare `provides: ["mcp.mirror"]` and register its
 * implementation as service `<extId>.mcp.mirror`. Core resolves the effective
 * provider through the capability registry and degrades to
 * `unavailableMcpMirrorProfile()` when no provider is loaded.
 */
import { getRegistry } from "./registry.ts";

export type McpMirrorMode = "cn" | "official";
export type McpMirrorSource =
  | "env"
  | "user-config"
  | "probe:mirror"
  | "probe:npmjs"
  | "probe:fallback"
  | "unavailable";

export interface McpMirrorProfile {
  mode: McpMirrorMode;
  npmRegistry: string;
  playwrightDownloadHost?: string;
  source: McpMirrorSource;
}

export interface McpMirrorInstall {
  kind?: string;
  playwright?: boolean;
}

export interface McpMirrorService {
  resolve(options?: { refresh?: boolean }): Promise<McpMirrorProfile>;
  apply(
    server: Record<string, unknown>,
    install?: McpMirrorInstall,
  ): Promise<Record<string, unknown>>;
}

/** Capability name (extension point): providers declare `provides: ["mcp.mirror"]`
 * and register the implementation as `<extId>.mcp.mirror`. The framework picks
 * the effective provider; the host never names a concrete extension id. */
export const MCP_MIRROR_CAPABILITY = "mcp.mirror";

export function unavailableMcpMirrorProfile(): McpMirrorProfile {
  return {
    mode: "official",
    npmRegistry: "https://registry.npmjs.org/",
    source: "unavailable",
  };
}

/** Looks up the effective mcp.mirror capability provider; undefined when absent/disabled. */
export function getMcpMirrorService(): McpMirrorService | undefined {
  try {
    const service = getRegistry().capabilityService<McpMirrorService>(MCP_MIRROR_CAPABILITY);
    if (!service || typeof service.resolve !== "function" || typeof service.apply !== "function") return undefined;
    return service;
  } catch {
    return undefined;
  }
}
