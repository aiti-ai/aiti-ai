import { isRecord } from "./is-record.ts";

/**
 * Field metadata and validation for pi-mcp-adapter config files.
 *
 * The adapter itself validates only a few server fields and two settings; its
 * loader accepts unknown keys. Pi Web keeps that permissive contract (unknown
 * fields survive) while validating the known fields it edits, so a typo in a
 * form cannot write an invalid type the adapter silently ignores later.
 */

export type McpAdapterSettingKind = "string" | "number" | "boolean" | "enum" | "string-list" | "json";

export interface McpAdapterSettingMeta {
  key: string;
  kind: McpAdapterSettingKind;
  group: "runtime" | "tools" | "search" | "plugins" | "ui";
  options?: readonly string[];
  /** Enum options are numbers (serialized as select option strings). */
  numeric?: boolean;
  /** Only a user-global source may set it; project sources are ignored. */
  userGlobalOnly?: boolean;
}

export const MCP_ADAPTER_SETTING_FIELDS: readonly McpAdapterSettingMeta[] = [
  { key: "projectServers", kind: "enum", options: ["ask", "allow"], group: "plugins", userGlobalOnly: true },
  { key: "toolPrefix", kind: "enum", options: ["server", "short", "none", "mcp"], group: "tools" },
  { key: "allowInstall", kind: "boolean", group: "plugins" },
  { key: "allowScriptToolSave", kind: "boolean", group: "plugins" },
  { key: "showStatusIcon", kind: "boolean", group: "ui" },
  { key: "mcpFooterStatus", kind: "enum", options: ["full", "compact", "off"], group: "ui" },
  { key: "notifyOnStartupConnect", kind: "boolean", group: "ui" },
  { key: "hostConfigDiscovery", kind: "enum", options: ["off", "prompt", "on"], group: "plugins", userGlobalOnly: true },
  { key: "ancestorConfigRoots", kind: "string-list", group: "plugins", userGlobalOnly: true },
  { key: "agentPluginPaths", kind: "string-list", group: "plugins" },
  { key: "idleTimeout", kind: "number", group: "runtime" },
  { key: "requestTimeoutMs", kind: "number", group: "runtime" },
  { key: "deferWithMissingMetadata", kind: "boolean", group: "runtime" },
  { key: "directTools", kind: "json", group: "tools" },
  { key: "namespaceProxyTools", kind: "boolean", group: "tools" },
  { key: "strictDirectToolArguments", kind: "boolean", group: "tools" },
  { key: "directToolResultDetails", kind: "enum", options: ["lean", "bounded"], group: "tools" },
  { key: "warnOnLargeDirectTools", kind: "boolean", group: "tools" },
  { key: "exposeResources", kind: "boolean", group: "tools" },
  { key: "semanticSearch", kind: "json", group: "search" },
  { key: "extraction", kind: "json", group: "search" },
  { key: "toolResultRendering", kind: "enum", options: ["compact", "boxed"], group: "ui" },
  { key: "collapsedResultLines", kind: "enum", options: ["1", "2", "3"], numeric: true, group: "ui" },
  { key: "approveTools", kind: "json", group: "tools" },
  { key: "disableProxyTool", kind: "boolean", group: "tools" },
  { key: "freezeDirectTools", kind: "boolean", group: "tools" },
  { key: "autoAuth", kind: "boolean", group: "runtime" },
  { key: "sampling", kind: "boolean", group: "runtime" },
  { key: "samplingAutoApprove", kind: "boolean", group: "runtime" },
  { key: "elicitation", kind: "boolean", group: "runtime" },
  { key: "outputGuard", kind: "json", group: "tools" },
  { key: "trace", kind: "json", group: "search" },
  { key: "authRequiredMessage", kind: "string", group: "runtime" },
  { key: "oauthCredentialStore", kind: "enum", options: ["encrypted-file"], group: "runtime" },
  { key: "oauthDir", kind: "string", group: "runtime" },
];

export const MCP_ADAPTER_SETTING_KEYS = new Set(MCP_ADAPTER_SETTING_FIELDS.map((field) => field.key));

export const MCP_ADAPTER_SERVER_KEYS = new Set([
  "description", "command", "args", "socket", "env", "inheritEnv", "cwd", "url", "caFile",
  "headers", "requestHeadersCommand", "auth", "bearerToken", "bearerTokenEnv", "bearerTokenStore",
  "oauth", "lifecycle", "idleTimeout", "requestTimeoutMs", "exposeResources", "directTools",
  "toolPrefix", "includeTools", "excludeTools", "searchKeywords", "approveTools", "openUi",
  "appendStructuredContent", "roots", "debug", "trace", "httpTransport", "pluginDataDir",
  "literalEnv", "protocolVersion", "tasks", "disabled",
]);

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((item) => typeof item === "string");
}

