/**
 * Pure helpers for Settings › MCP's recommended list: the panel's load state,
 * installed-server matching, mirror source label, and the primary action.
 */

import type { McpServerInfo } from "@/lib/api-types";
import type { McpMirrorProfile } from "@/lib/ext/mcp-mirror";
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
      mirror: McpMirrorProfile;
      updatedAt?: string;
      fetchedAt: string;
    };

export function mcpRecommendedFromResponse(response: McpRecommendedResponse): McpRecommendedState {
  return {
    state: "loaded",
    items: response.items,
    stale: response.stale,
    mirror: response.mirror,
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

export function mcpRecommendedMirrorSourceKey(
  item: Pick<McpRecommendedItem, "install">,
  mirror: Pick<McpMirrorProfile, "mode" | "source">,
): MessageKey {
  if (item.install.kind !== "npm") return "mcp.recommended.sourceHttp";
  if (mirror.source === "unavailable") return "mcp.recommended.sourceUnavailable";
  return mirror.mode === "cn" ? "mcp.recommended.sourceCn" : "mcp.recommended.sourceOfficial";
}

export type McpRecommendedPrimaryAction = "show" | "configure" | "add";

export function mcpRecommendedPrimaryAction(
  installed: boolean,
  needsFields: boolean,
): McpRecommendedPrimaryAction {
  if (installed) return "show";
  return needsFields ? "configure" : "add";
}
