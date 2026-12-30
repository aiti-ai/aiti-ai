/**
 * Recommended MCP catalog stored in aiti-docs (`mcp-recommended.json`): strict
 * parsing/validation, localized text lookup, server-config serialization with
 * install-source env, and the client-side check whether a recommendation needs fields
 * on the add pane. Pure, shared by the API route and the settings panel.
 */

import { isValidServerName, parseMcpImport } from "./mcp-import.ts";
import type { McpInstallSourceProfile } from "./ext/mcp-install-source.ts";
import { isRecord } from "./is-record.ts";
import { validateAdapterServerField } from "./mcp-adapter-schema.ts";

export type McpRecommendedAuth = "none" | "token" | "oauth" | "config";

export interface McpRecommendedInstall {
  kind: "npm" | "http";
  playwright?: boolean;
}

export interface McpRecommendedItem {
  id: string;
  name: string;
  title: Record<string, string>;
  description: Record<string, string>;
  category?: Record<string, string>;
  homepage?: string;
  auth: McpRecommendedAuth;
  install: McpRecommendedInstall;
  server: Record<string, unknown>;
  /** Optional pi-mcp-adapter-specific defaults, applied when adding to adapter configs. */
  adapter?: Record<string, unknown>;
}

const RECOMMENDED_ADAPTER_KEYS = new Set([
  "lifecycle", "idleTimeout", "requestTimeoutMs", "directTools", "toolPrefix", "includeTools",
  "excludeTools", "searchKeywords", "approveTools", "exposeResources", "openUi",
  "appendStructuredContent", "roots", "inheritEnv", "literalEnv", "debug", "trace",
  "httpTransport", "protocolVersion", "tasks",
]);

function parseAdapterDefaults(value: unknown, field: string): { ok: true; value?: Record<string, unknown> } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true };
  if (!isRecord(value)) return { ok: false, error: `${field} must be an object` };
  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!RECOMMENDED_ADAPTER_KEYS.has(key)) return { ok: false, error: `${field}.${key} is not allowed` };
    const error = validateAdapterServerField(key, raw);
    if (error) return { ok: false, error: `${field}.${error}` };
    out[key] = raw;
  }
  if (JSON.stringify(out).length > 4096) return { ok: false, error: `${field} is too large` };
  return { ok: true, value: out };
}

export interface McpRecommendedCatalog {
  schemaVersion: 1;
  updatedAt?: string;
  items: McpRecommendedItem[];
}

export interface McpRecommendedResponse extends McpRecommendedCatalog {
  fetchedAt: string;
  stale: boolean;
  installSource: McpInstallSourceProfile;
}

export const MCP_RECOMMENDED_MAX_ITEMS = 30;
export const MCP_RECOMMENDED_MAX_BYTES = 256 * 1024;
export const MCP_RECOMMENDED_MAX_SERVER_BYTES = 16 * 1024;
export const MCP_RECOMMENDED_SELECTION_PREFIX = "recommended:";

export type McpRecommendedParseResult =
  | { ok: true; catalog: McpRecommendedCatalog }
  | { ok: false; error: string };

function parseLocalizedText(
  value: unknown,
  field: string,
  maxLength: number,
  required: boolean,
): { ok: true; value?: Record<string, string> } | { ok: false; error: string } {
  if (value === undefined || value === null) {
    return required ? { ok: false, error: `${field} is required` } : { ok: true };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return { ok: false, error: `${field} must not be empty` };
    if (trimmed.length > maxLength) return { ok: false, error: `${field} is too long` };
    return { ok: true, value: { en: trimmed } };
  }
  if (!isRecord(value)) return { ok: false, error: `${field} must be a string or locale map` };
  const entries = Object.entries(value);
  if (entries.length === 0) {
    return required ? { ok: false, error: `${field} is empty` } : { ok: true };
  }
  if (entries.length > 12) return { ok: false, error: `${field} has too many locales` };
  const out: Record<string, string> = {};
  for (const [locale, text] of entries) {
    if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,4})?$/.test(locale)) {
      return { ok: false, error: `${field} has an invalid locale key` };
    }
    if (typeof text !== "string") return { ok: false, error: `${field}.${locale} must be a string` };
    const trimmed = text.trim();
    if (!trimmed) return { ok: false, error: `${field}.${locale} must not be empty` };
    if (trimmed.length > maxLength) return { ok: false, error: `${field}.${locale} is too long` };
    out[locale] = trimmed;
  }
  if (required && !out.en) return { ok: false, error: `${field}.en is required` };
  return { ok: true, value: out };
}