function isStringArrayRecord(value: unknown): value is Record<string, string[]> {
  return isRecord(value) && Object.values(value).every((item) => isStringArray(item));
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function validateOAuth(value: unknown): string | undefined {
  if (value === false) return undefined;
  if (!isRecord(value)) return "oauth must be an object or false";
  if (value.grantType !== undefined && value.grantType !== "authorization_code" && value.grantType !== "client_credentials") {
    return "oauth.grantType must be authorization_code or client_credentials";
  }
  for (const key of [
    "clientId", "clientSecret", "clientMetadataUrl", "scope", "redirectUri", "clientName",
    "clientUri", "logoUri", "authServerMetadataUrl",
  ]) {
    if (value[key] !== undefined && typeof value[key] !== "string") return `oauth.${key} must be a string`;
  }
  if (value.authorizationParams !== undefined && !isStringRecord(value.authorizationParams)) {
    return "oauth.authorizationParams must be an object of strings";
  }
  if (value.skipIssuerMetadataValidation !== undefined && typeof value.skipIssuerMetadataValidation !== "boolean") {
    return "oauth.skipIssuerMetadataValidation must be a boolean";
  }
  return undefined;
}

function isPatchStringRecord(value: unknown): value is Record<string, string | null> {
  return isRecord(value)
    && Object.entries(value).every(([key, item]) => !DANGEROUS_KEYS.has(key) && (item === null || typeof item === "string"));
}

function validateOAuthPatch(value: unknown, allowNull: boolean): string | undefined {
  if (value === false) return undefined;
  if (!isRecord(value)) return "oauth must be an object or false";
  if (value.grantType !== undefined && value.grantType !== null && value.grantType !== "authorization_code" && value.grantType !== "client_credentials") {
    return "oauth.grantType must be authorization_code or client_credentials";
  }
  for (const key of [
    "clientId", "clientSecret", "clientMetadataUrl", "scope", "redirectUri", "clientName",
    "clientUri", "logoUri", "authServerMetadataUrl",
  ]) {
    if (value[key] !== undefined && value[key] !== null && typeof value[key] !== "string") return `oauth.${key} must be a string`;
    if (!allowNull && value[key] === null) return `oauth.${key} must be a string`;
  }
  if (value.authorizationParams !== undefined && value.authorizationParams !== null && !isStringRecord(value.authorizationParams)) {
    return "oauth.authorizationParams must be an object of strings";
  }
  if (!allowNull && value.authorizationParams === null) return "oauth.authorizationParams must be an object of strings";
  if (value.skipIssuerMetadataValidation !== undefined && value.skipIssuerMetadataValidation !== null && typeof value.skipIssuerMetadataValidation !== "boolean") {
    return "oauth.skipIssuerMetadataValidation must be a boolean";
  }
  return undefined;
}

/** Validate one non-deletion server field value; returns an error message or undefined. */
export function validateAdapterServerField(key: string, value: unknown, options: { allowNullDeletes?: boolean } = {}): string | undefined {
  const allowNullDeletes = options.allowNullDeletes === true;
  if (DANGEROUS_KEYS.has(key)) return `field "${key}" is not allowed`;
  const fail = (expected: string) => `${key} must be ${expected}`;
  switch (key) {
    case "command": case "socket": case "caFile": case "cwd": case "url": case "description":
    case "bearerToken": case "bearerTokenEnv": case "toolPrefix": case "pluginDataDir":
      if (typeof value !== "string") return fail("a string");
      if (key === "toolPrefix" && !["server", "short", "none", "mcp"].includes(value as string)) return fail("server, short, none or mcp");
      return undefined;
    case "lifecycle":
      return ["lazy", "eager", "keep-alive", "lazy-keep-alive"].includes(value as string) ? undefined : fail("lazy, eager, keep-alive or lazy-keep-alive");
    case "httpTransport":
      return value === "streamable-http" || value === "sse" ? undefined : fail("streamable-http or sse");
    case "protocolVersion":
      return value === "legacy" || value === "auto" || value === "2026-07-28" ? undefined : fail("legacy, auto or 2026-07-28");
    case "args": case "includeTools": case "excludeTools":
      return isStringArray(value) ? undefined : fail("a list of strings");
    case "env": case "headers":
      return (allowNullDeletes ? isPatchStringRecord(value) : isStringRecord(value)) ? undefined : fail("an object of strings");
    case "searchKeywords":
      return isStringArrayRecord(value) ? undefined : fail("an object mapping names to string lists");
    case "requestHeadersCommand": {
      if (!isRecord(value)) return fail("an object");
      if (typeof value.command !== "string" || value.command.length === 0) return "requestHeadersCommand.command must be a non-empty string";
      if (value.args !== undefined && !isStringArray(value.args)) return "requestHeadersCommand.args must be a list of strings";
      if (value.env !== undefined && !isStringRecord(value.env)) return "requestHeadersCommand.env must be an object of strings";
      if (value.timeoutMs !== undefined && !(isFiniteNumber(value.timeoutMs) && value.timeoutMs > 0)) {
        return "requestHeadersCommand.timeoutMs must be a positive number";
      }
      return undefined;
    }
    case "auth":
      if (value === "oauth" || value === "bearer" || value === false) return undefined;
      if (isRecord(value) && typeof value.provider === "string" && value.provider.trim() !== "") return undefined;
      return fail('"oauth", "bearer", false or { "provider": "name" }');
    case "directTools":
      if (typeof value === "boolean" || value === "search" || isStringArray(value)) return undefined;
      return fail('true, false, "search" or a list of tool names');
    case "approveTools":
      if (typeof value === "boolean" || value === "destructive" || isStringArray(value)) return undefined;
      return fail('true, false, "destructive" or a list of patterns');
    case "inheritEnv": case "literalEnv": case "exposeResources": case "openUi":
    case "appendStructuredContent": case "roots": case "debug": case "trace": case "tasks":
    case "disabled": case "bearerTokenStore":
      return typeof value === "boolean" ? undefined : fail("a boolean");
    case "idleTimeout": case "requestTimeoutMs":
      return isFiniteNumber(value) && value >= 0 ? undefined : fail("a non-negative number");
    case "oauth":
      return validateOAuthPatch(value, allowNullDeletes);
    default:
      // Unknown adapter fields are kept and validated only as JSON values.
      return undefined;
  }
}

/** Validate a patch object for one adapter server entry (null means delete the field). */
export function validateAdapterServerPatch(patch: Record<string, unknown>): string | undefined {
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      if (DANGEROUS_KEYS.has(key)) return `field "${key}" is not allowed`;
      continue;
    }
    const error = validateAdapterServerField(key, value, { allowNullDeletes: key === "env" || key === "headers" || key === "oauth" });
    if (error) return error;
  }
  return undefined;
}

