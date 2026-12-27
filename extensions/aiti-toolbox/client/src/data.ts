/**
 * data.ts — every tab's data source, normalized into one node model.
 *
 * All reads go through existing host APIs / extension services; this file holds
 * no UI. Shapes are collected here so the panel stays a pure renderer and the
 * normalization stays unit-testable.
 */
import { apiUrl, getExtService, tOr } from "./host-shim";

export type TabId = "tools" | "mcp" | "skills" | "helpers" | "repo" | "apps";

export type NodeStatus = "on" | "off" | "hidden" | "warn";

/** Actionable identity of a node — the panel turns this into buttons via actions.ts. */
export interface NodeMeta {
  kind: "tool" | "mcp" | "skill" | "helper" | "repo" | "mcpRegistry" | "app";
  /** Registered tool name / skill name / helper id. */
  name?: string;
  /** MCP server of an `mcp__<server>__<tool>` registration. */
  server?: string;
  /** MCP tool part. */
  tool?: string;
  /** Absolute SKILL.md path (skills / help points). */
  path?: string;
  /** skills.sh package (repo tab). */
  pkg?: string;
  /** Registry page of a repo entry. */
  url?: string;
  /** Already installed locally (repo tab). */
  installed?: boolean;
  /** app-center action runner. */
  run?: () => void;
  // MCP registry entries (official registry.modelcontextprotocol.io).
  /** Short mcp.json name derived from the registry name. */
  serverName?: string;
  /** First remote endpoint URL (remote servers only). */
  remoteUrl?: string;
  /** Remote transport type (streamable-http / sse). */
  transport?: string;
  websiteUrl?: string;
  repositoryUrl?: string;
  /** `npm:name@version` labels, when the server ships stdio packages. */
  packages?: string[];
}

export interface ParamField {
  name: string;
  type: string;
  required: boolean;
  description?: string;
}

export interface Detail {
  rows: Array<{ label: string; value: string }>;
  params?: ParamField[];
  /** Manual body (SKILL.md) when the node can show one. */
  body?: string;
  /** Loads the manual on demand (skills / help points / registry previews). */
  loadBody?: () => Promise<string | LoadedBody>;
}

/** A manual load that also carries rows to append to the detail table (e.g. the
 *  registry preview's description, which only exists after the fetch). */
export interface LoadedBody {
  text: string;
  extraRows?: Array<{ label: string; value: string }>;
}

export interface ToolboxNode {
  key: string;
  label: string;
  sub?: string;
  status?: NodeStatus;
  statusText?: string;
  search: string;
  meta: NodeMeta;
  detail: Detail;
}

export interface ToolboxGroup {
  id: string;
  label: string;
  nodes: ToolboxNode[];
}

export interface TabData {
  groups: ToolboxGroup[];
  /** Shown when there are no groups (explains the empty state). */
  note?: string;
  /** Soft error (bad request, unreachable service) — rendered as a notice. */
  error?: string;
}

export const EMPTY: TabData = { groups: [] };

// ── HTTP helpers ────────────────────────────────────────────────────────────

async function getJson(url: string, headers?: Record<string, string>): Promise<unknown> {
  const res = await fetch(url, { cache: "no-store", headers });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const message = (body as { error?: string } | null)?.error ?? `HTTP ${res.status}`;
    throw new Error(message);
  }
  return body;
}

async function postJson(url: string, payload: unknown): Promise<unknown> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const message = (body as { error?: string } | null)?.error ?? `HTTP ${res.status}`;
    throw new Error(message);
  }
  return body;
}

// ── Tool schema → detail params ─────────────────────────────────────────────

function schemaType(schema: Record<string, unknown> | undefined): string {
  if (!schema) return "unknown";
  const variants = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : null;
  if (variants) {
    return variants
      .map((v) => (v && typeof v === "object" ? schemaType(v as Record<string, unknown>) : "unknown"))
      .filter((v, i, all) => all.indexOf(v) === i)
      .join(" | ");
  }
  if (Array.isArray(schema.enum) && schema.type === undefined) return "enum";
  const raw = schema.type;
  const type = Array.isArray(raw) ? raw.join(" | ") : typeof raw === "string" ? raw : "unknown";
  if (type === "array") {
    const items = schema.items;
    return `${items && typeof items === "object" ? schemaType(items as Record<string, unknown>) : "unknown"}[]`;
  }
  return type;
}

