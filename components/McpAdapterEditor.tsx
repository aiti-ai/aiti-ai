"use client";

import { useEffect, useMemo, useState } from "react";
import type { McpBackend, McpResponse, McpServerInfo } from "@/lib/api-types";
import type { McpAdapterServerInfo } from "@/lib/api-types";
import { MCP_ADAPTER_IMPORT_KINDS, MCP_ADAPTER_SETTING_FIELDS, type McpAdapterSettingMeta } from "@/lib/mcp-adapter-schema";
import { useI18n } from "@/hooks/useI18n";
import { displayMcpPath } from "@/lib/mcp-server-display";
import { ConfigButton, ConfigNotice, ConfigScopeTag } from "./SettingsUi.tsx";
import { scopeLabel } from "./settings-ui-helpers.ts";

import { MCP_ADAPTER_SETTINGS_SELECTION } from "./mcp-config-helpers.ts";
export { MCP_ADAPTER_SETTINGS_SELECTION };

export type McpAdapterSettingScope = "global" | "project";

interface ServerFormDraft {
  description: string;
  command: string;
  args: string;
  url: string;
  cwd: string;
  socket: string;
  caFile: string;
  envPatch: string;
  headersPatch: string;
  oauthPatch: string;
  searchKeywords: string;
  lifecycle: string;
  idleTimeout: string;
  requestTimeoutMs: string;
  directToolsMode: "default" | "false" | "true" | "search" | "list";
  directToolsList: string;
  toolPrefix: string;
  includeTools: string;
  excludeTools: string;
  approveToolsMode: "default" | "false" | "true" | "destructive" | "list";
  approveToolsList: string;
  protocolVersion: string;
  httpTransport: string;
  bools: Record<string, string>;
  authMode: string;
  authProvider: string;
  bearerTokenEnv: string;
  bearerTokenStore: string;
  bearerToken: string;
  clearBearerToken: boolean;
}

const ADAPTER_BOOL_FIELDS = [
  "exposeResources", "openUi", "appendStructuredContent", "roots", "inheritEnv",
  "literalEnv", "debug", "trace", "tasks",
] as const;

function listText(values: unknown): string {
  return Array.isArray(values) ? values.filter((item): item is string => typeof item === "string").join("\n") : "";
}

function parseList(text: string): string[] {
  return [...new Set(text.split(/\n/).map((item) => item.trim()).filter(Boolean))];
}

function boolText(value: boolean | undefined): string {
  return value === undefined ? "" : value ? "true" : "false";
}

function draftFromServer(server: McpServerInfo): ServerFormDraft {
  const adapter: McpAdapterServerInfo = server.adapter ?? {};
  const directTools = adapter.directTools;
  const directToolsMode: ServerFormDraft["directToolsMode"] = directTools === true
    ? "true"
    : directTools === false
      ? "false"
      : directTools === "search"
        ? "search"
        : Array.isArray(directTools)
          ? "list"
          : "default";
  const approveTools = adapter.approveTools;
  const approveToolsMode: ServerFormDraft["approveToolsMode"] = approveTools === true
    ? "true"
    : approveTools === false
      ? "false"
      : approveTools === "destructive"
        ? "destructive"
        : Array.isArray(approveTools)
          ? "list"
          : "default";
  const bools: Record<string, string> = {};
  for (const key of ADAPTER_BOOL_FIELDS) {
    const value = adapter[key];
    bools[key] = typeof value === "boolean" ? boolText(value) : "";
  }
  return {
    description: adapter.description ?? "",
    command: "",
    args: "",
    url: "",
    cwd: "",
    socket: "",
    caFile: "",
    envPatch: "",
    headersPatch: "",
    oauthPatch: "",
    searchKeywords: adapter.searchKeywords ? JSON.stringify(adapter.searchKeywords, null, 2) : "",
    lifecycle: adapter.lifecycle ?? "",
    idleTimeout: adapter.idleTimeout === undefined ? "" : String(adapter.idleTimeout),
    requestTimeoutMs: adapter.requestTimeoutMs === undefined ? "" : String(adapter.requestTimeoutMs),
    directToolsMode,
    directToolsList: listText(directTools),
    toolPrefix: adapter.toolPrefix ?? "",
    includeTools: listText(adapter.includeTools),
    excludeTools: listText(adapter.excludeTools),
    approveToolsMode,
    approveToolsList: listText(approveTools),
    protocolVersion: adapter.protocolVersion ?? "",
    httpTransport: adapter.httpTransport ?? "",
    bools,
    authMode: adapter.authMode ?? "auto",
    authProvider: adapter.authProvider ?? "",
    bearerTokenEnv: adapter.bearerTokenEnv ?? "",
    bearerTokenStore: boolText(adapter.bearerTokenStore),
    bearerToken: "",
    clearBearerToken: false,
  };
}

function stringField(initial: string, current: string, optional = true): unknown | undefined {
  if (current === initial) return undefined;
  if (current === "") return optional ? null : "";
  return current;
}

function numberField(initial: string, current: string): { value?: unknown; error?: string } {
  if (current === initial) return {};
  if (current.trim() === "") return { value: null };
  const parsed = Number(current);
  if (!Number.isFinite(parsed) || parsed < 0) return { error: "must be a non-negative number" };
  return { value: parsed };
}

function boolField(initial: string, current: string): unknown | undefined {
  if (current === initial) return undefined;
  if (current === "") return null;
  return current === "true";
}