function validateJsonSetting(key: string, value: unknown): string | undefined {
  const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  switch (key) {
    case "directTools":
      return typeof value === "boolean" || value === "search" ? undefined : "directTools must be a boolean or \"search\"";
    case "approveTools":
      return typeof value === "boolean" || value === "destructive" || isStringArray(value)
        ? undefined
        : "approveTools must be a boolean, \"destructive\" or a list of patterns";
    case "semanticSearch":
      if (value === false) return undefined;
      if (!isRecord(value)) return "semanticSearch must be false or an object";
      if (value.allowedServers !== undefined && !isStringArray(value.allowedServers)) return "semanticSearch.allowedServers must be a list of server names";
      if (value.model !== undefined && typeof value.model !== "string") return "semanticSearch.model must be a string";
      if (value.candidateLimit !== undefined && (!isNumber(value.candidateLimit) || value.candidateLimit < 2 || value.candidateLimit > 127)) {
        return "semanticSearch.candidateLimit must be a number from 2 to 127";
      }
      if (value.minProbability !== undefined && (!isNumber(value.minProbability) || value.minProbability < 0 || value.minProbability > 1)) {
        return "semanticSearch.minProbability must be a number from 0 to 1";
      }
      return undefined;
    case "extraction":
      if (value === false) return undefined;
      if (!isRecord(value)) return "extraction must be false or an object";
      if (!isStringArray(value.allowedServers) || value.allowedServers.length === 0) {
        return "extraction.allowedServers must be a non-empty list of server names";
      }
      if (value.model !== undefined && typeof value.model !== "string") return "extraction.model must be a string";
      return undefined;
    case "outputGuard":
      if (typeof value === "boolean") return undefined;
      if (!isRecord(value)) return "outputGuard must be a boolean or an object";
      for (const field of ["maxBytes", "maxLines", "detailsMaxBytes"] as const) {
        if (value[field] !== undefined && (!isNumber(value[field]) || value[field] <= 0)) {
          return `outputGuard.${field} must be a positive number`;
        }
      }
      return undefined;
    case "trace":
      return isRecord(value) ? undefined : "trace must be an object";
    default:
      return undefined;
  }
}

