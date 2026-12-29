/**
 * aiti-mcp-mirror · standalone MCP download-mirror extension.
 *
 * Picks the faster npm registry (npmmirror in mainland China, npmjs elsewhere),
 * respects explicit user/env registry settings, and injects the chosen mirror
 * into an npm-based MCP server entry (npm_config_registry; Playwright entries
 * also get PLAYWRIGHT_DOWNLOAD_HOST + download timeout).
 *
 * Consumers:
 *   - capability `mcp.mirror` (declared in `provides`), implemented as service
 *     `<extId>.mcp.mirror` (ctx.services) — { resolve(), apply() }; the host MCP
 *     recommendations route resolves the effective provider by capability name.
 *   - HTTP API (authenticated same-origin):
 *       GET  /api/extensions/aiti-mcp-mirror/profile[?refresh=1]
 *       POST /api/extensions/aiti-mcp-mirror/apply  { server, install? }
 *
 * Env controls: AITI_MCP_MIRROR=cn|official|auto, AITI_MCP_NPM_REGISTRY,
 * NPM_CONFIG_REGISTRY/npm_config_registry, AITI_PLAYWRIGHT_DOWNLOAD_HOST /
 * PLAYWRIGHT_DOWNLOAD_HOST (see mirror.ts).
 */
import {
  applyMcpMirrorToServer,
  resetMcpMirrorCacheForTest,
  resolveMcpMirror,
  type McpMirrorInstall,
  type McpMirrorProfile,
  type McpMirrorResolveOptions,
} from "./mirror.ts";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

async function resolveProfile(options: { refresh?: boolean } = {}): Promise<McpMirrorProfile> {
  if (options.refresh) resetMcpMirrorCacheForTest();
  return resolveMcpMirror({ env: process.env } satisfies McpMirrorResolveOptions);
}

async function applyServer(
  server: Record<string, unknown>,
  install?: McpMirrorInstall,
): Promise<Record<string, unknown>> {
  const profile = await resolveProfile();
  return applyMcpMirrorToServer(server, install, profile);
}

export default {
  id: "aiti-mcp-mirror",
  name: "MCP Mirror",
  icon: "icons/globe.svg",
  provides: ["mcp.mirror"],
  ui: {
    i18n: {
      en: {
        "ext.displayName": "MCP Mirror",
      },
    },
  },
  server: {
    startup(ctx: any) {
      // `<extId>.<capability>`: the framework's capabilityService("mcp.mirror")
      // resolves the effective provider and finds this service.
      ctx?.services?.provide?.("aiti-mcp-mirror.mcp.mirror", {
        resolve: resolveProfile,
        apply: applyServer,
      });
      console.log("[aiti-mcp-mirror] ready");
    },
    async api(req: Request, ctx: any) {
      const p: string[] = Array.isArray(ctx?.path) ? ctx.path : [];
      if (req.method === "OPTIONS") return new Response(null, { status: 204 });
      if (p[0] === "profile" && req.method === "GET") {
        try {
          return json(await resolveProfile({ refresh: ctx?.searchParams?.get?.("refresh") === "1" }));
        } catch (error) {
          return json({ error: error instanceof Error ? error.message : String(error) }, 500);
        }
      }
      if (p[0] === "apply" && req.method === "POST") {
        const body = await req.json().catch(() => null) as Record<string, unknown> | null;
        const server = body?.server;
        if (!server || typeof server !== "object" || Array.isArray(server)) {
          return json({ error: "server object required" }, 400);
        }
        const install = body?.install && typeof body.install === "object" && !Array.isArray(body.install)
          ? (body.install as McpMirrorInstall)
          : undefined;
        try {
          const profile = await resolveProfile();
          return json({
            server: applyMcpMirrorToServer(server as Record<string, unknown>, install, profile),
            mirror: profile,
          });
        } catch (error) {
          return json({ error: error instanceof Error ? error.message : String(error) }, 500);
        }
      }
      return json({ error: "not found" }, 404);
    },
  },
};
