/**
 * The official MCP Registry (registry.modelcontextprotocol.io) mapping: its
 * `/v0/servers` payload normalized into the shape the toolbox panel renders.
 * Pure, so the route stays a thin fetch and the mapping stays testable.
 */

export interface McpRegistryRemote {
  type: string;
  url: string;
}

export interface McpRegistryEntry {
  /** Registry name, e.g. `ai.alexein/memory`. */
  name: string;
  title: string;
  description: string;
  version: string;
  websiteUrl: string;
  repository: string;
  /** First remote endpoint, when the server offers one (remote servers only). */
  remote: McpRegistryRemote | null;
  /** Deployable packages, `npm:name@version` style labels, when stdio-only. */
  packages: string[];
  status: string;
  updatedAt: string;
}

interface RegistryServerPayload {
  name?: string;
  title?: string;
  description?: string;
  version?: string;
  websiteUrl?: string;
  repository?: { url?: string };
  remotes?: Array<{ type?: string; url?: string }>;
  packages?: Array<{ registryType?: string; registry_type?: string; identifier?: string; version?: string }>;
}

interface RegistryItemPayload {
  server?: RegistryServerPayload;
  /** Registry metadata rides beside the server object, not inside it. */
  _meta?: Record<string, { status?: string; updatedAt?: string } | undefined>;
}

function metaOf(item: RegistryItemPayload): { status?: string; updatedAt?: string } {
  const meta = item._meta;
  if (!meta || typeof meta !== "object") return {};
  const official = Object.entries(meta).find(([key]) => key.endsWith("registry/official"));
  return (official?.[1] ?? {}) as { status?: string; updatedAt?: string };
}

function packageLabel(pkg: NonNullable<RegistryServerPayload["packages"]>[number]): string {
  const kind = (pkg.registryType ?? pkg.registry_type ?? "").replace(/^registry:/, "");
  const id = pkg.identifier ?? "";
  const version = pkg.version ?? "";
  return [kind, id && version ? `${id}@${version}` : id].filter(Boolean).join(":");
}

/** Normalizes the `/v0/servers` payload; non-server shapes are skipped. */
export function mapMcpRegistryPayload(payload: unknown): McpRegistryEntry[] {
  const servers = (payload as { servers?: unknown })?.servers;
  if (!Array.isArray(servers)) return [];
  const entries: McpRegistryEntry[] = [];
  for (const rawItem of servers) {
    if (!rawItem || typeof rawItem !== "object") continue;
    const item = rawItem as RegistryItemPayload;
    const server = item.server;
    if (!server || typeof server !== "object") continue;
    const s = server as RegistryServerPayload;
    if (typeof s.name !== "string" || !s.name) continue;
    const meta = metaOf(item);
    const remote = Array.isArray(s.remotes)
      ? s.remotes.map((r) => ({ type: r?.type ?? "", url: r?.url ?? "" })).find((r) => r.url) ?? null
      : null;
    entries.push({
      name: s.name,
      title: typeof s.title === "string" ? s.title : "",
      description: typeof s.description === "string" ? s.description : "",
      version: typeof s.version === "string" ? s.version : "",
      websiteUrl: typeof s.websiteUrl === "string" ? s.websiteUrl : "",
      repository: typeof s.repository?.url === "string" ? s.repository.url : "",
      remote: remote && remote.url ? remote : null,
      packages: Array.isArray(s.packages) ? s.packages.map(packageLabel).filter(Boolean) : [],
      status: meta.status ?? "",
      updatedAt: meta.updatedAt ?? "",
    });
  }
  return entries;
}

/** `ai.alexein/memory` → `memory` — the default name the server lands under in mcp.json. */
export function registryShortName(name: string): string {
  const segments = name.split("/").filter(Boolean);
  const last = segments[segments.length - 1] ?? name;
  const sanitized = last.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return sanitized || "";
}
