import type { McpServerConfig, McpTransportFactory } from "@earendil-works/pi-coding-agent";
import type { McpConfigFieldRef } from "./api-types.ts";
import { findWebPasswordField, resolvedConfigValues, WEB_PASSWORD_VARIABLE, type McpResolvedConfigValue } from "./mcp-config-values.ts";
import type { PiSdkInternals, StdioTransportOptions } from "./pi-sdk-internals.ts";
import { sanitizeProjectCommandEnvironment } from "./project-command-env.ts";
import { applyDisplayEnvironment } from "./session-display.ts";

// The resolved-value walk and the PI_WEB_PASSWORD rule are client-safe (`lib/mcp-config-values.ts`).
export { findWebPasswordField, resolvedConfigValues, WEB_PASSWORD_VARIABLE, type McpResolvedConfigValue };

// MCP servers are started on behalf of a project like its bash commands, so
// they get the same environment: the server's own, without the variables that
// configure or guard this Next.js process (ADR 0006, "Safety → Environment").
// The SDK's default stdio transport passes the whole `process.env` instead.


type TransportInternals = Pick<
  PiSdkInternals,
  "createDefaultTransport" | "StdioTransport" | "getConfigValueEnvVarNames" | "isCommandConfigValue"
>;
type ConfigValueInternals = Pick<PiSdkInternals, "getConfigValueEnvVarNames" | "isCommandConfigValue">;

export interface PiWebMcpTransportOptions {
  /** Environment stdio servers start from, before sanitizing. Defaults to `process.env` at connect time. */
  baseEnvironment?: NodeJS.ProcessEnv;
  /** Per-session command env (display binding + AITI_SESSION_ID); evaluated when a server connects.
   *  `displayEnvironment` is the legacy alias, still accepted. */
  commandEnvironment?: () => Record<string, string>;
  displayEnvironment?: () => Record<string, string>;
  /** Browser env without a session override (subagent MCP hosts / paths with no commandEnvironment). */
  browserEnvironment?: () => Record<string, string>;
  /** Extra argv for chrome-devtools-mcp stdio servers, from the session browser binding
   *  (the server reads no browser env); evaluated when a server connects. */
  browserSpawnArgs?: () => string[];
  platform?: NodeJS.Platform;
}

/** `env "KEY"`, `header "Name"` or `oauth.clientSecret`, for messages. */
export function describeConfigField(field: McpConfigFieldRef): string {
  if (field.kind === "oauth-client-secret") return "oauth.clientSecret";
  return `${field.kind} "${field.name}"`;
}

/** `findWebPasswordField()` as the field's description, for messages. */
export function findWebPasswordReference(
  config: McpServerConfig,
  internals: ConfigValueInternals,
): string | undefined {
  const field = findWebPasswordField(config, internals);
  return field && describeConfigField(field);
}

/** The sanitized environment with the server's own `env` on top; a Windows name replaces any casing of itself. */
function serverEnvironment(
  baseEnvironment: NodeJS.ProcessEnv,
  configured: Record<string, string>,
  platform: NodeJS.Platform,
): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(sanitizeProjectCommandEnvironment(baseEnvironment, platform))) {
    if (value !== undefined) environment[name] = value;
  }
  for (const [name, value] of Object.entries(configured)) {
    if (platform === "win32") {
      for (const existing of Object.keys(environment)) {
        if (existing.toUpperCase() === name.toUpperCase()) delete environment[existing];
      }
    }
    environment[name] = value;
  }
  return environment;
}

/** Whether a stdio spawn launches chrome-devtools-mcp: direct bin, or via npx/bunx
 *  (`-y chrome-devtools-mcp@latest`). Matches the package-name token only, so
 *  unrelated args never trigger the translation. */
export function isChromeDevtoolsMcpSpawn(options: { command: string; args?: readonly string[] }): boolean {
  const token = /(?:^|[\\/@])chrome-devtools-mcp(@[^/\\]*)?([/\\]|$)/;
  return [options.command, ...(options.args ?? [])].some((t) => token.test(String(t)));
}