export function paramFields(parameters?: Record<string, unknown>): ParamField[] {
  if (!parameters || typeof parameters.properties !== "object" || parameters.properties === null) return [];
  const props = parameters.properties as Record<string, unknown>;
  const required = new Set(
    Array.isArray(parameters.required) ? (parameters.required as unknown[]).filter((v): v is string => typeof v === "string") : [],
  );
  return Object.keys(props).map((name) => {
    const schema = (props[name] && typeof props[name] === "object") ? props[name] as Record<string, unknown> : {};
    return {
      name,
      type: schemaType(schema),
      required: required.has(name),
      description: typeof schema.description === "string" ? schema.description : undefined,
    };
  });
}

// ── Tools / MCP ─────────────────────────────────────────────────────────────

export interface RawTool {
  name: string;
  description?: string;
  active?: boolean;
  declarationHidden?: boolean;
  parameters?: Record<string, unknown>;
  promptGuidelines?: string[];
}

const MCP_PREFIX = "mcp__";

/** `mcp__<server>__<tool>` → parts. Names are sanitized and may carry hash suffixes,
 *  so this split is best-effort: an unsplittable name keeps the whole remainder as the tool. */
export function splitMcpName(name: string): { server: string; tool: string } | null {
  if (!name.startsWith(MCP_PREFIX)) return null;
  const rest = name.slice(MCP_PREFIX.length);
  const at = rest.indexOf("__");
  if (at <= 0) return { server: rest, tool: "" };
  return { server: rest.slice(0, at), tool: rest.slice(at + 2) };
}

async function fetchTools(sessionId: string): Promise<RawTool[]> {
  const body = await postJson(apiUrl(`/api/agent/${encodeURIComponent(sessionId)}`), { type: "get_tools" });
  const data = (body as { data?: unknown })?.data ?? body;
  return Array.isArray(data) ? (data as RawTool[]) : [];
}

export interface McpServerInfo {
  name: string;
  enabled?: boolean;
  excludedTools?: string[];
  description?: string;
  transport?: string;
  exposure?: string;
  scope?: string;
  invalidError?: string;
}

async function fetchMcpServers(cwd: string | null): Promise<McpServerInfo[]> {
  // The project folder rides in a request header, never the URL — access logs,
  // proxy logs and browser history keep URLs verbatim (docs/pi-web-url-filepath-leak-fix-plan.md).
  const url = apiUrl("/api/mcp");
  const body = await getJson(url, cwd ? { "x-mcp-cwd": cwd } : undefined);
  const servers = (body as { servers?: unknown })?.servers;
  return Array.isArray(servers) ? (servers as McpServerInfo[]) : [];
}

function toolDetail(tool: RawTool): Detail {
  const rows: Array<{ label: string; value: string }> = [
    { label: "name", value: tool.name },
    { label: "description", value: tool.description || "—" },
  ];
  if (typeof tool.active === "boolean") rows.push({ label: "active", value: String(tool.active) });
  if (tool.declarationHidden) rows.push({ label: "declarationHidden", value: "true" });
  if (tool.promptGuidelines?.length) rows.push({ label: "promptGuidelines", value: tool.promptGuidelines.join("\n") });
  return { rows, params: paramFields(tool.parameters) };
}

function toolStatus(tool: RawTool): { status: NodeStatus; text: string } {
  if (tool.active === false) return { status: "off", text: tOr("tb.status.off", "未启用") };
  if (tool.declarationHidden) return { status: "hidden", text: tOr("tb.status.hidden", "仅脚本可调") };
  return { status: "on", text: tOr("tb.status.on", "启用") };
}

