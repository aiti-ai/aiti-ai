import { homedir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import type { McpBackend } from "./api-types.ts";
import { isRecord } from "./is-record.ts";

/** Backends whose MCP server files Settings can edit. */
export const MCP_BACKENDS: readonly McpBackend[] = ["pi", "pi-mcp-adapter", "pi-mcp-adapter-shared"];

export function isMcpBackend(value: unknown): value is McpBackend {
  return value === "pi" || value === "pi-mcp-adapter" || value === "pi-mcp-adapter-shared";
}

/** Whether a backend reads pi-mcp-adapter's server shape (`disabled`, `directTools`, `excludeTools`, ...). */
export function isAdapterBackend(backend: McpBackend): boolean {
  return backend === "pi-mcp-adapter" || backend === "pi-mcp-adapter-shared";
}

export function mcpBackendProjectLabel(backend: McpBackend): string {
  if (backend === "pi") return `${CONFIG_DIR_NAME}/mcp.json`;
  return backend === "pi-mcp-adapter" ? `${CONFIG_DIR_NAME}/mcp-adapter.json` : ".mcp.json";
}

/** The global file of a backend. */
export function mcpBackendGlobalPath(backend: McpBackend, agentDir: string, homeDir: string = homedir()): string {
  if (backend === "pi") return join(agentDir, "mcp.json");
  if (backend === "pi-mcp-adapter") return join(agentDir, "mcp-adapter.json");
  return join(homeDir, ".config", "mcp", "mcp.json");
}

/** The project file of a backend. */
export function mcpBackendProjectPath(backend: McpBackend, cwd: string): string {
  if (backend === "pi") return join(cwd, CONFIG_DIR_NAME, "mcp.json");
  if (backend === "pi-mcp-adapter") return join(cwd, CONFIG_DIR_NAME, "mcp-adapter.json");
  return join(cwd, ".mcp.json");
}

/**
 * Whether an adapter project entry only overrides fields of a global server.
 * The adapter merges such an entry onto the global one of the same name.
 */
export function isAdapterOverrideEntry(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return value.command === undefined && value.url === undefined && value.socket === undefined;
}

/** Merge an adapter project override onto its global entry (the adapter's merge semantics). */
const URL_BOUND_AUTH_FIELDS = [
  "headers", "auth", "oauth", "bearerToken", "bearerTokenEnv", "bearerTokenStore",
  "requestHeadersCommand", "caFile",
] as const;

export function mergeAdapterEntry(globalEntry: unknown, projectEntry: unknown): unknown {
  if (!isRecord(globalEntry) || !isRecord(projectEntry)) return projectEntry;
  const existing = globalEntry;
  const definition = projectEntry;
  let base: Record<string, unknown> = { ...existing };
  if (typeof definition.command === "string") {
    for (const field of [
      "url", "headers", "requestHeadersCommand", "caFile", "auth", "bearerToken",
      "bearerTokenEnv", "bearerTokenStore", "oauth", "httpTransport", "socket",
    ]) delete base[field];
  } else if (typeof definition.url === "string") {
    for (const field of [
      "command", "args", "env", "cwd", "pluginDataDir", "literalEnv", "inheritEnv", "socket",
    ]) delete base[field];
  } else if (typeof definition.socket === "string") {
    for (const field of [
      "command", "args", "env", "cwd", "pluginDataDir", "literalEnv", "inheritEnv", "url",
      "headers", "requestHeadersCommand", "caFile", "auth", "bearerToken", "bearerTokenEnv",
      "bearerTokenStore", "oauth", "httpTransport",
    ]) delete base[field];
  }
  if (typeof definition.url === "string" && definition.url !== existing.url) {
    base = { ...base };
    for (const field of [...URL_BOUND_AUTH_FIELDS, "auth", "oauth"]) {
      if (Object.hasOwn(definition, field)) continue;
      delete base[field];
    }
  }
  return { ...base, ...definition };
}

/**
 * pi-mcp-adapter's server entry, shown as pi's own config shape for validation
 * and display. Unknown adapter-only fields stay out of the Pi-shaped view.
 */
export function adapterEntryToPiEntry(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const out: Record<string, unknown> = {};
  for (const key of ["command", "args", "env", "cwd", "url", "headers", "description", "excludeTools", "timeout"]) {
    if (raw[key] !== undefined) out[key] = raw[key];
  }
  if (isRecord(raw.oauth)) out.oauth = raw.oauth;
  if (isRecord(raw.auth)) out.auth = raw.auth;
  if (raw.disabled === true) out.enabled = false;
  if (raw.directTools === true) {
    out.exposure = "direct";
  } else if (raw.directTools === "search") {
    out.exposure = "deferred";
  } else if (Array.isArray(raw.directTools)) {
    const toolExposure: Record<string, string> = {};
    for (const tool of raw.directTools) {
      if (typeof tool === "string" && tool.length > 0) toolExposure[tool] = "direct";
    }
    if (Object.keys(toolExposure).length > 0) out.toolExposure = toolExposure;
  }
  if (Array.isArray(raw.excludeTools) && raw.excludeTools.length > 0) {
    const toolExposure = isRecord(out.toolExposure) ? { ...out.toolExposure } : {};
    for (const tool of raw.excludeTools) {
      if (typeof tool === "string" && tool.length > 0) toolExposure[tool] = "hidden";
    }
    if (Object.keys(toolExposure).length > 0) out.toolExposure = toolExposure;
  }
  if (raw.auth === "bearer") {
    const headers = isRecord(out.headers) ? { ...out.headers } : {};
    if (headers.Authorization === undefined) {
      if (typeof raw.bearerToken === "string" && raw.bearerToken.length > 0) {
        headers.Authorization = `Bearer ${raw.bearerToken}`;
      } else if (typeof raw.bearerTokenEnv === "string" && raw.bearerTokenEnv.length > 0) {
        headers.Authorization = `Bearer $${raw.bearerTokenEnv}`;
      }
    }
    if (Object.keys(headers).length > 0) out.headers = headers;
  }
  if (typeof raw.requestTimeoutMs === "number" && raw.requestTimeoutMs > 0 && out.timeout === undefined) {
    out.timeout = raw.requestTimeoutMs / 1000;
  }
  return out;
}

/**
 * A pi-shaped server entry prepared for an adapter config file: exposure and
 * `toolExposure` become `directTools`/`excludeTools`, timeout seconds become
 * `requestTimeoutMs`.
 */
export function piEntryToAdapterEntry(config: Record<string, unknown>): Record<string, unknown> {
  const entry: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    if (key === "type" || key === "enabled" || key === "exposure" || key === "toolExposure" || key === "timeout") continue;
    entry[key] = value;
  }
  if (config.enabled === false || config.exposure === "hidden") entry.disabled = true;
  if (config.exposure === "direct") entry.directTools = true;
  else if (config.exposure === "deferred") entry.directTools = "search";
  if (typeof config.timeout === "number" && config.timeout > 0) entry.requestTimeoutMs = Math.round(config.timeout * 1000);

  const excluded = new Set<string>();
  if (Array.isArray(config.excludeTools)) {
    for (const tool of config.excludeTools) if (typeof tool === "string" && tool.length > 0) excluded.add(tool);
  }
  const direct = new Set<string>();
  if (isRecord(config.toolExposure)) {
    for (const [tool, value] of Object.entries(config.toolExposure)) {
      if (value === "hidden") excluded.add(tool);
      else if (value === "direct") direct.add(tool);
    }
  }
  if (excluded.size > 0) entry.excludeTools = [...excluded];
  if (direct.size > 0) entry.directTools = [...direct];
  return entry;
}

/**
 * The env vars a test or sign-in for an adapter entry needs so Pi's own
 * validator can resolve them, even when only adapter-only fields exist.
 */
export function adapterEntryEnvNames(raw: unknown): string[] {
  const config = adapterEntryToPiEntry(raw);
  if (!isRecord(config)) return [];
  const names = new Set<string>();
  if (isRecord(config.env)) {
    for (const [key, value] of Object.entries(config.env)) {
      if (typeof value === "string" && value.startsWith("!")) continue;
      if (typeof value === "string" && value.startsWith("$")) names.add(key);
    }
  }
  return [...names];
}