function parseHttpUrl(value: unknown, field: string, maxLength: number): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof value !== "string") return { ok: false, error: `${field} must be a string` };
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return { ok: false, error: `${field} is invalid` };
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { ok: false, error: `${field} must be http(s)` };
    return { ok: true, value: trimmed };
  } catch {
    return { ok: false, error: `${field} must be a URL` };
  }
}

function parseStringMap(value: unknown, field: string): { ok: true; value?: Record<string, string> } | { ok: false; error: string } {
  if (value === undefined) return { ok: true };
  if (!isRecord(value)) return { ok: false, error: `${field} must be an object` };
  const entries = Object.entries(value);
  if (entries.length > 100) return { ok: false, error: `${field} has too many entries` };
  const out: Record<string, string> = {};
  for (const [key, text] of entries) {
    if (!key || key.length > 256) return { ok: false, error: `${field} has an invalid key` };
    if (typeof text !== "string" || text.length > 8192) return { ok: false, error: `${field}.${key} must be a string` };
    out[key] = text;
  }
  return { ok: true, value: out };
}

function parseServerConfig(
  value: unknown,
  installKind: "npm" | "http",
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (!isRecord(value)) return { ok: false, error: "server must be an object" };
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return { ok: false, error: "server is not JSON-serializable" };
  }
  if (serialized.length > MCP_RECOMMENDED_MAX_SERVER_BYTES) return { ok: false, error: "server config is too large" };

  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value)) out[key] = raw;

  const hasUrl = value.url !== undefined;
  const hasCommand = value.command !== undefined;
  if (hasUrl === hasCommand) return { ok: false, error: "server needs exactly one of command or url" };
  if (hasUrl) {
    if (installKind !== "http") return { ok: false, error: "url servers must use install.kind=http" };
    const url = parseHttpUrl(value.url, "server.url", 2048);
    if (!url.ok) return url;
    out.url = url.value;
    const headers = parseStringMap(value.headers, "server.headers");
    if (!headers.ok) return headers;
    if (headers.value) out.headers = headers.value;
    if (value.type !== undefined && typeof value.type !== "string") return { ok: false, error: "server.type must be a string" };
  } else {
    if (installKind !== "npm") return { ok: false, error: "command servers must use install.kind=npm" };
    if (typeof value.command !== "string" || !value.command.trim() || value.command.length > 512) {
      return { ok: false, error: "server.command must be a non-empty string" };
    }
    out.command = value.command.trim();
    if (value.args !== undefined) {
      if (!Array.isArray(value.args) || value.args.length > 100 || !value.args.every((arg) => typeof arg === "string" && arg.length <= 2048)) {
        return { ok: false, error: "server.args must be an array of strings" };
      }
      out.args = [...value.args];
    }
    const env = parseStringMap(value.env, "server.env");
    if (!env.ok) return env;
    if (env.value) out.env = env.value;
    if (value.cwd !== undefined && (typeof value.cwd !== "string" || value.cwd.length > 2048)) {
      return { ok: false, error: "server.cwd must be a string" };
    }
    if (value.type !== undefined && typeof value.type !== "string") return { ok: false, error: "server.type must be a string" };
  }
  // The shared importer accepts what the add route will parse again; reject
  // catalog entries it cannot turn into a valid server entry.
  const parsed = parseMcpImport(JSON.stringify({ mcpServers: { probe: out } }), { rawPi: false });
  if (!parsed.ok || parsed.servers.length !== 1) return { ok: false, error: "server config is not a valid MCP server" };
  return { ok: true, value: out };
}