/** Tools tab: built-in + extension tools (MCP entries belong to the MCP tab). */
export async function loadTools(sessionId: string | null): Promise<TabData> {
  if (!sessionId) {
    // No live session: fall back to the configured built-ins (names only).
    const body = await getJson(apiUrl("/api/tools/settings"));
    const builtins = (body as { builtinTools?: unknown })?.builtinTools;
    if (!Array.isArray(builtins) || builtins.length === 0) {
      return { groups: [], note: tOr("tb.empty.noSession", "打开一个会话后可查看运行时工具清单") };
    }
    const nodes: ToolboxNode[] = (builtins as unknown[]).filter((n): n is string => typeof n === "string").map((name) => ({
      key: `tool:${name}`,
      label: name,
      // These are the globally enabled built-ins; whether a session has them active
      // needs a live session, so the state stays neutral instead of claiming "off".
      search: name,
      meta: { kind: "tool", name },
      detail: { rows: [{ label: "name", value: name }] },
    }));
    return {
      groups: [{ id: "builtin", label: tOr("tb.group.builtin", "内置工具"), nodes }],
      note: tOr("tb.empty.noSession", "打开一个会话后可查看运行时工具清单"),
    };
  }

  const tools = await fetchTools(sessionId);
  const builtin: ToolboxNode[] = [];
  const ext: ToolboxNode[] = [];
  for (const tool of tools) {
    if (!tool?.name || tool.name.startsWith(MCP_PREFIX)) continue;
    const st = toolStatus(tool);
    const node: ToolboxNode = {
      key: `tool:${tool.name}`,
      label: tool.name,
      sub: tool.description,
      status: st.status,
      statusText: st.text,
      search: `${tool.name} ${tool.description ?? ""}`,
      meta: { kind: "tool", name: tool.name },
      detail: toolDetail(tool),
    };
    if (tool.name.startsWith("aiti_")) ext.push(node);
    else builtin.push(node);
  }
  const groups: ToolboxGroup[] = [];
  if (builtin.length) groups.push({ id: "builtin", label: tOr("tb.group.builtin", "内置工具"), nodes: builtin });
  if (ext.length) groups.push({ id: "ext", label: tOr("tb.group.ext", "扩展工具"), nodes: ext });
  return groups.length ? { groups } : { groups: [], note: tOr("tb.empty", "没有条目") };
}

/** MCP tab: one group per server (live tools when a session exists, else config only). */
export async function loadMcp(sessionId: string | null, cwd: string | null): Promise<TabData> {
  const [servers, tools] = await Promise.all([
    fetchMcpServers(cwd).catch(() => [] as McpServerInfo[]),
    sessionId ? fetchTools(sessionId).catch(() => [] as RawTool[]) : Promise.resolve([] as RawTool[]),
  ]);
  const byServer = new Map<string, RawTool[]>();
  for (const tool of tools) {
    const parts = splitMcpName(tool.name);
    if (!parts) continue;
    const list = byServer.get(parts.server) ?? [];
    list.push(tool);
    byServer.set(parts.server, list);
  }
  const serverConfig = new Map(servers.map((s) => [s.name, s]));
  const names = new Set<string>([...byServer.keys(), ...serverConfig.keys()]);
  const groups: ToolboxGroup[] = [];
  for (const name of [...names].sort()) {
    const config = serverConfig.get(name);
    const enabled = config?.enabled !== false;
    const excluded = new Set(config?.excludedTools ?? []);
    const nodes: ToolboxNode[] = (byServer.get(name) ?? []).map((tool) => {
      const parts = splitMcpName(tool.name)!;
      const st = toolStatus(tool);
      const blocked = !enabled || excluded.has(tool.name) || excluded.has(parts.tool);
      return {
        key: `mcp:${tool.name}`,
        label: parts.tool || tool.name,
        sub: tool.description,
        status: enabled && !blocked ? st.status : "off",
        statusText: enabled ? st.text : tOr("tb.status.off", "未启用"),
        search: `${name} ${parts.tool} ${tool.name} ${tool.description ?? ""}`,
        meta: { kind: "mcp", name: tool.name, server: name, tool: parts.tool },
        detail: toolDetail(tool),
      };
    });
    // Servers known from config but with no live tools still deserve an entry (they explain
    // why a tool an extension declares in mcp.json is not in the session yet).
    if (!nodes.length) {
      nodes.push({
        key: `mcpserver:${name}`,
        label: name,
        sub: config?.description,
        status: enabled ? "on" : "off",
        statusText: enabled ? tOr("tb.status.on", "启用") : tOr("tb.status.off", "未启用"),
        search: `${name} ${config?.description ?? ""}`,
        meta: { kind: "mcp", server: name },
        detail: {
          rows: [
            { label: "server", value: name },
            { label: "enabled", value: String(enabled) },
            { label: "transport", value: config?.transport ?? "—" },
            { label: "scope", value: config?.scope ?? "—" },
            { label: "exposure", value: config?.exposure ?? "—" },
            { label: "description", value: config?.description ?? "—" },
            ...(config?.invalidError ? [{ label: "error", value: config.invalidError }] : []),
          ],
        },
      });
    }
    groups.push({ id: `server:${name}`, label: `${name}${enabled ? "" : " · off"}`, nodes });
  }
  return groups.length ? { groups } : { groups: [], note: tOr("tb.empty", "没有条目") };
}

