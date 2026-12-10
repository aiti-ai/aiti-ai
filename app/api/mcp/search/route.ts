import { NextResponse } from "next/server";
import { mapMcpRegistryPayload } from "@/lib/mcp-registry";
import type { McpRegistryEntry } from "@/lib/mcp-registry";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

// The official MCP Registry: an open REST index of MCP servers (the skills.sh
// counterpart for MCP). Overridable for self-hosted/mirrored registries.
const REGISTRY_API_BASE = process.env.MCP_REGISTRY_API_URL || "https://registry.modelcontextprotocol.io";
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 20;
const FETCH_TIMEOUT_MS = 15_000;

function parseLimit(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(num)));
}

async function searchRegistry(query: string, limit: number): Promise<McpRegistryEntry[]> {
  const url = `${REGISTRY_API_BASE}/v0/servers?search=${encodeURIComponent(query)}&limit=${limit}&version=latest`;
  const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  // The registry refuses queries shorter than 3 characters with a 422 — that is
  // "no matches", not an error the panel should report.
  if (res.status === 422) return [];
  if (!res.ok) throw new Error(`MCP registry search failed: HTTP ${res.status}`);
  return mapMcpRegistryPayload(await res.json());
}

// POST /api/mcp/search  body: { query: string, limit?: number } → { results }
export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }

  const { query, limit } = await req.json().catch(() => ({}) as Record<string, unknown>) as {
    query?: unknown;
    limit?: unknown;
  };
  if (typeof query !== "string" || !query.trim()) {
    return NextResponse.json({ error: "query required" }, { status: 400 });
  }
  try {
    return NextResponse.json({ results: await searchRegistry(query.trim(), parseLimit(limit)) });
  } catch (e: unknown) {
    const message = (e as Error)?.name === "TimeoutError" ? "MCP registry search timed out" : String((e as Error)?.message ?? e);
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
