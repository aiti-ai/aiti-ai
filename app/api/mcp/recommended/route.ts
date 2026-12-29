import { NextResponse } from "next/server";
import { errorMessage } from "@/lib/errors";
import { resolveMcpMirror, type McpMirrorProfile } from "@/lib/mcp-mirror";
import { loadMcpRecommendedCatalog } from "@/lib/mcp-recommended-store";
import type { McpRecommendedResponse } from "@/lib/mcp-recommended";
import { isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

// GET /api/mcp/recommended — the curated MCP catalog from aiti-docs, cached
// on disk for an hour and refreshed when Settings › MCP opens. The response
// also carries the detected download mirror so the panel writes the same
// registry/env values it shows in the detail pane.
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  try {
    const [loaded, mirror] = await Promise.all([
      loadMcpRecommendedCatalog(),
      resolveMcpMirror({ env: process.env }).catch<McpMirrorProfile>(() => ({
        mode: "official",
        npmRegistry: "https://registry.npmjs.org/",
        source: "probe:fallback",
      })),
    ]);
    const body: McpRecommendedResponse = {
      schemaVersion: loaded.catalog.schemaVersion,
      ...(loaded.catalog.updatedAt ? { updatedAt: loaded.catalog.updatedAt } : {}),
      items: loaded.catalog.items,
      fetchedAt: loaded.fetchedAt,
      stale: loaded.stale,
      mirror,
    };
    return NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 502 });
  }
}

