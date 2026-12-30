import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { McpAdapterInfo, McpAdapterProvenanceInfo, McpAdapterSourceInfo, McpAdapterConflictInfo, McpAdapterEffectiveServerInfo } from "./api-types.ts";
import { resolveNodeBinary } from "./node-cli.ts";

/**
 * Read-only snapshot of pi-mcp-adapter's effective config, produced by the
 * adapter's own public loader (`pi-mcp-adapter/config` = dist/config.js) in a
 * short-lived child process. The child never connects to a server, starts
 * OAuth, or runs `!command` values; its output carries file paths, field
 * presence, effective flags and settings, never env/header/secret values.
 */

const PROBE_TIMEOUT_MS = 3_000;
const PROBE_MAX_OUTPUT_BYTES = 1024 * 1024;

export interface McpAdapterProbeResult extends Omit<McpAdapterInfo, "active" | "probeError"> {
  ok: true;
}

export interface McpAdapterProbeFailure {
  ok: false;
  reason: "unavailable" | "failed" | "timeout";
}

const PROBE_SCRIPT = String.raw`
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

let inputText = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { inputText += chunk; });
process.stdin.on("end", async () => {
  try {
    const input = JSON.parse(inputText);
    const config = await import(pathToFileURL(join(input.packageRoot, "dist", "config.js")).href);
    if (typeof config.setPiMcpConfigEnabled === "function") config.setPiMcpConfigEnabled(true);
    const summary = config.getMcpDiscoverySummary(undefined, input.cwd, { includeHostConfigs: false });
    const loaded = config.loadMcpConfigWithSources(undefined, input.cwd);
    const provenance = {};
    for (const [name, entry] of config.getServerProvenance(undefined, input.cwd)) {
      provenance[name] = {
        path: entry.path,
        kind: entry.kind,
        ...(entry.importKind !== undefined ? { importKind: entry.importKind } : {}),
        ...(entry.ignoredSettings !== undefined ? { ignoredSettings: entry.ignoredSettings } : {}),
      };
    }
    const effectiveServers = {};
    for (const [name, entry] of Object.entries(loaded.config.mcpServers ?? {})) {
      if (!entry || typeof entry !== "object") continue;
      effectiveServers[name] = {
        disabled: entry.disabled === true,
        ...(entry.directTools !== undefined ? { directTools: entry.directTools } : {}),
        ...(typeof entry.lifecycle === "string" ? { lifecycle: entry.lifecycle } : {}),
        ...(typeof entry.toolPrefix === "string" ? { toolPrefix: entry.toolPrefix } : {}),
        hasCommand: typeof entry.command === "string",
        hasUrl: typeof entry.url === "string",
        hasSocket: typeof entry.socket === "string",
      };
    }
    const sources = Array.isArray(summary.sources) ? summary.sources.map((source) => ({
      id: String(source.id),
      label: String(source.label ?? source.id),
      path: String(source.path),
      exists: source.exists === true,
      scope: source.scope === "project" ? "project" : "global",
      kind: source.kind === "shared" ? "shared" : "pi",
      serverCount: typeof source.serverCount === "number" ? source.serverCount : 0,
    })) : [];
    const conflicts = Array.isArray(summary.conflicts) ? summary.conflicts.map((conflict) => ({
      serverName: String(conflict.serverName),
      sources: Array.isArray(conflict.sources) ? conflict.sources.map((item) => ({
        kind: item.kind === "shared" ? "shared" : item.kind === "pi" ? "pi" : "host",
        path: String(item.path),
      })) : [],
      winner: {
        kind: conflict.winner?.kind === "shared" ? "shared" : conflict.winner?.kind === "pi" ? "pi" : "host",
        path: String(conflict.winner?.path ?? ""),
      },
    })) : [];
    const configuredImports = Array.isArray(loaded.config.imports) ? loaded.config.imports.map(String) : [];
    const claudePlugins = Array.isArray(loaded.config.claudePlugins) ? loaded.config.claudePlugins.map((plugin) => ({
      path: String(plugin?.path ?? ""),
      ...(typeof plugin?.mcp === "boolean" ? { mcp: plugin.mcp } : {}),
      ...(typeof plugin?.skills === "boolean" ? { skills: plugin.skills } : {}),
    })).filter((plugin) => plugin.path) : [];
    const scriptTools = loaded.config.scriptTools && typeof loaded.config.scriptTools === "object"
      ? Object.entries(loaded.config.scriptTools).map(([name, definition]) => ({
        name,
        description: String(definition?.description ?? ""),
        file: String(definition?.file ?? ""),
        ...(typeof definition?.declare === "boolean" ? { declare: definition.declare } : {}),
      }))
      : [];
    const imports = configuredImports.map((kind) => ({ kind, path: "", serverCount: 0 }));
    const agentPlugins = Array.isArray(summary.agentPlugins) ? summary.agentPlugins.map((item) => ({
      path: String(item.path ?? ""),
      name: String(item.name ?? ""),
      serverCount: typeof item.serverCount === "number" ? item.serverCount : 0,
    })) : [];
    process.stdout.write(JSON.stringify({
      ok: true,
      sources,
      conflicts,
      imports,
      agentPlugins,
      hostConfigDiscovery: typeof summary.hostConfigDiscovery === "string" ? summary.hostConfigDiscovery : undefined,
      projectServers: [...loaded.projectServers.keys()],
      provenance,
      effectiveServers,
      settings: loaded.config.settings && typeof loaded.config.settings === "object" ? loaded.config.settings : {},
      configuredImports,
      claudePlugins,
      scriptTools,
      projectServerPolicy: loaded.projectServerPolicy === "allow" ? "allow" : "ask",
      scriptToolIssues: Array.isArray(loaded.scriptToolIssues) ? loaded.scriptToolIssues.map(String) : [],
    }));
  } catch {
    process.stdout.write(JSON.stringify({ ok: false }));
  }
});
`;