export function validateAdapterSettingValue(key: string, value: unknown): string | undefined {
  if (DANGEROUS_KEYS.has(key)) return `setting "${key}" is not allowed`;
  const meta = MCP_ADAPTER_SETTING_FIELDS.find((field) => field.key === key);
  if (!meta) return undefined;
  switch (meta.kind) {
    case "string":
      return typeof value === "string" ? undefined : `${key} must be a string`;
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? undefined : `${key} must be a number`;
    case "boolean":
      return typeof value === "boolean" ? undefined : `${key} must be a boolean`;
    case "enum":
      if (meta.numeric) {
        return typeof value === "number" && Number.isInteger(value) && (meta.options ?? []).includes(String(value))
          ? undefined
          : `${key} must be one of ${(meta.options ?? []).join(", ")}`;
      }
      return typeof value === "string" && (meta.options ?? []).includes(value)
        ? undefined
        : `${key} must be one of ${(meta.options ?? []).join(", ")}`;
    case "string-list":
      return isStringArray(value) ? undefined : `${key} must be a list of strings`;
    case "json":
      return validateJsonSetting(key, value);
  }
}

/** Validate a settings patch (null means delete the setting). */
export function validateAdapterSettingsPatch(patch: Record<string, unknown>): string | undefined {
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      if (DANGEROUS_KEYS.has(key)) return `setting "${key}" is not allowed`;
      continue;
    }
    const error = validateAdapterSettingValue(key, value);
    if (error) return error;
  }
  return undefined;
}


export const MCP_ADAPTER_IMPORT_KINDS = [
  "cursor", "claude-code", "claude-desktop", "codex", "opencode", "windsurf", "vscode",
] as const;

function validateClaudePlugins(value: unknown): string | undefined {
  if (!Array.isArray(value)) return "claudePlugins must be a list";
  for (const [index, plugin] of value.entries()) {
    if (!isRecord(plugin)) return `claudePlugins[${index}] must be an object`;
    if (typeof plugin.path !== "string" || plugin.path.trim() === "") return `claudePlugins[${index}].path must be a non-empty string`;
    if (plugin.mcp !== undefined && typeof plugin.mcp !== "boolean") return `claudePlugins[${index}].mcp must be a boolean`;
    if (plugin.skills !== undefined && typeof plugin.skills !== "boolean") return `claudePlugins[${index}].skills must be a boolean`;
    if (plugin.mcp !== true && plugin.skills !== true) return `claudePlugins[${index}] must enable mcp, skills, or both`;
  }
  return undefined;
}

function validateScriptTools(value: unknown): string | undefined {
  if (!isRecord(value)) return "scriptTools must be an object";
  for (const [name, tool] of Object.entries(value)) {
    if (!name || DANGEROUS_KEYS.has(name)) return `invalid scriptTools name "${name}"`;
    if (!isRecord(tool)) return `scriptTools.${name} must be an object`;
    if (typeof tool.description !== "string") return `scriptTools.${name}.description must be a string`;
    if (typeof tool.file !== "string" || tool.file.trim() === "") return `scriptTools.${name}.file must be a non-empty string`;
    if (tool.inputSchema !== undefined && !isRecord(tool.inputSchema)) return `scriptTools.${name}.inputSchema must be an object`;
    if (tool.declare !== undefined && typeof tool.declare !== "boolean") return `scriptTools.${name}.declare must be a boolean`;
    for (const key of Object.keys(tool)) {
      if (!["description", "file", "inputSchema", "declare"].includes(key)) return `scriptTools.${name}.${key} is not allowed`;
    }
  }
  return undefined;
}

/** Validate a top-level adapter config patch (`imports`, `claudePlugins`, `scriptTools`; null deletes). */
export function validateAdapterTopLevelPatch(patch: Record<string, unknown>): string | undefined {
  for (const [key, value] of Object.entries(patch)) {
    if (!["imports", "claudePlugins", "scriptTools"].includes(key)) return `top-level field "${key}" is not editable here`;
    if (value === null) continue;
    if (key === "imports") {
      if (!isStringArray(value) || value.some((kind) => !(MCP_ADAPTER_IMPORT_KINDS as readonly string[]).includes(kind))) {
        return `imports must be a list of ${MCP_ADAPTER_IMPORT_KINDS.join(", ")}`;
      }
    } else if (key === "claudePlugins") {
      const error = validateClaudePlugins(value);
      if (error) return error;
    } else {
      const error = validateScriptTools(value);
      if (error) return error;
    }
  }
  return undefined;
}
