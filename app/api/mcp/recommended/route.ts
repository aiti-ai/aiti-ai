import { NextResponse } from "next/server";
import { errorMessage } from "@/lib/errors";
import {
  getMcpInstallSourceService,
  unavailableMcpInstallSourceProfile,
  type McpInstallSourceProfile,
} from "@/lib/ext/mcp-install-source";
import {
  loadMcpRecommendedCatalog,
} from "@/lib/mcp-recommended-store";
import type { McpRecommendedItem, McpRecommendedResponse } from "@/lib/mcp-recommended";
import { isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

/**
 * Applies the `mcp.install-source` extension point to the catalog items
 * (server entries get install-source env injected there); when no provider is
 * loaded, items stay as published and the profile reports `unavailable`.
 */
async function applyInstallSourceExtension(items: McpRecommendedItem[]): Promise<{
  items: McpRecommendedItem[];
  installSource: McpInstallSourceProfile;
}> {
  const service = getMcpInstallSourceService();
  if (!service) return { items, installSource: unavailableMcpInstallSourceProfile() };
  try {
    const installSource = await service.resolve();
    const resolvedItems = await Promise.all(items.map(async (item) => {
      const server = await service.apply({ ...item.server }, item.install);
      return { ...item, server };
    }));
    return { items: resolvedItems, installSource };
  } catch {
    return { items, installSource: unavailableMcpInstallSourceProfile() };
  }
}

// GET /api/mcp/recommended — the curated MCP catalog from aiti-docs, cached
// on disk for an hour and refreshed when Settings › MCP opens. A provider of
// the `mcp.install-source` extension point enriches items when loaded; core only knows
// that contract.
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  try {
    const loaded = await loadMcpRecommendedCatalog();
    const { items, installSource } = await applyInstallSourceExtension(loaded.catalog.items);
    const body: McpRecommendedResponse = {
      schemaVersion: loaded.catalog.schemaVersion,
      ...(loaded.catalog.updatedAt ? { updatedAt: loaded.catalog.updatedAt } : {}),
      items,
      fetchedAt: loaded.fetchedAt,
      stale: loaded.stale,
      installSource,
    };
    return NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 502 });
  }
}