export function mcpAdapterChildEnv(agentDir: string, homeDir: string, packageRoot: string): NodeJS.ProcessEnv {
  const env = {} as NodeJS.ProcessEnv;
  const pass = [
    "PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "SystemRoot", "COMSPEC", "ComSpec",
    "TEMP", "TMP", "TMPDIR", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
    "LANG", "LC_ALL", "PI_PACKAGE_DIR",
  ];
  for (const key of pass) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env.HOME = homeDir;
  env.USERPROFILE = homeDir;
  env.PI_CODING_AGENT_DIR = agentDir;
  if (process.env.PI_MCP_CONFIG_MODE !== undefined) env.PI_MCP_CONFIG_MODE = process.env.PI_MCP_CONFIG_MODE;
  env.PI_MCP_ADAPTER_PROBE_ROOT = packageRoot;
  return env;
}

/** Run the adapter's read-only loader in a child process; never rejects. */
export function probeMcpAdapter(options: {
  packageRoot?: string;
  agentDir: string;
  homeDir?: string;
  cwd?: string;
  timeoutMs?: number;
}): Promise<McpAdapterProbeResult | McpAdapterProbeFailure> {
  const packageRoot = options.packageRoot;
  if (!packageRoot || !existsSync(join(packageRoot, "dist", "config.js"))) {
    return Promise.resolve({ ok: false, reason: "unavailable" });
  }
  const homeDir = options.homeDir ?? homedir();
  const cwd = options.cwd ?? options.agentDir;
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  return new Promise((resolve) => {
    let settled = false;
    let output = "";
    let failure: McpAdapterProbeFailure | undefined;
    const finish = (result: McpAdapterProbeResult | McpAdapterProbeFailure) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const child = spawn(resolveNodeBinary(), ["--input-type=module", "-e", PROBE_SCRIPT], {
      cwd,
      env: mcpAdapterChildEnv(options.agentDir, homeDir, packageRoot),
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      failure = { ok: false, reason: "timeout" };
      try { child.kill("SIGKILL"); } catch { /* gone */ }
      finish({ ok: false, reason: "timeout" });
    }, timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      if (Buffer.byteLength(output, "utf8") > PROBE_MAX_OUTPUT_BYTES) {
        failure = { ok: false, reason: "failed" };
        try { child.kill("SIGKILL"); } catch { /* gone */ }
        finish({ ok: false, reason: "failed" });
      }
    });
    child.on("error", () => finish(failure ?? { ok: false, reason: "failed" }));
    child.on("close", () => {
      if (failure) return finish(failure);
      try {
        const parsed = JSON.parse(output.trim()) as Record<string, unknown>;
        if (parsed.ok !== true) return finish({ ok: false, reason: "failed" });
        const result: McpAdapterProbeResult = {
          ok: true,
          sources: Array.isArray(parsed.sources) ? parsed.sources as McpAdapterSourceInfo[] : [],
          conflicts: Array.isArray(parsed.conflicts) ? parsed.conflicts as McpAdapterConflictInfo[] : [],
          imports: Array.isArray(parsed.imports) ? parsed.imports as { kind: string; path: string; serverCount: number }[] : [],
          agentPlugins: Array.isArray(parsed.agentPlugins) ? parsed.agentPlugins as { path: string; name: string; serverCount: number }[] : [],
          ...(typeof parsed.hostConfigDiscovery === "string" ? { hostConfigDiscovery: parsed.hostConfigDiscovery } : {}),
          projectServers: Array.isArray(parsed.projectServers) ? parsed.projectServers.map(String) : [],
          provenance: parsed.provenance && typeof parsed.provenance === "object" ? parsed.provenance as Record<string, McpAdapterProvenanceInfo> : {},
          effectiveServers: parsed.effectiveServers && typeof parsed.effectiveServers === "object" ? parsed.effectiveServers as Record<string, McpAdapterEffectiveServerInfo> : {},
          settings: parsed.settings && typeof parsed.settings === "object" && !Array.isArray(parsed.settings) ? parsed.settings as Record<string, unknown> : {},
          configuredImports: Array.isArray(parsed.configuredImports) ? parsed.configuredImports.map(String) : [],
          claudePlugins: Array.isArray(parsed.claudePlugins) ? parsed.claudePlugins as { path: string; mcp?: boolean; skills?: boolean }[] : [],
          scriptTools: Array.isArray(parsed.scriptTools) ? parsed.scriptTools as { name: string; description: string; file: string; declare?: boolean }[] : [],
          projectServerPolicy: parsed.projectServerPolicy === "allow" ? "allow" : "ask",
          scriptToolIssues: Array.isArray(parsed.scriptToolIssues) ? parsed.scriptToolIssues.map(String) : [],
        };
        finish(result);
      } catch {
        finish({ ok: false, reason: "failed" });
      }
    });
    try {
      child.stdin.end(JSON.stringify({ packageRoot, cwd }));
    } catch {
      finish({ ok: false, reason: "failed" });
    }
  });
}
