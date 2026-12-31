import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { McpTestTool } from "./api-types.ts";
import { resolveNodeBinary } from "./node-cli.ts";
import { mcpAdapterChildEnv } from "./mcp-adapter-probe.ts";

/**
 * Connect one effective pi-mcp-adapter server once through the adapter's own
 * McpServerManager in a child process, so adapter-only fields (socket,
 * lifecycle, lifecycle env rules, requestHeadersCommand, bearerTokenStore, ...)
 * are honoured. The route wraps this with the same queue, deadline, status
 * recording and result shape as Pi's Test; output is masked before returning.
 */

const ADAPTER_TEST_TIMEOUT_MS = 16_000;
const ADAPTER_TEST_MAX_OUTPUT_BYTES = 1024 * 1024;

export interface McpAdapterTestRun {
  state: "connected" | "needs-auth" | "failed";
  tools: { name: string; description?: string; readOnly: boolean }[];
  toolCount: number;
  resources?: true;
  error?: string;
}

const TEST_SCRIPT = String.raw`
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

let inputText = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { inputText += chunk; });
process.stdin.on("end", async () => {
  let manager;
  try {
    const input = JSON.parse(inputText);
    const url = (file) => pathToFileURL(join(input.packageRoot, "dist", file)).href;
    const config = await import(url("config.js"));
    const { McpServerManager, isUnauthorizedHttpError } = await import(url("server-manager.js"));
    const auth = await import(url("mcp-auth.js"));
    const utils = await import(url("utils.js"));
    config.setPiMcpConfigEnabled(true);
    const loaded = config.loadMcpConfigWithSources(undefined, input.cwd);
    const settings = loaded.config.settings ?? {};
    const definition = loaded.config.mcpServers?.[input.name];
    if (!definition) {
      process.stdout.write(JSON.stringify({ state: "failed", tools: [], toolCount: 0, error: "Server not found in effective pi-mcp-adapter config" }));
      return;
    }
    if (definition.disabled === true) {
      process.stdout.write(JSON.stringify({ state: "failed", tools: [], toolCount: 0, error: "Server is disabled in pi-mcp-adapter config" }));
      return;
    }
    const authOptions = auth.getAuthStorageOptions(settings.oauthDir, input.cwd, settings.oauthCredentialStore);
    if (definition.url && typeof definition.auth === "object") {
      process.stdout.write(JSON.stringify({ state: "needs-auth", tools: [], toolCount: 0, error: "Signs in with a Pi provider: use /login " + String(definition.auth.provider ?? "") + " in Pi" }));
      return;
    }
    let anonymous = false;
    if (definition.url) {
      let resolvedUrl;
      try {
        resolvedUrl = utils.resolveServerUrl(definition);
      } catch {
        process.stdout.write(JSON.stringify({ state: "failed", tools: [], toolCount: 0, error: "URL is invalid or has unset environment variables" }));
        return;
      }
      if (utils.supportsOAuth(definition)) {
        const stored = auth.inspectAuthForUrl(input.name, resolvedUrl, authOptions);
        if (stored.status === "unavailable") {
          process.stdout.write(JSON.stringify({ state: "failed", tools: [], toolCount: 0, error: stored.message }));
          return;
        }
        if (stored.status === "absent" || !(stored.entry.tokens?.accessToken || stored.entry.tokens?.refreshToken)) {
          if (definition.auth === "oauth") {
            process.stdout.write(JSON.stringify({ state: "needs-auth", tools: [], toolCount: 0, error: "sign-in required: run /mcp-auth " + input.name + " in Pi" }));
            return;
          }
          anonymous = true;
        }
      }
    }
    const connectDefinition = { ...definition, debug: false, ...(anonymous ? { oauth: false } : {}) };
    manager = new McpServerManager(input.cwd);
    manager.setDefaultRequestTimeoutMs(settings.requestTimeoutMs);
    manager.setAuthStorageOptions(authOptions);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const connection = await manager.connect(input.name, connectDefinition, controller.signal);
      const state = connection.status === "needs-auth" ? "needs-auth" : "connected";
      const tools = state === "connected"
        ? connection.tools.map((tool) => ({
          name: tool.name,
          ...(typeof tool.description === "string" && tool.description ? { description: tool.description.slice(0, 4000) } : {}),
          readOnly: tool.annotations?.readOnlyHint === true,
        }))
        : [];
      process.stdout.write(JSON.stringify({
        state,
        tools,
        toolCount: tools.length,
        ...(state === "connected" && connection.resources?.length > 0 ? { resources: true } : {}),
        ...(state === "needs-auth" ? { error: "sign-in required: run /mcp-auth " + input.name + " in Pi" } : {}),
      }));
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    process.stdout.write(JSON.stringify({
      state: "failed",
      tools: [],
      toolCount: 0,
      error: error instanceof Error ? error.message.slice(0, 2000) : String(error).slice(0, 2000),
    }));
  } finally {
    if (manager) {
      try { await Promise.race([manager.closeAll(), new Promise((resolve) => setTimeout(resolve, 1500))]); } catch { /* best effort */ }
    }
    process.exit(0);
  }
});
`;