// ── Skills ──────────────────────────────────────────────────────────────────

export interface RawSkill {
  name: string;
  description?: string;
  filePath?: string;
  disableModelInvocation?: boolean;
  sourceInfo?: { source?: string; scope?: string };
  install?: { package?: string; scope?: string; canCheckForUpdates?: boolean };
}

async function fetchSkills(cwd: string): Promise<RawSkill[]> {
  const body = await postJson(apiUrl("/api/skills"), { cwd });
  const skills = (body as { skills?: unknown })?.skills;
  return Array.isArray(skills) ? (skills as RawSkill[]) : [];
}

/** Installed package names, for the registry tab's "installed" marks. */
export async function installedPackages(cwd: string | null): Promise<Set<string>> {
  if (!cwd) return new Set();
  try {
    const skills = await fetchSkills(cwd);
    return new Set(skills.map((s) => s.install?.package).filter((p): p is string => typeof p === "string"));
  } catch {
    return new Set();
  }
}

export async function loadSkills(cwd: string | null): Promise<TabData> {
  if (!cwd) return { groups: [], note: tOr("tb.empty.noCwd", "需要工作目录") };
  const skills = await fetchSkills(cwd);
  const groupsMap = new Map<string, ToolboxNode[]>();
  for (const skill of skills) {
    const scope = skill.sourceInfo?.scope || skill.sourceInfo?.source || "other";
    const disabled = skill.disableModelInvocation === true;
    const node: ToolboxNode = {
      key: `skill:${skill.filePath || skill.name}`,
      label: skill.name,
      sub: skill.description,
      status: disabled ? "warn" : "on",
      statusText: disabled ? tOr("tb.status.warn", "已禁用模型调用") : tOr("tb.status.on", "启用"),
      search: `${skill.name} ${skill.description ?? ""} ${scope} ${skill.install?.package ?? ""}`,
      meta: { kind: "skill", name: skill.name, path: skill.filePath },
      detail: {
        rows: [
          { label: "name", value: skill.name },
          { label: "scope", value: scope },
          { label: "description", value: skill.description || "—" },
          ...(skill.filePath ? [{ label: "file", value: skill.filePath }] : []),
          ...(skill.install?.package ? [{ label: "package", value: skill.install.package }] : []),
        ],
        loadBody: skill.filePath
          ? async () => {
              const body = await postJson(apiUrl("/api/skills/content"), { cwd, filePath: skill.filePath });
              const content = (body as { content?: unknown })?.content;
              return typeof content === "string" ? content : "";
            }
          : undefined,
      },
    };
    const list = groupsMap.get(scope) ?? [];
    list.push(node);
    groupsMap.set(scope, list);
  }
  const groups = [...groupsMap.entries()].map(([id, nodes]) => ({ id, label: id, nodes }));
  return groups.length ? { groups } : { groups: [], note: tOr("tb.empty", "没有条目") };
}

// ── AI-helper help points ───────────────────────────────────────────────────

export interface RawHelper {
  id: string;
  title?: string;
  summary?: string;
  owner?: string;
  user?: boolean;
  skillPath?: string;
}

export async function loadHelpers(): Promise<TabData> {
  let body: unknown;
  try {
    body = await getJson(apiUrl("/api/extensions/aiti-helper/helpers"));
  } catch {
    return { groups: [], note: tOr("tb.empty.noHelper", "未安装 aiti-helper（帮助点不可用）") };
  }
  const helpers = (body as { helpers?: unknown })?.helpers;
  if (!Array.isArray(helpers)) {
    return { groups: [], note: tOr("tb.empty.noHelper", "未安装 aiti-helper（帮助点不可用）") };
  }
  const groupsMap = new Map<string, ToolboxNode[]>();
  for (const helper of helpers as RawHelper[]) {
    if (!helper?.id) continue;
    const owner = helper.owner || (helper.user ? "user" : "aiti-helper");
    const node: ToolboxNode = {
      key: `helper:${helper.id}`,
      label: helper.title || helper.id,
      sub: helper.summary || helper.id,
      search: `${helper.id} ${helper.title ?? ""} ${helper.summary ?? ""} ${owner}`,
      meta: { kind: "helper", name: helper.id, path: helper.skillPath },
      detail: {
        rows: [
          { label: "id", value: helper.id },
          { label: "owner", value: owner },
          { label: "summary", value: helper.summary || "—" },
          ...(helper.skillPath ? [{ label: "skill file", value: helper.skillPath }] : []),
        ],
      },
    };
    const list = groupsMap.get(owner) ?? [];
    list.push(node);
    groupsMap.set(owner, list);
  }
  const groups = [...groupsMap.entries()].map(([id, nodes]) => ({ id, label: id, nodes }));
  return groups.length ? { groups } : { groups: [], note: tOr("tb.empty", "没有条目") };
}

