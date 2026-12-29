/**
 * Pure helpers for Settings › MCP's recommended list: the panel's load state,
 * installed-server matching, install-source label, and the primary action.
 */

import type { McpServerInfo } from "@/lib/api-types";
import type { McpInstallSourceProfile } from "@/lib/ext/mcp-install-source";
import type { McpRecommendedItem, McpRecommendedResponse } from "@/lib/mcp-recommended";
import type { MessageKey } from "@/lib/i18n/types";

export type McpRecommendedState =
  | { state: "idle" }
  | { state: "loading" }
  | { state: "failed"; error?: string }
  | {
      state: "loaded";
      items: McpRecommendedItem[];
      stale: boolean;
      installSource: McpInstallSourceProfile;
      updatedAt?: string;
      fetchedAt: string;
    };

export function mcpRecommendedFromResponse(response: McpRecommendedResponse): McpRecommendedState {
  return {
    state: "loaded",
    items: response.items,
    stale: response.stale,
    installSource: response.installSource,
    ...(response.updatedAt ? { updatedAt: response.updatedAt } : {}),
    fetchedAt: response.fetchedAt,
  };
}

export function mcpRecommendedInstalledServer<T extends Pick<McpServerInfo, "name">>(
  item: Pick<McpRecommendedItem, "name">,
  servers: readonly T[],
): T | undefined {
  return servers.find((server) => server.name === item.name);
}

export function mcpRecommendedInstallSourceKey(
  item: Pick<McpRecommendedItem, "install">,
  installSource: Pick<McpInstallSourceProfile, "mode" | "source">,
): MessageKey {
  if (item.install.kind !== "npm") return "mcp.recommended.sourceHttp";
  if (installSource.source === "unavailable") return "mcp.recommended.sourceUnavailable";
  return installSource.mode === "cn" ? "mcp.recommended.sourceCn" : "mcp.recommended.sourceOfficial";
}

export type McpRecommendedPrimaryAction = "show" | "configure" | "add";

export function mcpRecommendedPrimaryAction(
  installed: boolean,
  needsFields: boolean,
): McpRecommendedPrimaryAction {
  if (installed) return "show";
  return needsFields ? "configure" : "add";
}
