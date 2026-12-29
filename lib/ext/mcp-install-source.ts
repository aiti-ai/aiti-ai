/**
 * Extension point for MCP download mirror selection (capability `mcp.install-source`).
 *
 * Any extension may declare `provides: ["mcp.install-source"]` and register its
 * implementation as service `<extId>.mcp.install-source`. Core resolves the effective
 * provider through the capability registry and degrades to
 * `unavailableMcpInstallSourceProfile()` when no provider is loaded.
 */
import { getRegistry } from "./registry.ts";

export type McpInstallSourceMode = "cn" | "official";
export type McpInstallSourceOrigin =
  | "env"
  | "user-config"
  | "probe:mirror"
  | "probe:npmjs"
  | "probe:fallback"
  | "unavailable";

export interface McpInstallSourceProfile {
  mode: McpInstallSourceMode;
  npmRegistry: string;
  playwrightDownloadHost?: string;
  source: McpInstallSourceOrigin;
}

export interface McpInstallSourceInstall {
  kind?: string;
  playwright?: boolean;
}

export interface McpInstallSourceService {
  resolve(options?: { refresh?: boolean }): Promise<McpInstallSourceProfile>;
  apply(
    server: Record<string, unknown>,
    install?: McpInstallSourceInstall,
  ): Promise<Record<string, unknown>>;
}

/** Capability name (extension point): providers declare `provides: ["mcp.install-source"]`
 * and register the implementation as `<extId>.mcp.install-source`. The framework picks
 * the effective provider; the host never names a concrete extension id. */
export const MCP_INSTALL_SOURCE_CAPABILITY = "mcp.install-source";

export function unavailableMcpInstallSourceProfile(): McpInstallSourceProfile {
  return {
    mode: "official",
    npmRegistry: "https://registry.npmjs.org/",
    source: "unavailable",
  };
}

/** Looks up the effective mcp.install-source capability provider; undefined when absent/disabled. */
export function getMcpInstallSourceService(): McpInstallSourceService | undefined {
  try {
    const service = getRegistry().capabilityService<McpInstallSourceService>(MCP_INSTALL_SOURCE_CAPABILITY);
    if (!service || typeof service.resolve !== "function" || typeof service.apply !== "function") return undefined;
    return service;
  } catch {
    return undefined;
  }
}