function patchFromDraft(initial: ServerFormDraft, draft: ServerFormDraft, adapter: McpAdapterServerInfo): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  const set = (key: string, value: unknown) => {
    if (value !== undefined) fields[key] = value;
  };
  set("description", stringField(initial.description, draft.description));
  for (const key of ["command", "url", "cwd", "socket", "caFile"] as const) {
    if (draft[key] !== initial[key]) {
      const trimmed = draft[key].trim();
      fields[key] = trimmed === "" ? null : trimmed;
    }
  }
  if (draft.args !== initial.args) {
    if (draft.args.trim() === "") fields.args = null;
    else {
      let parsed: unknown;
      try { parsed = JSON.parse(draft.args); } catch { throw new Error("args must be a JSON array of strings"); }
      if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
        throw new Error("args must be a JSON array of strings");
      }
      fields.args = parsed;
    }
  }
  const parseObjectPatch = (key: "envPatch" | "headersPatch" | "oauthPatch", field: string) => {
    if (draft[key] === initial[key] || draft[key].trim() === "") return;
    let parsed: unknown;
    try { parsed = JSON.parse(draft[key]); } catch { throw new Error(`${field} patch must be a JSON object`); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`${field} patch must be a JSON object`);
    }
    fields[field] = parsed;
  };
  parseObjectPatch("envPatch", "env");
  parseObjectPatch("headersPatch", "headers");
  parseObjectPatch("oauthPatch", "oauth");
  if (draft.searchKeywords !== initial.searchKeywords) {
    if (draft.searchKeywords.trim() === "") fields.searchKeywords = null;
    else {
      let parsed: unknown;
      try { parsed = JSON.parse(draft.searchKeywords); } catch { throw new Error("searchKeywords must be a JSON object"); }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("searchKeywords must be a JSON object");
      }
      fields.searchKeywords = parsed;
    }
  }
  set("lifecycle", stringField(initial.lifecycle, draft.lifecycle));
  const idle = numberField(initial.idleTimeout, draft.idleTimeout);
  if (idle.error) throw new Error(`idleTimeout ${idle.error}`);
  if (idle.value !== undefined) fields.idleTimeout = idle.value;
  const timeout = numberField(initial.requestTimeoutMs, draft.requestTimeoutMs);
  if (timeout.error) throw new Error(`requestTimeoutMs ${timeout.error}`);
  if (timeout.value !== undefined) fields.requestTimeoutMs = timeout.value;
  if (draft.directToolsMode !== initial.directToolsMode || (draft.directToolsMode === "list" && draft.directToolsList !== initial.directToolsList)) {
    if (draft.directToolsMode === "default") fields.directTools = null;
    else if (draft.directToolsMode === "false") fields.directTools = false;
    else if (draft.directToolsMode === "true") fields.directTools = true;
    else if (draft.directToolsMode === "search") fields.directTools = "search";
    else {
      const list = parseList(draft.directToolsList);
      if (list.length === 0) throw new Error("directTools list is empty");
      fields.directTools = list;
    }
  }
  set("toolPrefix", stringField(initial.toolPrefix, draft.toolPrefix));
  if (draft.includeTools !== initial.includeTools) {
    const list = parseList(draft.includeTools);
    fields.includeTools = list.length > 0 ? list : null;
  }
  if (draft.excludeTools !== initial.excludeTools) {
    const list = parseList(draft.excludeTools);
    fields.excludeTools = list.length > 0 ? list : null;
  }
  if (draft.approveToolsMode !== initial.approveToolsMode || (draft.approveToolsMode === "list" && draft.approveToolsList !== initial.approveToolsList)) {
    if (draft.approveToolsMode === "default") fields.approveTools = null;
    else if (draft.approveToolsMode === "false") fields.approveTools = false;
    else if (draft.approveToolsMode === "true") fields.approveTools = true;
    else if (draft.approveToolsMode === "destructive") fields.approveTools = "destructive";
    else {
      const list = parseList(draft.approveToolsList);
      if (list.length === 0) throw new Error("approveTools list is empty");
      fields.approveTools = list;
    }
  }
  set("protocolVersion", stringField(initial.protocolVersion, draft.protocolVersion));
  set("httpTransport", stringField(initial.httpTransport, draft.httpTransport));
  for (const key of ADAPTER_BOOL_FIELDS) {
    const value = boolField(initial.bools[key] ?? "", draft.bools[key] ?? "");
    if (value !== undefined) fields[key] = value;
  }
  if (draft.authMode !== initial.authMode || draft.authProvider !== initial.authProvider) {
    if (draft.authMode === "auto") fields.auth = null;
    else if (draft.authMode === "none") fields.auth = false;
    else if (draft.authMode === "oauth") fields.auth = "oauth";
    else if (draft.authMode === "bearer") fields.auth = "bearer";
    else {
      if (!draft.authProvider.trim()) throw new Error("auth provider is required");
      fields.auth = { provider: draft.authProvider.trim() };
    }
  }
  set("bearerTokenEnv", stringField(initial.bearerTokenEnv, draft.bearerTokenEnv));
  const store = boolField(initial.bearerTokenStore, draft.bearerTokenStore);
  if (store !== undefined) fields.bearerTokenStore = store;
  if (draft.bearerToken.trim() !== "") fields.bearerToken = draft.bearerToken.trim();
  else if (draft.clearBearerToken && adapter.bearerTokenSet) fields.bearerToken = null;
  return fields;
}