// ── skills registry ─────────────────────────────────────────────────────────

export interface RepoResult {
  package: string;
  installs?: string;
  url?: string;
}

export async function searchRegistry(query: string): Promise<TabData> {
  if (!query.trim()) return { groups: [], note: tOr("tb.empty.repoHint", "搜索 skills.sh 仓库（回车开始搜索）") };
  const body = await postJson(apiUrl("/api/skills/search"), { query: query.trim() });
  const results = (body as { results?: unknown })?.results;
  const list = Array.isArray(results) ? (results as RepoResult[]) : [];
  const nodes: ToolboxNode[] = list.map((item) => ({
    key: `repo:${item.package}`,
    label: item.package,
    sub: [item.installs, item.url].filter(Boolean).join(" · "),
    search: `${item.package} ${item.url ?? ""}`,
    meta: { kind: "repo", pkg: item.package, url: item.url, name: item.package },
    detail: {
      rows: [
        { label: "package", value: item.package },
        { label: "installs", value: item.installs || "—" },
        { label: "url", value: item.url || "—" },
      ],
      // The search API has no description: the manual (and the description
      // row inside it) loads on demand through the same CLI the install uses.
      loadBody: async () => {
        const body = await postJson(apiUrl("/api/skills/preview"), { package: item.package });
        const description = typeof (body as { description?: unknown })?.description === "string"
          ? (body as { description: string }).description
          : "";
        const text = typeof (body as { body?: unknown })?.body === "string" ? (body as { body: string }).body : "";
        return {
          text,
          extraRows: description ? [{ label: "description", value: description }] : undefined,
        } satisfies LoadedBody;
      },
    },
  }));
  return nodes.length ? { groups: [{ id: "repo", label: tOr("tb.group.repo", "仓库结果"), nodes }] } : { groups: [], note: tOr("tb.noMatch", "无匹配条目") };
}

// ── MCP registry (official registry.modelcontextprotocol.io) ───────────────

export interface McpRegistryResult {
  name: string;
  title?: string;
  description?: string;
  version?: string;
  websiteUrl?: string;
  repository?: string;
  remote?: { type?: string; url?: string } | null;
  packages?: string[];
  status?: string;
  updatedAt?: string;
}

export async function searchMcpRegistry(query: string): Promise<TabData> {
  if (!query.trim()) {
    return { groups: [], note: tOr("tb.mcp.repoHint", "搜索 MCP 官方仓库 registry.modelcontextprotocol.io（回车开始搜索）") };
  }
  const body = await postJson(apiUrl("/api/mcp/search"), { query: query.trim() });
  const results = (body as { results?: unknown })?.results;
  const list = Array.isArray(results) ? (results as McpRegistryResult[]) : [];
  const nodes: ToolboxNode[] = list.map((item) => {
    const short = (item.name.split("/").pop() ?? item.name).replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
    const transport = item.remote?.type || "";
    return {
      key: `mcprepo:${item.name}`,
      label: item.name,
      sub: item.description || item.title || "",
      search: `${item.name} ${item.title ?? ""} ${item.description ?? ""} ${item.remote?.url ?? ""} ${item.repository ?? ""}`,
      meta: {
        kind: "mcpRegistry",
        name: item.name,
        serverName: short || undefined,
        remoteUrl: item.remote?.url || undefined,
        transport: transport || undefined,
        websiteUrl: item.websiteUrl || undefined,
        repositoryUrl: item.repository || undefined,
        packages: item.packages,
      },
      detail: {
        rows: [
          { label: "name", value: item.name },
          ...(item.description ? [{ label: "description", value: item.description }] : []),
          ...(item.title ? [{ label: "title", value: item.title }] : []),
          ...(item.version ? [{ label: "version", value: item.version }] : []),
          ...(transport ? [{ label: "transport", value: transport }] : []),
          ...(item.remote?.url ? [{ label: "url", value: item.remote.url }] : []),
          ...(item.repository ? [{ label: "repository", value: item.repository }] : []),
          ...(item.websiteUrl ? [{ label: "website", value: item.websiteUrl }] : []),
          ...(item.packages?.length ? [{ label: "packages", value: item.packages.join("\n") }] : []),
          ...(item.status ? [{ label: "status", value: item.status }] : []),
        ],
      },
    };
  });
  return nodes.length
    ? { groups: [{ id: "mcp-repo", label: tOr("tb.group.mcpRepo", "MCP 仓库结果"), nodes }] }
    : { groups: [], note: tOr("tb.noMatch", "无匹配条目") };
}