/** Merge browser-binding argv into the server's argv; explicit user flags win.
 *  Returns undefined when nothing was added (keep the original array). */
export function mergeChromeDevtoolsArgs(
  existing: readonly string[] | undefined,
  extra: readonly string[],
): string[] | undefined {
  if (!extra.length) return undefined;
  const out = (existing ?? []).map(String);
  const joined = "\n" + out.join("\n") + "\n";
  const explicitExecutable = /\n--(executablePath|channel|browserUrl|wsEndpoint|autoConnect)(=|\n|$)/.test(joined)
    || /\n-u(=|\n|$)/.test(joined);
  const explicitHeadless = /\n--(?:no-)?headless(?:=|\n|$)/.test(joined);
  for (let i = 0; i < extra.length; i++) {
    const flag = String(extra[i]);
    if (flag === "--executablePath") {
      const value = String(extra[i + 1] ?? "");
      i++;
      if (!explicitExecutable && value && !out.includes(value)) out.push("--executablePath", value);
    } else if (flag === "--headless") {
      if (!explicitHeadless) out.push("--headless");
    } else {
      out.push(flag);
    }
  }
  return out.length === (existing ?? []).length ? undefined : out;
}

/**
 * The transport factory pi-web gives the SDK's MCP connections. HTTP servers
 * use the SDK's transport unchanged. A stdio server gets the transport the
 * SDK would build, with every option it passes (command and args with `~`
 * expanded, cwd resolved against the session, piped stderr) and its `env`
 * values resolved by the SDK, but started with `inheritEnv: false` from the
 * sanitized environment. It never falls back to the SDK's stdio transport.
 */
export function createPiWebMcpTransportFactory(
  internals: TransportInternals,
  options: PiWebMcpTransportOptions = {},
): McpTransportFactory {
  const platform = options.platform ?? process.platform;
  return (entry, cwd, authProvider) => {
    const field = findWebPasswordReference(entry.config, internals);
    if (field) {
      throw new Error(`MCP server "${entry.name}" ${field} references ${WEB_PASSWORD_VARIABLE}, which Pi Web does not pass to MCP servers`);
    }
    const transport = internals.createDefaultTransport(entry, cwd, authProvider);
    if ("url" in entry.config) return transport;
    if (!(transport instanceof internals.StdioTransport)) {
      throw new Error(`MCP server "${entry.name}": the SDK did not create a stdio transport`);
    }
    const { env: configured = {}, ...stdioOptions } = transport.options;
    // `env` must hold only the entry's own values; anything else would be the
    // SDK passing environment that pi-web has not sanitized.
    const declared = new Set(Object.keys(entry.config.env ?? {}));
    const unexpected = Object.keys(configured).find((name) => !declared.has(name));
    if (unexpected !== undefined) {
      throw new Error(`MCP server "${entry.name}": the SDK set environment variable ${unexpected}, which its config does not declare`);
    }
    let sessionEnv = applyDisplayEnvironment(
      options.baseEnvironment ?? process.env,
      (options.commandEnvironment ?? options.displayEnvironment)?.(),
    );
    if (options.browserEnvironment) {
      sessionEnv = applyDisplayEnvironment(sessionEnv, options.browserEnvironment());
    }
    const finalOptions: StdioTransportOptions = {
      ...stdioOptions,
      env: serverEnvironment(sessionEnv, configured, platform),
      inheritEnv: false,
    };
    const spawnArgs = options.browserSpawnArgs?.() ?? [];
    if (spawnArgs.length && isChromeDevtoolsMcpSpawn({ command: stdioOptions.command, args: stdioOptions.args })) {
      const merged = mergeChromeDevtoolsArgs(stdioOptions.args, spawnArgs);
      if (merged) finalOptions.args = merged;
    }
    return new internals.StdioTransport(finalOptions);
  };
}