/** Structured editor for a pi-mcp-adapter server entry, plus an advanced JSON patch box. */
export function McpAdapterServerFieldsForm({
  server,
  busy,
  controlsBusy,
  onSave,
}: {
  server: McpServerInfo;
  busy: boolean;
  controlsBusy: boolean;
  onSave: (fields: Record<string, unknown>) => void;
}) {
  const { t } = useI18n();
  const initial = useMemo(() => draftFromServer(server), [server.configKey]);
  const [draft, setDraft] = useState<ServerFormDraft>(initial);
  const [advanced, setAdvanced] = useState("");
  const [error, setError] = useState<string | null>(null);
  const disabled = busy || controlsBusy;
  const adapter = server.adapter ?? {};
  const set = <K extends keyof ServerFormDraft>(key: K, value: ServerFormDraft[K]) => setDraft((current) => ({ ...current, [key]: value }));
  const setBool = (key: string, value: string) => setDraft((current) => ({ ...current, bools: { ...current.bools, [key]: value } }));

  const submit = () => {
    setError(null);
    try {
      let fields: Record<string, unknown>;
      try {
        fields = patchFromDraft(initial, draft, adapter);
      } catch (draftError) {
        setError(draftError instanceof Error ? draftError.message : String(draftError));
        return;
      }
      if (advanced.trim() !== "") {
        let parsed: unknown;
        try {
          parsed = JSON.parse(advanced);
        } catch {
          setError(t("mcp.adapter.invalidJson"));
          return;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          setError(t("mcp.adapter.invalidJson"));
          return;
        }
        for (const [key, value] of Object.entries(parsed)) {
          if (key === "__proto__" || key === "constructor" || key === "prototype") {
            setError(t("mcp.adapter.invalidJson"));
            return;
          }
          fields[key] = value;
        }
      }
      if (Object.keys(fields).length === 0) {
        setError(t("mcp.adapter.noChanges"));
        return;
      }
      onSave(fields);
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <details className="mcp-config-lines">
      <summary className="mcp-config-line">{t("mcp.adapter.fieldsTitle")}</summary>
      <div className="mcp-config-lines">
        {(adapter.projectOverrideFields?.length ?? 0) > 0 && (
          <div className="mcp-config-lines">
            <p className="mcp-config-line">{t("mcp.adapter.overrideFields", { fields: (adapter.projectOverrideFields ?? []).join(", ") })}</p>
            {(adapter.projectOverrideFields ?? []).map((field) => (
              <ConfigButton key={field} size="small" disabled={disabled} onClick={() => onSave({ [field]: null })}>
                {t("mcp.adapter.resetField", { field })}
              </ConfigButton>
            ))}
          </div>
        )}
        {adapter.fieldSources && Object.keys(adapter.fieldSources).length > 0 && (
          <details className="mcp-config-lines">
            <summary className="mcp-config-line">{t("mcp.adapter.fieldSources")}</summary>
            {Object.entries(adapter.fieldSources).sort(([left], [right]) => left.localeCompare(right)).map(([field, source]) => (
              <div className="mcp-config-line" key={field}>
                <code className="mcp-config-chip">{field}</code>
                <span>{source === "other" ? t("mcp.adapter.fieldSourceOther") : source}</span>
              </div>
            ))}
          </details>
        )}
        <label className="mcp-config-line">
          {t("mcp.adapter.description")}
          <input className="mcp-add-input" value={draft.description} disabled={disabled} onChange={(event) => set("description", event.target.value)} />
        </label>
        <details className="mcp-config-lines">
          <summary className="mcp-config-line">{t("mcp.adapter.connectionTitle")}</summary>
          {(["command", "url", "cwd", "socket", "caFile"] as const).map((key) => (
            <label className="mcp-config-line" key={key}>
              {t(`mcp.adapter.field.${key}`)}
              <input
                className="mcp-add-input"
                value={draft[key]}
                disabled={disabled}
                placeholder={String((key === "command" ? server.command : key === "url" ? server.url : key === "cwd" ? server.cwd : key === "socket" ? server.adapter?.socket : server.adapter?.caFile) ?? "")}
                onChange={(event) => set(key, event.target.value)}
              />
            </label>
          ))}
          <label className="mcp-config-line">
            {t("mcp.adapter.field.args")}
            <textarea className="mcp-add-input" rows={2} value={draft.args} disabled={disabled} placeholder='["-y", "pkg"]' onChange={(event) => set("args", event.target.value)} />
          </label>
          <label className="mcp-config-line">
            {t("mcp.adapter.field.env")}
            <textarea className="mcp-add-input" rows={2} value={draft.envPatch} disabled={disabled} placeholder='{"KEY":"value","OLD_KEY":null}' onChange={(event) => set("envPatch", event.target.value)} />
          </label>
          <label className="mcp-config-line">
            {t("mcp.adapter.field.headers")}
            <textarea className="mcp-add-input" rows={2} value={draft.headersPatch} disabled={disabled} placeholder='{"X-Header":"value","Old":null}' onChange={(event) => set("headersPatch", event.target.value)} />
          </label>
          <label className="mcp-config-line">
            {t("mcp.adapter.field.oauth")}
            <textarea className="mcp-add-input" rows={2} value={draft.oauthPatch} disabled={disabled} placeholder='{"clientId":"...","scope":"..."}' onChange={(event) => set("oauthPatch", event.target.value)} />
          </label>
          <label className="mcp-config-line">
            {t("mcp.adapter.field.searchKeywords")}
            <textarea className="mcp-add-input" rows={2} value={draft.searchKeywords} disabled={disabled} placeholder='{"tool":["keyword"]}' onChange={(event) => set("searchKeywords", event.target.value)} />
          </label>
        </details>
        <label className="mcp-config-line">
          {t("mcp.adapter.lifecycle")}
          <select className="mcp-add-input" value={draft.lifecycle} disabled={disabled} onChange={(event) => set("lifecycle", event.target.value)}>
            <option value="">{t("mcp.adapter.inherit")}</option>
            <option value="lazy">lazy</option>
            <option value="eager">eager</option>
            <option value="keep-alive">keep-alive</option>
            <option value="lazy-keep-alive">lazy-keep-alive</option>
          </select>
        </label>
        <label className="mcp-config-line">
          {t("mcp.adapter.idleTimeout")}
          <input className="mcp-add-input" inputMode="numeric" value={draft.idleTimeout} disabled={disabled} onChange={(event) => set("idleTimeout", event.target.value)} />
        </label>
        <label className="mcp-config-line">
          {t("mcp.adapter.requestTimeout")}
          <input className="mcp-add-input" inputMode="numeric" value={draft.requestTimeoutMs} disabled={disabled} onChange={(event) => set("requestTimeoutMs", event.target.value)} />
        </label>
        <label className="mcp-config-line">
          {t("mcp.adapter.directTools")}
          <select className="mcp-add-input" value={draft.directToolsMode} disabled={disabled} onChange={(event) => set("directToolsMode", event.target.value as ServerFormDraft["directToolsMode"])}>
            <option value="default">{t("mcp.adapter.inherit")}</option>
            <option value="false">{t("mcp.adapter.proxyOnly")}</option>
            <option value="true">{t("mcp.adapter.directAll")}</option>
            <option value="search">{t("mcp.adapter.directSearch")}</option>
            <option value="list">{t("mcp.adapter.directList")}</option>
          </select>
        </label>
        {draft.directToolsMode === "list" && (
          <label className="mcp-config-line">
            {t("mcp.adapter.toolList")}
            <textarea className="mcp-add-input" rows={2} value={draft.directToolsList} disabled={disabled} onChange={(event) => set("directToolsList", event.target.value)} />
          </label>
        )}
        <label className="mcp-config-line">
          {t("mcp.adapter.toolPrefix")}
          <select className="mcp-add-input" value={draft.toolPrefix} disabled={disabled} onChange={(event) => set("toolPrefix", event.target.value)}>
            <option value="">{t("mcp.adapter.inherit")}</option>
            <option value="server">server</option>
            <option value="short">short</option>
            <option value="none">none</option>
            <option value="mcp">mcp</option>
          </select>
        </label>
        <label className="mcp-config-line">
          {t("mcp.adapter.includeTools")}
          <textarea className="mcp-add-input" rows={2} value={draft.includeTools} disabled={disabled} onChange={(event) => set("includeTools", event.target.value)} />
        </label>
        <label className="mcp-config-line">
          {t("mcp.adapter.excludeTools")}
          <textarea className="mcp-add-input" rows={2} value={draft.excludeTools} disabled={disabled} onChange={(event) => set("excludeTools", event.target.value)} />
        </label>
        <label className="mcp-config-line">
          {t("mcp.adapter.approveTools")}
          <select className="mcp-add-input" value={draft.approveToolsMode} disabled={disabled} onChange={(event) => set("approveToolsMode", event.target.value as ServerFormDraft["approveToolsMode"])}>
            <option value="default">{t("mcp.adapter.inherit")}</option>
            <option value="false">false</option>
            <option value="true">true</option>
            <option value="destructive">destructive</option>
            <option value="list">{t("mcp.adapter.toolList")}</option>
          </select>
        </label>
        {draft.approveToolsMode === "list" && (
          <label className="mcp-config-line">
            {t("mcp.adapter.toolList")}
            <textarea className="mcp-add-input" rows={2} value={draft.approveToolsList} disabled={disabled} onChange={(event) => set("approveToolsList", event.target.value)} />
          </label>
        )}
        <label className="mcp-config-line">
          {t("mcp.adapter.protocolVersion")}
          <select className="mcp-add-input" value={draft.protocolVersion} disabled={disabled} onChange={(event) => set("protocolVersion", event.target.value)}>
            <option value="">{t("mcp.adapter.inherit")}</option>
            <option value="legacy">legacy</option>
            <option value="auto">auto</option>
            <option value="2026-07-28">2026-07-28</option>
          </select>
        </label>
        <label className="mcp-config-line">
          {t("mcp.adapter.httpTransport")}
          <select className="mcp-add-input" value={draft.httpTransport} disabled={disabled} onChange={(event) => set("httpTransport", event.target.value)}>
            <option value="">{t("mcp.adapter.inherit")}</option>
            <option value="streamable-http">streamable-http</option>
            <option value="sse">sse</option>
          </select>
        </label>
        {ADAPTER_BOOL_FIELDS.map((key) => (
          <label className="mcp-config-line" key={key}>
            {key}
            <select className="mcp-add-input" value={draft.bools[key] ?? ""} disabled={disabled} onChange={(event) => setBool(key, event.target.value)}>
              <option value="">{t("mcp.adapter.inherit")}</option>
              <option value="true">true</option>
              <option value="false">false</option>
            </select>
          </label>
        ))}
        <label className="mcp-config-line">
          {t("mcp.adapter.authMode")}
          <select className="mcp-add-input" value={draft.authMode} disabled={disabled} onChange={(event) => set("authMode", event.target.value)}>
            <option value="auto">{t("mcp.adapter.authAuto")}</option>
            <option value="oauth">oauth</option>
            <option value="bearer">bearer</option>
            <option value="none">{t("mcp.adapter.authNone")}</option>
            {server.scope !== "project" && <option value="provider">provider</option>}
          </select>
        </label>
        {draft.authMode === "provider" && (
          <label className="mcp-config-line">
            {t("mcp.adapter.authProvider")}
            <input className="mcp-add-input" value={draft.authProvider} disabled={disabled} onChange={(event) => set("authProvider", event.target.value)} />
          </label>
        )}
        {draft.authMode === "bearer" && (
          <>
            <label className="mcp-config-line">
              {t("mcp.adapter.bearerTokenEnv")}
              <input className="mcp-add-input" value={draft.bearerTokenEnv} disabled={disabled} onChange={(event) => set("bearerTokenEnv", event.target.value)} />
            </label>
            <label className="mcp-config-line">
              {t("mcp.adapter.bearerTokenStore")}
              <select className="mcp-add-input" value={draft.bearerTokenStore} disabled={disabled} onChange={(event) => set("bearerTokenStore", event.target.value)}>
                <option value="">{t("mcp.adapter.inherit")}</option>
                <option value="true">true</option>
                <option value="false">false</option>
              </select>
            </label>
            <label className="mcp-config-line">
              {t("mcp.adapter.bearerToken")}
              <input className="mcp-add-input" type="password" autoComplete="off" value={draft.bearerToken} placeholder={adapter.bearerTokenSet ? t("mcp.adapter.secretSet") : ""} disabled={disabled} onChange={(event) => set("bearerToken", event.target.value)} />
            </label>
            {adapter.bearerTokenSet && (
              <label className="mcp-config-line">
                <input type="checkbox" checked={draft.clearBearerToken} disabled={disabled} onChange={(event) => set("clearBearerToken", event.target.checked)} />
                {t("mcp.adapter.clearBearerToken")}
              </label>
            )}
          </>
        )}
        {(adapter.oauth || adapter.oauthDisabled) && (
          <p className="mcp-config-line is-dim">
            {adapter.oauthDisabled ? "oauth: false" : t("mcp.adapter.oauthSummary", {
              clientId: adapter.oauth?.clientId ?? "-",
              secret: adapter.oauth?.clientSecretSet ? t("mcp.adapter.secretSet") : "-",
            })}
          </p>
        )}
        <label className="mcp-config-line">
          {t("mcp.adapter.advancedJson")}
          <textarea className="mcp-add-input" rows={3} value={advanced} disabled={disabled} placeholder='{"command":"npx","args":["-y","pkg"],"env":{}}' onChange={(event) => setAdvanced(event.target.value)} />
        </label>
        {error && <p role="alert" className="mcp-config-line is-error">{error}</p>}
        <div>
          <ConfigButton size="small" disabled={disabled} onClick={submit}>{t("mcp.adapter.saveFields")}</ConfigButton>
        </div>
      </div>
    </details>
  );
}

function settingText(value: unknown, meta: McpAdapterSettingMeta): string {
  if (value === undefined) return "";
  if (meta.kind === "string" || meta.kind === "enum") return String(value);
  if (meta.kind === "number") return typeof value === "number" ? String(value) : "";
  if (meta.kind === "boolean") return value === true ? "true" : "false";
  if (meta.kind === "string-list") return Array.isArray(value) ? value.map(String).join("\n") : "";
  try { return JSON.stringify(value, null, 2); } catch { return ""; }
}

function parseSettingText(text: string, meta: McpAdapterSettingMeta): unknown {
  if (meta.kind === "string") return text === "" ? null : text;
  if (meta.kind === "enum") {
    if (text === "") return null;
    if (meta.numeric) {
      const parsed = Number(text);
      if (!Number.isInteger(parsed) || !(meta.options ?? []).includes(String(parsed))) {
        throw new Error(`${meta.key} must be one of ${(meta.options ?? []).join(", ")}`);
      }
      return parsed;
    }
    return text;
  }
  if (meta.kind === "number") {
    if (text.trim() === "") return null;
    const parsed = Number(text);
    if (!Number.isFinite(parsed)) throw new Error(`${meta.key} must be a number`);
    return parsed;
  }
  if (meta.kind === "boolean") return text === "" ? null : text === "true";
  if (meta.kind === "string-list") {
    const list = text.split(/\n/).map((item) => item.trim()).filter(Boolean);
    return list.length > 0 ? list : null;
  }
  if (text.trim() === "") return null;
  try { return JSON.parse(text); } catch { throw new Error(`${meta.key} must be valid JSON`); }
}

const SETTING_GROUPS: readonly { id: McpAdapterSettingMeta["group"]; key: "mcp.adapter.groupRuntime" | "mcp.adapter.groupTools" | "mcp.adapter.groupSearch" | "mcp.adapter.groupPlugins" | "mcp.adapter.groupUi" }[] = [
  { id: "runtime", key: "mcp.adapter.groupRuntime" },
  { id: "tools", key: "mcp.adapter.groupTools" },
  { id: "search", key: "mcp.adapter.groupSearch" },
  { id: "plugins", key: "mcp.adapter.groupPlugins" },
  { id: "ui", key: "mcp.adapter.groupUi" },
];

/** Adapter settings + read-only source/effective config summary. */
export function McpAdapterSettingsPanel({
  data,
  cwd,
  busy,
  controlsBusy,
  doctorBusy = false,
  failure = null,
  onDoctor,
  onSave,
  onSaveTopLevel,
}: {
  data: McpResponse;
  cwd: string | null;
  busy: boolean;
  controlsBusy: boolean;
  doctorBusy?: boolean;
  /** Why the last settings save failed, already translated. */
  failure?: string | null;
  onDoctor?: () => void;
  onSave: (scope: McpAdapterSettingScope, patch: Record<string, unknown>) => void;
  onSaveTopLevel?: (scope: McpAdapterSettingScope, patch: Record<string, unknown>) => void;
}) {
  const { t } = useI18n();
  const adapter = data.adapter;
  const settings = adapter?.settings ?? {};
  const settingsKey = JSON.stringify(settings);
  const [scope, setScope] = useState<McpAdapterSettingScope>("global");
  const initial = useMemo(() => {
    const values: Record<string, string> = {};
    for (const meta of MCP_ADAPTER_SETTING_FIELDS) values[meta.key] = settingText(settings[meta.key], meta);
    return values;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settingsKey]);
  const [draft, setDraft] = useState<Record<string, string>>(initial);
  const [error, setError] = useState<string | null>(null);
  const [doctorArmed, setDoctorArmed] = useState(false);
  const topLevelKey = JSON.stringify([
    data.adapter?.configuredImports ?? [],
    data.adapter?.claudePlugins ?? [],
    data.adapter?.scriptTools ?? [],
  ]);
  const [importsDraft, setImportsDraft] = useState<string[]>(data.adapter?.configuredImports ?? []);
  const [pluginsText, setPluginsText] = useState(() => JSON.stringify(data.adapter?.claudePlugins ?? [], null, 2));
  const [scriptToolsText, setScriptToolsText] = useState(() => {
    const tools = Object.fromEntries((data.adapter?.scriptTools ?? []).map((tool) => [
      tool.name,
      {
        description: tool.description,
        file: tool.file,
        ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {}),
        ...(tool.declare !== undefined ? { declare: tool.declare } : {}),
      },
    ]));
    return JSON.stringify(tools, null, 2);
  });
  useEffect(() => { setDraft(initial); setError(null); }, [initial]);
  useEffect(() => {
    setImportsDraft(data.adapter?.configuredImports ?? []);
    setPluginsText(JSON.stringify(data.adapter?.claudePlugins ?? [], null, 2));
    const tools = Object.fromEntries((data.adapter?.scriptTools ?? []).map((tool) => [
      tool.name,
      {
        description: tool.description,
        file: tool.file,
        ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {}),
        ...(tool.declare !== undefined ? { declare: tool.declare } : {}),
      },
    ]));
    setScriptToolsText(JSON.stringify(tools, null, 2));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [topLevelKey]);
  const disabled = busy || controlsBusy;
  const doctorDisabled = disabled || doctorBusy || !onDoctor;
  const projectBlocked = scope === "project" && !cwd;

  const save = () => {
    setError(null);
    const patch: Record<string, unknown> = {};
    try {
      for (const meta of MCP_ADAPTER_SETTING_FIELDS) {
        const current = draft[meta.key] ?? "";
        if (current === (initial[meta.key] ?? "")) continue;
        if (scope === "project" && meta.userGlobalOnly) continue;
        patch[meta.key] = parseSettingText(current, meta);
      }
      if (Object.keys(patch).length === 0) {
        setError(t("mcp.adapter.noChanges"));
        return;
      }
      onSave(scope, patch);
    } catch (parseError) {
      setError(parseError instanceof Error ? parseError.message : String(parseError));
    }
  };

  const saveTopLevelJson = (kind: "claudePlugins" | "scriptTools", text: string) => {
    setError(null);
    if (!onSaveTopLevel) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      setError(t("mcp.adapter.invalidJson"));
      return;
    }
    if (kind === "claudePlugins" && !Array.isArray(parsed)) {
      setError(t("mcp.adapter.invalidJson"));
      return;
    }
    if (kind === "scriptTools" && (!parsed || typeof parsed !== "object" || Array.isArray(parsed))) {
      setError(t("mcp.adapter.invalidJson"));
      return;
    }
    onSaveTopLevel(scope, { [kind]: parsed });
  };

  const knownSettingKeys = new Set(MCP_ADAPTER_SETTING_FIELDS.map((field) => field.key));
  const unknownSettings = Object.fromEntries(Object.entries(settings).filter(([key]) => !knownSettingKeys.has(key)));

  return (
    <div className="mcp-config-lines">
      <div className="mcp-config-line">
        <strong>{t("mcp.adapter.settingsTitle")}</strong>
        {adapter?.exclusive && <span className="mcp-config-chip">exclusive</span>}
        {adapter?.probeError && <span className="mcp-config-chip">{t("mcp.adapter.probeUnavailable")}</span>}
      </div>
      <ConfigNotice>{t("mcp.adapter.settingsNotice")}</ConfigNotice>
      <div className="mcp-config-line">
        <span>{t("mcp.adapter.settingsTarget")}</span>
        <select className="mcp-add-input" value={scope} disabled={disabled || !cwd} onChange={(event) => setScope(event.target.value as McpAdapterSettingScope)}>
          <option value="global">{scopeLabel("global", t)}</option>
          <option value="project" disabled={!cwd}>{scopeLabel("project", t)}</option>
        </select>
        <ConfigScopeTag scope={scope}>{scope === "global" ? displayMcpPath(adapter?.globalConfigPath ?? "") : displayMcpPath(adapter?.projectConfigPath ?? "")}</ConfigScopeTag>
      </div>
      {projectBlocked && <p role="alert" className="mcp-config-line is-warning">{t("mcp.add.projectBlocked.no-project")}</p>}
      {scope === "project" && <p className="mcp-config-line is-dim">{t("mcp.adapter.projectSettingsHint")}</p>}
      {error && <p role="alert" className="mcp-config-line is-error">{error}</p>}
      {failure && <p role="alert" className="mcp-config-line is-error">{failure}</p>}
      {SETTING_GROUPS.map((group) => (
        <details className="mcp-config-lines" key={group.id}>
          <summary className="mcp-config-line">{t(group.key)}</summary>
          {MCP_ADAPTER_SETTING_FIELDS.filter((meta) => meta.group === group.id).map((meta) => {
            const isDisabled = disabled || projectBlocked || (scope === "project" && meta.userGlobalOnly === true);
            const value = draft[meta.key] ?? "";
            const source = adapter?.settingsSources?.[meta.key];
            const targetLayer = data.backend === "pi-mcp-adapter-shared"
              ? (scope === "global" ? "shared-global" : "shared-project")
              : (scope === "global" ? "pi-global" : "pi-project");
            return (
              <label className="mcp-config-line" key={meta.key}>
                <code className="mcp-config-chip">{meta.key}</code>
                {source && <span className="mcp-config-line is-dim">{t("mcp.adapter.settingSource", { source })}</span>}
                {meta.kind === "boolean" ? (
                  <select className="mcp-add-input" value={value} disabled={isDisabled} onChange={(event) => setDraft((current) => ({ ...current, [meta.key]: event.target.value }))}>
                    <option value="">{t("mcp.adapter.inherit")}</option>
                    <option value="true">true</option>
                    <option value="false">false</option>
                  </select>
                ) : meta.kind === "enum" ? (
                  <select className="mcp-add-input" value={value} disabled={isDisabled} onChange={(event) => setDraft((current) => ({ ...current, [meta.key]: event.target.value }))}>
                    <option value="">{t("mcp.adapter.inherit")}</option>
                    {(meta.options ?? []).map((option) => <option key={option} value={option}>{option}</option>)}
                  </select>
                ) : meta.kind === "json" || meta.kind === "string-list" ? (
                  <textarea className="mcp-add-input" rows={meta.kind === "json" ? 3 : 2} value={value} disabled={isDisabled} onChange={(event) => setDraft((current) => ({ ...current, [meta.key]: event.target.value }))} />
                ) : (
                  <input className="mcp-add-input" inputMode={meta.kind === "number" ? "numeric" : undefined} value={value} disabled={isDisabled} onChange={(event) => setDraft((current) => ({ ...current, [meta.key]: event.target.value }))} />
                )}
                {source === targetLayer && (
                  <ConfigButton size="small" disabled={isDisabled} onClick={() => onSave(scope, { [meta.key]: null })}>{t("mcp.adapter.resetSetting")}</ConfigButton>
                )}
              </label>
            );
          })}
        </details>
      ))}
      <div>
        <ConfigButton size="small" disabled={disabled || projectBlocked} onClick={save}>{t("mcp.adapter.saveSettings")}</ConfigButton>
      </div>
      {onSaveTopLevel && (
        <details className="mcp-config-lines">
          <summary className="mcp-config-line">{t("mcp.adapter.topLevelTitle")}</summary>
          <div className="mcp-config-lines">
            <div className="mcp-config-line">
              <strong>{t("mcp.adapter.importsTitle")}</strong>
              {MCP_ADAPTER_IMPORT_KINDS.map((kind) => {
                const checked = importsDraft.includes(kind);
                return (
                  <label className="mcp-config-line" key={kind}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={disabled}
                      onChange={(event) => setImportsDraft((current) => event.target.checked
                        ? [...new Set([...current, kind])]
                        : current.filter((item) => item !== kind))}
                    />
                    {kind}
                  </label>
                );
              })}
              <ConfigButton size="small" disabled={disabled} onClick={() => onSaveTopLevel(scope, { imports: importsDraft })}>
                {t("mcp.adapter.saveImports")}
              </ConfigButton>
            </div>
            <label className="mcp-config-line">
              {t("mcp.adapter.claudePluginsTitle")}
              <textarea className="mcp-add-input" rows={4} value={pluginsText} disabled={disabled} onChange={(event) => setPluginsText(event.target.value)} />
            </label>
            <div>
              <ConfigButton size="small" disabled={disabled} onClick={() => saveTopLevelJson("claudePlugins", pluginsText)}>
                {t("mcp.adapter.saveClaudePlugins")}
              </ConfigButton>
            </div>
            <label className="mcp-config-line">
              {t("mcp.adapter.scriptToolsTitle")}
              <textarea className="mcp-add-input" rows={5} value={scriptToolsText} disabled={disabled} onChange={(event) => setScriptToolsText(event.target.value)} />
            </label>
            <div>
              <ConfigButton size="small" disabled={disabled} onClick={() => saveTopLevelJson("scriptTools", scriptToolsText)}>
                {t("mcp.adapter.saveScriptTools")}
              </ConfigButton>
            </div>
            {Object.keys(unknownSettings).length > 0 && (
              <label className="mcp-config-line">
                {t("mcp.adapter.unknownSettings")}
                <pre className="mcp-add-input">{JSON.stringify(unknownSettings, null, 2)}</pre>
              </label>
            )}
          </div>
        </details>
      )}
      <div className="mcp-config-lines">
        <strong>{t("mcp.adapter.doctorTitle")}</strong>
        {!doctorArmed && (
          <div>
            <ConfigButton size="small" disabled={doctorDisabled} onClick={() => setDoctorArmed(true)}>
              {doctorBusy ? t("i18n.loading") : t("mcp.adapter.doctorRun")}
            </ConfigButton>
          </div>
        )}
        {doctorArmed && (
          <ConfigNotice
            action={(
              <>
                <ConfigButton size="small" variant="primary" disabled={doctorDisabled} onClick={() => { setDoctorArmed(false); onDoctor?.(); }}>
                  {t("mcp.adapter.doctorConfirm")}
                </ConfigButton>
                <ConfigButton size="small" disabled={doctorDisabled} onClick={() => setDoctorArmed(false)}>
                  {t("mcp.adapter.doctorCancel")}
                </ConfigButton>
              </>
            )}
          >
            {t("mcp.adapter.doctorWarning")}
          </ConfigNotice>
        )}
        {data.adapterDoctor && data.adapterDoctor.results.length === 0 && (
          <p className="mcp-config-line is-dim">{t("mcp.adapter.doctorEmpty")}</p>
        )}
        {data.adapterDoctor?.results.map((result) => (
          <div className="mcp-config-line" key={result.name}>
            <code className="mcp-config-chip">{result.name}</code>
            <span>{result.state}{result.tools !== null ? ` (${result.tools})` : ""}</span>
            {result.message && <span className="mcp-config-line is-warning">{result.message}</span>}
            {result.ignoredSettings && <span className="mcp-config-line is-dim">{result.ignoredSettings}</span>}
          </div>
        ))}
      </div>
      {adapter?.runtime && (
        <div className="mcp-config-lines">
          <strong>{t("mcp.adapter.runtimeTitle")}</strong>
          <p className="mcp-config-line is-dim">{displayMcpPath(adapter.runtime.cwd)}</p>
          {adapter.runtime.servers.map((server) => (
            <div className="mcp-config-line" key={server.name}>
              <code className="mcp-config-chip">{server.name}</code>
              <span>{server.status}</span>
              <span>{`${server.toolCount}${server.directToolCount ? `/${server.directToolCount}` : ""}`}</span>
              {server.listenState && <span className="mcp-config-line is-dim">{server.listenState}</span>}
              {server.blockedReason && <span className="mcp-config-line is-warning">{server.blockedReason}</span>}
            </div>
          ))}
          {adapter.runtime.servers.length === 0 && <p className="mcp-config-line is-dim">{t("mcp.adapter.doctorEmpty")}</p>}
        </div>
      )}
      <div className="mcp-config-lines">
        <strong>{t("mcp.adapter.sourcesTitle")}</strong>
        {!adapter?.sources?.length && <p className="mcp-config-line is-dim">{t("mcp.adapter.probeUnavailable")}</p>}
        {adapter?.sources?.map((source) => (
          <div className="mcp-config-line" key={source.id}>
            <code className="mcp-config-chip">{source.id}</code>
            <span>{source.exists ? `${source.serverCount}` : t("mcp.adapter.sourceMissing")}</span>
            <span className="mcp-config-code">{displayMcpPath(source.path)}</span>
          </div>
        ))}
        {adapter?.conflicts?.map((conflict) => (
          <p className="mcp-config-line is-warning" key={conflict.serverName}>
            {conflict.serverName}: {conflict.sources.map((source) => displayMcpPath(source.path)).join(" → ")}
          </p>
        ))}
        {adapter?.configuredImports && adapter.configuredImports.length > 0 && (
          <div className="mcp-config-line">
            <span>imports</span>
            {adapter.configuredImports.map((kind) => <code className="mcp-config-chip" key={kind}>{kind}</code>)}
          </div>
        )}
        {adapter?.claudePlugins?.map((plugin) => (
          <div className="mcp-config-line" key={plugin.path}>
            <span>claudePlugin</span>
            <span className="mcp-config-code">{displayMcpPath(plugin.path)}</span>
            <span>{[plugin.mcp ? "mcp" : null, plugin.skills ? "skills" : null].filter(Boolean).join(", ")}</span>
          </div>
        ))}
        {adapter?.scriptTools?.map((tool) => (
          <div className="mcp-config-line" key={tool.name}>
            <code className="mcp-config-chip">{tool.name}</code>
            <span>{tool.description}</span>
            <span className="mcp-config-code">{displayMcpPath(tool.file)}</span>
            {tool.declare && <span className="mcp-config-chip">declare</span>}
          </div>
        ))}
        {(adapter?.scriptToolIssues ?? []).map((issue) => (
          <p className="mcp-config-line is-warning" key={issue}>{issue}</p>
        ))}
        {adapter?.provenance && Object.entries(adapter.provenance).map(([name, info]) => (
          <div className="mcp-config-line" key={name}>
            <code className="mcp-config-chip">{name}</code>
            <span>{info.kind}{info.importKind ? ` (${info.importKind})` : ""}</span>
            <span className="mcp-config-code">{displayMcpPath(info.path)}</span>
            {info.ignoredSettings?.length ? <span className="mcp-config-line is-warning">{info.ignoredSettings.join(", ")}</span> : null}
          </div>
        ))}
      </div>
    </div>
  );
}
