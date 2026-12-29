/**
 * Extension point for MCP download mirror selection.
 *
 * Concrete mirror probing and env injection live in the standalone
 * `aiti-mcp-mirror` extension (extensions/aiti-mcp-mirror), which provides the
 * `aiti-mcp-mirror.mirror` service. Core only knows this contract and degrades
 * to `unavailableMcpMirrorProfile()` when the extension is not installed or is
 * disabled.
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

export const MCP_MIRROR_SERVICE_KEY = "aiti-mcp-mirror.mirror";

export function unavailableMcpMirrorProfile(): McpMirrorProfile {
  return {
    mode: "official",
    npmRegistry: "https://registry.npmjs.org/",
    source: "unavailable",
  };
}

/** Looks up the mirror service without importing the extension; undefined when absent/disabled. */
export function getMcpMirrorService(): McpMirrorService | undefined {
  try {
    const service = getRegistry().services.get<McpMirrorService>(MCP_MIRROR_SERVICE_KEY);
    if (!service || typeof service.resolve !== "function" || typeof service.apply !== "function") return undefined;
    return service;
  } catch {
    return undefined;
  }
}
