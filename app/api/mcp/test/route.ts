import { NextResponse } from "next/server";
import type { McpErrorResponse, McpTestResponse, McpTestTool } from "@/lib/api-types";
import { isMcpEntryRefusal, mcpEntryRefusalResponse, readConnectableMcpEntry } from "@/lib/mcp-entry-request";
import { createTestRedactor, MCP_TEST_MAX_TOOLS, testMcpServer } from "@/lib/mcp-test";
import { detectExternalMcpAdapter } from "@/lib/mcp-external-adapter";
import { runMcpAdapterTest } from "@/lib/mcp-adapter-test";
import { getProjectTrustStatus } from "@/lib/project-trust";
import { isRecord } from "@/lib/is-record";
import { errorMessage } from "@/lib/errors";

export const dynamic = "force-dynamic";

// Settings › MCP's Test (ADR 0006): connects one server of the global
// `mcp.json` or the panel's project `.pi/mcp.json` once, outside any session,
// and answers with what it found (`lib/mcp-test.ts`). It starts a process or
// contacts a URL, and may run a `!command` value, so it re-checks everything
// a session's start would (`readConnectableMcpEntry()`, shared with sign-in):
// MCP is not off, the entry is read from its file (never a config from the
// browser) and valid, it does not reference PI_WEB_PASSWORD, and a project
// entry's folder is allowed and trusted. A global stdio server runs in the
// panel's project when it has one (checked like any cwd), else in the home
// folder, which the answer names.

// POST /api/mcp/test body: { scope, name, cwd? }
// `cwd` is the panel's project: required for a project server, and the
// folder a global stdio server runs in.
export async function POST(req: Request) {
  const entry = await readConnectableMcpEntry(req);
  if (isMcpEntryRefusal(entry)) return mcpEntryRefusalResponse(entry);
  const { scope, name, backend, sourcePath, configKey, config, cwd, project, agentDir, internals } = entry;
  try {
    const target = { scope, name, sourcePath, configKey, config, cwd };
    if (backend !== undefined && backend !== "pi") {
      let projectTrusted = false;
      if (project) {
        try { projectTrusted = getProjectTrustStatus(project.cwd, agentDir).decision === true; } catch { projectTrusted = false; }
      }
      const external = await detectExternalMcpAdapter({ agentDir, cwd: project?.cwd, projectTrusted });
      if (!external?.packageRoot) {
        return NextResponse.json({ error: "pi-mcp-adapter is not installed", reason: "internal" } satisfies McpErrorResponse, { status: 500 });
      }
      const packageRoot = external.packageRoot;
      const redact = createTestRedactor(config, [], internals, []);
      const baseExposure = config.exposure ?? "codemode";
      const exposureForTool = (toolName: string) => {
        const overrides = isRecord(config.toolExposure) ? config.toolExposure : undefined;
        const override = overrides?.[toolName];
        return override === "codemode" || override === "deferred" || override === "direct" || override === "hidden"
          ? override
          : baseExposure;
      };
      const result = await testMcpServer(target, internals, {
        signal: req.signal,
        connect: async (_entry, signal) => {
          const startedAt = Date.now();
          const run = await runMcpAdapterTest({
            packageRoot,
            agentDir,
            cwd,
            name,
            signal,
          });
          const tools: McpTestTool[] = run.tools.slice(0, MCP_TEST_MAX_TOOLS).map((tool) => ({
            name: tool.name,
            ...(tool.description ? { description: redact(tool.description).slice(0, 300) } : {}),
            readOnly: tool.readOnly,
            exposure: exposureForTool(tool.name),
          }));
          return {
            state: run.state,
            tools,
            toolCount: run.toolCount,
            durationMs: Date.now() - startedAt,
            ...(run.resources ? { resources: true as const } : {}),
            ...(run.error ? { error: redact(run.error).slice(0, 2000) } : {}),
          };
        },
      });
      return NextResponse.json({ scope, name, configKey, result } satisfies McpTestResponse);
    }
    const result = await testMcpServer(target, internals, { signal: req.signal });
    return NextResponse.json({ scope, name, configKey, result } satisfies McpTestResponse);
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error), reason: "internal" } satisfies McpErrorResponse, { status: 500 });
  }
}