/** Validates and normalizes a catalog payload; never throws on untrusted JSON. */
export function parseMcpRecommendedPayload(payload: unknown): McpRecommendedParseResult {
  if (!isRecord(payload)) return { ok: false, error: "catalog must be an object" };
  if (payload.schemaVersion !== 1) return { ok: false, error: "unsupported schemaVersion" };
  if (payload.updatedAt !== undefined && (typeof payload.updatedAt !== "string" || payload.updatedAt.length > 40)) {
    return { ok: false, error: "updatedAt is invalid" };
  }
  if (!Array.isArray(payload.items)) return { ok: false, error: "items must be an array" };
  if (payload.items.length === 0 || payload.items.length > MCP_RECOMMENDED_MAX_ITEMS) {
    return { ok: false, error: `items must hold 1 to ${MCP_RECOMMENDED_MAX_ITEMS} entries` };
  }

  const items: McpRecommendedItem[] = [];
  const ids = new Set<string>();
  const names = new Set<string>();
  for (let index = 0; index < payload.items.length; index += 1) {
    const raw = payload.items[index];
    const where = `items[${index}]`;
    if (!isRecord(raw)) return { ok: false, error: `${where} must be an object` };
    if (typeof raw.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(raw.id)) {
      return { ok: false, error: `${where}.id is invalid` };
    }
    if (ids.has(raw.id)) return { ok: false, error: `${where}.id is duplicated` };
    if (typeof raw.name !== "string" || raw.name.length > 48 || !isValidServerName(raw.name)) {
      return { ok: false, error: `${where}.name is invalid` };
    }
    if (names.has(raw.name)) return { ok: false, error: `${where}.name is duplicated` };
    const title = parseLocalizedText(raw.title, `${where}.title`, 120, true);
    if (!title.ok) return title;
    const description = parseLocalizedText(raw.description, `${where}.description`, 2000, true);
    if (!description.ok) return description;
    const category = parseLocalizedText(raw.category, `${where}.category`, 80, false);
    if (!category.ok) return category;
    let homepage: string | undefined;
    if (raw.homepage !== undefined) {
      const parsed = parseHttpUrl(raw.homepage, `${where}.homepage`, 500);
      if (!parsed.ok) return parsed;
      homepage = parsed.value;
    }
    const auth = raw.auth === undefined ? "none" : raw.auth;
    if (auth !== "none" && auth !== "token" && auth !== "oauth" && auth !== "config") {
      return { ok: false, error: `${where}.auth is invalid` };
    }
    let install: McpRecommendedInstall;
    if (raw.install === undefined) {
      const inferred: McpRecommendedInstall = { kind: isRecord(raw.server) && raw.server.url !== undefined ? "http" : "npm" };
      install = inferred;
    } else {
      if (!isRecord(raw.install)) return { ok: false, error: `${where}.install must be an object` };
      if (raw.install.kind !== "npm" && raw.install.kind !== "http") {
        return { ok: false, error: `${where}.install.kind is invalid` };
      }
      if (raw.install.playwright !== undefined && typeof raw.install.playwright !== "boolean") {
        return { ok: false, error: `${where}.install.playwright must be a boolean` };
      }
      if (raw.install.playwright === true && raw.install.kind !== "npm") {
        return { ok: false, error: `${where}.install.playwright needs kind=npm` };
      }
      install = { kind: raw.install.kind, ...(raw.install.playwright ? { playwright: true } : {}) };
    }
    const server = parseServerConfig(raw.server, install.kind);
    if (!server.ok) return { ok: false, error: `${where}: ${server.error}` };
    const adapter = parseAdapterDefaults(raw.adapter, `${where}.adapter`);
    if (!adapter.ok) return adapter;

    ids.add(raw.id);
    names.add(raw.name);
    items.push({
      id: raw.id,
      name: raw.name,
      title: title.value!,
      description: description.value!,
      ...(category.value ? { category: category.value } : {}),
      ...(homepage ? { homepage } : {}),
      auth,
      install,
      server: server.value,
      ...(adapter.value && Object.keys(adapter.value).length > 0 ? { adapter: adapter.value } : {}),
    });
  }

  return {
    ok: true,
    catalog: {
      schemaVersion: 1,
      ...(typeof payload.updatedAt === "string" ? { updatedAt: payload.updatedAt } : {}),
      items,
    },
  };
}