export function runMcpAdapterTest(options: {
  packageRoot?: string;
  agentDir: string;
  homeDir?: string;
  cwd: string;
  name: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<McpAdapterTestRun> {
  const packageRoot = options.packageRoot;
  if (!packageRoot || !existsSync(join(packageRoot, "dist", "server-manager.js")) || !existsSync(join(packageRoot, "dist", "config.js"))) {
    return Promise.resolve({ state: "failed", tools: [], toolCount: 0, error: "pi-mcp-adapter is not installed" });
  }
  const homeDir = options.homeDir ?? homedir();
  const timeoutMs = options.timeoutMs ?? ADAPTER_TEST_TIMEOUT_MS;
  return new Promise((resolve) => {
    let settled = false;
    let output = "";
    let timedOut = false;
    const finish = (result: McpAdapterTestRun) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const child = spawn(resolveNodeBinary(), ["--input-type=module", "-e", TEST_SCRIPT], {
      cwd: options.cwd,
      env: mcpAdapterChildEnv(options.agentDir, homeDir, packageRoot),
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch { /* gone */ }
      finish({ state: "failed", tools: [], toolCount: 0, error: `Test did not finish within ${Math.round(timeoutMs / 1000)}s` });
    }, timeoutMs);
    timer.unref?.();
    const onAbort = () => {
      try { child.kill("SIGTERM"); } catch { /* gone */ }
      finish({ state: "failed", tools: [], toolCount: 0, error: "Test cancelled" });
    };
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      if (Buffer.byteLength(output, "utf8") > ADAPTER_TEST_MAX_OUTPUT_BYTES) {
        try { child.kill("SIGKILL"); } catch { /* gone */ }
        finish({ state: "failed", tools: [], toolCount: 0, error: "Test output was too large" });
      }
    });
    child.on("error", () => finish({ state: "failed", tools: [], toolCount: 0, error: "Could not start pi-mcp-adapter test" }));
    child.on("close", () => {
      if (settled || timedOut) return;
      try {
        const parsed = JSON.parse(output.trim()) as Record<string, unknown>;
        const state = parsed.state === "connected" ? "connected" : parsed.state === "needs-auth" ? "needs-auth" : "failed";
        const tools: McpTestTool[] = [];
        if (state === "connected" && Array.isArray(parsed.tools)) {
          for (const item of parsed.tools) {
            if (!item || typeof item !== "object") continue;
            const record = item as Record<string, unknown>;
            if (typeof record.name !== "string" || !record.name) continue;
            tools.push({
              name: record.name,
              ...(typeof record.description === "string" && record.description ? { description: record.description } : {}),
              readOnly: record.readOnly === true,
              exposure: "codemode",
            });
          }
        }
        finish({
          state,
          tools,
          toolCount: typeof parsed.toolCount === "number" ? parsed.toolCount : tools.length,
          ...(parsed.resources === true ? { resources: true } : {}),
          ...(typeof parsed.error === "string" && parsed.error ? { error: parsed.error } : {}),
        });
      } catch {
        finish({ state: "failed", tools: [], toolCount: 0, error: "pi-mcp-adapter test returned invalid output" });
      }
    });
    try {
      child.stdin.end(JSON.stringify({
        packageRoot,
        agentDir: options.agentDir,
        homeDir,
        cwd: options.cwd,
        name: options.name,
      }));
    } catch {
      finish({ state: "failed", tools: [], toolCount: 0, error: "Could not start pi-mcp-adapter test" });
    }
  });
}
