import { NextResponse } from "next/server";
import { errorMessage } from "@/lib/errors";
import {
  getMcpMirrorService,
  unavailableMcpMirrorProfile,
  type McpMirrorProfile,
} from "@/lib/ext/mcp-mirror";
import {
  loadMcpRecommendedCatalog,
} from "@/lib/mcp-recommended-store";
import type { McpRecommendedItem, McpRecommendedResponse } from "@/lib/mcp-recommended";
import { isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

/**
 * Applies the mirror extension to the catalog items (server entries get the
 * mirror env injected there); when the standalone extension is absent or
 * disabled, items stay as published and the profile reports `unavailable`.
 */
async function applyMirrorExtension(items: McpRecommendedItem[]): Promise<{
  items: McpRecommendedItem[];
  mirror: McpMirrorProfile;
}> {
  const service = getMcpMirrorService();
  if (!service) return { items, mirror: unavailableMcpMirrorProfile() };
  try {
    const mirror = await service.resolve();
    const resolvedItems = await Promise.all(items.map(async (item) => {
      const server = await service.apply({ ...item.server }, item.install);
      return { ...item, server };
    }));
    return { items: resolvedItems, mirror };
  } catch {
    return { items, mirror: unavailableMcpMirrorProfile() };
  }
}

// GET /api/mcp/recommended — the curated MCP catalog from aiti-docs, cached
// on disk for an hour and refreshed when Settings › MCP opens. The mirror
// extension (`aiti-mcp-mirror`) enriches items when installed; core only
// knows the extension point contract.
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  try {
    const loaded = await loadMcpRecommendedCatalog();
    const { items, mirror } = await applyMirrorExtension(loaded.catalog.items);
    const body: McpRecommendedResponse = {
      schemaVersion: loaded.catalog.schemaVersion,
      ...(loaded.catalog.updatedAt ? { updatedAt: loaded.catalog.updatedAt } : {}),
      items,
      fetchedAt: loaded.fetchedAt,
      stale: loaded.stale,
      mirror,
    };
    return NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 502 });
  }
}