/** Picks the best available text for a UI locale (exact → language prefix → en → first). */
export function mcpRecommendedText(text: Record<string, string>, locale: string): string {
  const lower = locale.toLowerCase();
  const entries = Object.entries(text);
  if (entries.length === 0) return "";
  const exact = entries.find(([key]) => key.toLowerCase() === lower);
  if (exact) return exact[1];
  const lang = lower.split("-")[0];
  const language = entries.find(([key]) => key.toLowerCase() === lang);
  if (language) return language[1];
  const regional = entries.find(([key]) => key.toLowerCase().startsWith(`${lang}-`));
  if (regional) return regional[1];
  const en = entries.find(([key]) => key.toLowerCase() === "en");
  return en ? en[1] : entries[0][1];
}

export function mcpRecommendedSelectionKey(id: string): string {
  return `${MCP_RECOMMENDED_SELECTION_PREFIX}${id}`;
}

export function mcpRecommendedTransport(item: McpRecommendedItem): "http" | "stdio" {
  return typeof item.server.url === "string" ? "http" : "stdio";
}

export function mcpRecommendedTarget(item: McpRecommendedItem): string {
  if (typeof item.server.url === "string") return item.server.url;
  const command = typeof item.server.command === "string" ? item.server.command : "";
  const args = Array.isArray(item.server.args) ? item.server.args.filter((arg): arg is string => typeof arg === "string") : [];
  return [command, ...args].filter(Boolean).join(" ");
}

/** The JSON text written to the add page / add API: `{ mcpServers: { name: config } }`. */
export function mcpRecommendedServerText(item: McpRecommendedItem): string {
  return JSON.stringify({ mcpServers: { [item.name]: item.server } }, null, 2);
}

/** Whether adding this recommendation needs the add pane to fill placeholder fields. */
export function mcpRecommendedNeedsFields(item: McpRecommendedItem): boolean {
  const parsed = parseMcpImport(mcpRecommendedServerText(item), { rawPi: false });
  if (!parsed.ok) return true;
  const server = parsed.servers[0];
  return !server || server.fields.length > 0;
}

/** Parses the `/api/mcp/recommended` answer; null when any part is malformed. */
export function parseMcpRecommendedResponse(value: unknown): McpRecommendedResponse | null {
  if (!isRecord(value)) return null;
  if (typeof value.fetchedAt !== "string" || typeof value.stale !== "boolean") return null;
  const parsed = parseMcpRecommendedPayload(value);
  if (!parsed.ok) return null;
  if (!isRecord(value.installSource)) return null;
  const installSource = value.installSource;
  if (installSource.mode !== "cn" && installSource.mode !== "official") return null;
  if (typeof installSource.npmRegistry !== "string") return null;
  if (installSource.source !== "env" && installSource.source !== "user-config" && installSource.source !== "probe:mirror" && installSource.source !== "probe:npmjs" && installSource.source !== "probe:fallback" && installSource.source !== "unavailable") return null;
  if (installSource.playwrightDownloadHost !== undefined && typeof installSource.playwrightDownloadHost !== "string") return null;
  return {
    schemaVersion: parsed.catalog.schemaVersion,
    ...(parsed.catalog.updatedAt ? { updatedAt: parsed.catalog.updatedAt } : {}),
    items: parsed.catalog.items,
    fetchedAt: value.fetchedAt,
    stale: value.stale,
    installSource: {
      mode: installSource.mode,
      npmRegistry: installSource.npmRegistry,
      ...(installSource.playwrightDownloadHost ? { playwrightDownloadHost: installSource.playwrightDownloadHost } : {}),
      source: installSource.source,
    },
  };
}