/** Local mcp.json server names, for the registry tab's "connected" marks. */
export async function connectedMcpServers(cwd: string | null): Promise<Set<string>> {
  try {
    const servers = await fetchMcpServers(cwd);
    return new Set(servers.map((s) => s.name));
  } catch {
    return new Set();
  }
}

export async function installRegistryPackage(pkg: string, scope: "global" | "project", cwd: string | null): Promise<void> {
  await postJson(apiUrl("/api/skills/install"), { package: pkg, scope, cwd: cwd ?? undefined });
}

export async function checkRegistryUpdates(cwd: string | null): Promise<unknown> {
  if (!cwd) throw new Error(tOr("tb.empty.noCwd", "需要工作目录"));
  return postJson(apiUrl("/api/skills/check"), { cwd });
}

// ── app center actions ──────────────────────────────────────────────────────

export interface CommandHint {
  id: string;
  kind: string;
  label: string;
  extId: string;
  extName?: string;
  category: string;
  icon?: string | { svg: string };
  on?: boolean;
  run: () => void;
}

export interface CommandHintService {
  query?: (q: string, limit?: number) => Promise<CommandHint[]> | CommandHint[];
}

/**
 * app-center actions.
 *
 * `aiti-app-center.commands.query(q, limit)` is async, and an empty `q` means
 * "the pinned/common set" (its own semantics for the input suggestion bar), so
 * the Actions tab starts there and narrows through the search box.
 */
export async function loadApps(query = ""): Promise<TabData> {
  const service = getExtService<CommandHintService>("aiti-app-center.commands");
  if (!service || typeof service.query !== "function") {
    return { groups: [], note: tOr("tb.empty.noAppCenter", "未安装 aiti-app-center（功能不可用）") };
  }
  let hints: CommandHint[] = [];
  try {
    hints = (await service.query(query, 60)) ?? [];
  } catch {
    hints = [];
  }
  const groupsMap = new Map<string, ToolboxNode[]>();
  for (const hint of hints) {
    if (!hint?.id) continue;
    const category = hint.category || tOr("tb.group.other", "其他");
    const node: ToolboxNode = {
      key: `app:${hint.id}`,
      label: hint.label,
      sub: [hint.extName, typeof hint.on === "boolean" ? (hint.on ? "on" : "off") : ""].filter(Boolean).join(" · "),
      status: typeof hint.on === "boolean" ? (hint.on ? "on" : "off") : undefined,
      search: `${hint.label} ${hint.extName ?? ""} ${category} ${hint.id}`,
      meta: { kind: "app", name: hint.id, run: hint.run },
      detail: {
        rows: [
          { label: "label", value: hint.label },
          { label: "kind", value: hint.kind },
          { label: "extension", value: hint.extName || hint.extId },
          { label: "category", value: category },
          ...(typeof hint.on === "boolean" ? [{ label: "state", value: hint.on ? "on" : "off" }] : []),
        ],
      },
    };
    const list = groupsMap.get(category) ?? [];
    list.push(node);
    groupsMap.set(category, list);
  }
  const groups = [...groupsMap.entries()].map(([id, nodes]) => ({ id, label: id, nodes }));
  if (!groups.length) {
    return {
      groups: [],
      note: query.trim()
        ? tOr("tb.noMatch", "无匹配条目")
        : tOr("tb.empty.appsHint", "输入关键词搜索功能（空 = 常用置顶项）"),
    };
  }
  return { groups };
}

/** Loads one tab (the panel caches the result for the open session's lifetime). */
export async function loadTab(tab: TabId, sessionId: string | null, cwd: string | null): Promise<TabData> {
  switch (tab) {
    case "tools": return loadTools(sessionId);
    case "mcp": return loadMcp(sessionId, cwd);
    case "skills": return loadSkills(cwd);
    case "helpers": return loadHelpers();
    case "apps": return loadApps();
    case "repo": return { groups: [], note: tOr("tb.empty.repoHint", "搜索 skills.sh 仓库（回车开始搜索）") };
    default: return EMPTY;
  }
}
