/**
 * Feishu Project / Meegle adapter (work items only).
 *
 * Paths follow the vendor help-center index and the community Meegle API reference:
 * `/open_api/{project_key}/work_item/filter`, `.../{type}/query`,
 * `.../{type}/{id}/comments` and `/open_api/op_record/work_item/list`.
 * Tenant-specific details must be verified with a real plugin token before rollout.
 */
import { ForgeHttpError, createHttp } from "../../server/http.ts";
import { htmlToText } from "../../server/format.ts";
import type {
  ForgeAccount, ForgeActivity, ForgeComment, ForgeWorkItem, ForgeWorkItemScope,
  Http, Page, ProviderConfig, WICounts, WorkItemCreateInput, WorkItemFilter,
} from "../../server/contract.ts";

export const DEFAULT_BASE_URL = "https://project.feishu.cn";
export const ALLOWED_HOSTS = ["project.feishu.cn", "meegle.com"];

type Obj = Record<string, unknown>;

export function projectKeyOf(cfg: ProviderConfig): string {
  return String((cfg as Obj).projectKey || "").trim();
}

export function apiBase(cfg: ProviderConfig): string {
  return String(cfg.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

export function httpFor(cfg: ProviderConfig, fetchImpl?: typeof fetch): Http {
  return createHttp(apiBase(cfg), {
    headers: {
      "x-plugin-token": String((cfg as Obj).pluginToken || "").trim(),
      "x-user-key": String((cfg as Obj).userKey || "").trim(),
      "user-agent": "aiti-codehub",
    },
    fetchImpl,
  });
}

export async function getUser(cfg: ProviderConfig, http = httpFor(cfg)): Promise<ForgeAccount> {
  const key = projectKeyOf(cfg);
  if (!key) throw new ForgeHttpError("Feishu Project needs a project key", { code: "bad_request" });
  await http.json<Obj>(`/open_api/${encodeURIComponent(key)}/work_item/filter`, { method: "POST", body: { page_num: 1, page_size: 1 } });
  return { provider: "feishu-project", userId: "", username: "plugin", displayName: key };
}

function str(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  const s = String(v).trim();
  return s || undefined;
}

function ts(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v > 1e11 ? v : v * 1000;
  if (!v) return undefined;
  const n = new Date(String(v)).getTime();
  return Number.isFinite(n) ? n : undefined;
}

function typeOf(item: { id: string }): { type: string; id: string } {
  const raw = String(item.id || "");
  const i = raw.indexOf(":");
  return i >= 0 ? { type: raw.slice(0, i), id: raw.slice(i + 1) } : { type: "story", id: raw };
}

function labelOf(v: unknown): string {
  if (typeof v === "string" || typeof v === "number") return String(v);
  if (v && typeof v === "object") {
    const o = v as Obj;
    return String(o.name || o.label || o.value || o.id || "");
  }
  return "";
}

export function mapWorkItem(raw: Obj, scope: ForgeWorkItemScope): ForgeWorkItem {
  const type = String(raw.work_item_type_key || "story");
  const id = String(raw.id || "");
  const desc = htmlToText(String(raw.description || ""));
  const status = labelOf(raw.work_item_status || raw.sub_stage || raw.state);
  const closed = /^(done|finished|closed|completed|resolved|rejected)$/i.test(status);
  const fields = Array.isArray(raw.fields) ? raw.fields as Obj[] : [];
  const extras: Array<{ label: string; value: string }> = [];
  let assignee: string | undefined;
  for (const f of fields) {
    const key = String(f.field_key || f.field_alias || "");
    const value = Array.isArray(f.field_value) ? f.field_value.map((v) => labelOf(v)).join(", ") : labelOf(f.field_value);
    if (/owner|assignee|handler/i.test(key)) assignee ||= value;
    if (value && extras.length < 12) extras.push({ label: key, value });
  }
  return {
    id: `${type}:${id}`,
    key: id,
    title: String(raw.name || raw.title || id),
    type,
    status,
    state: closed ? "closed" : "open",
    assignee,
    tags: [],
    description: desc.text,
    descriptionFormat: "text",
    ...(desc.images.length ? { images: desc.images } : {}),
    createdAt: ts(raw.created_at),
    updatedAt: ts(raw.updated_at),
    webUrl: `${apiBaseRaw(scope)}/${projectFromScope(scope)}/workitem/${type}/${id}`,
    scope,
    ...(extras.length ? { extraFields: extras } : {}),
  };
}

/* The browser URL uses the vendor host; the API host may be a tenant-specific domain.
 * Scope ids are project keys, so no extra config is needed for the link. */
function apiBaseRaw(_scope: ForgeWorkItemScope): string { return DEFAULT_BASE_URL; }
function projectFromScope(scope: ForgeWorkItemScope): string { return encodeURIComponent(scope.id); }

export async function listScopes(cfg: ProviderConfig, _page: { page?: number; pageSize?: number; q?: string } = {}, http = httpFor(cfg)): Promise<Page<{ id: string; name: string }>> {
  const key = projectKeyOf(cfg);
  let name = key;
  try { name = (await getUser(cfg, http)).displayName || key; } catch { /* keep key */ }
  return { items: [{ id: key, name }], page: 1, pageSize: 1, total: 1, hasMore: false };
}

export async function listWorkItems(cfg: ProviderConfig, scope: ForgeWorkItemScope, filter: WorkItemFilter, page: { page?: number; pageSize?: number } = {}, http = httpFor(cfg)): Promise<Page<ForgeWorkItem>> {
  const pageSize = Math.min(200, Math.max(1, page.pageSize || 50));
  const body: Obj = { page_num: page.page || 1, page_size: pageSize };
  if (filter.types?.length) body.work_item_type_keys = filter.types;
  if (filter.keyword) body.keyword = filter.keyword;
  const data = await http.json<Obj>(`/open_api/${encodeURIComponent(scope.id)}/work_item/filter`, { method: "POST", body });
  const rows = Array.isArray(data?.data) ? data.data as Obj[] : [];
  const pagination = (data?.pagination || {}) as Obj;
  const total = typeof pagination.total === "number" ? pagination.total : undefined;
  return {
    items: rows.map((r) => mapWorkItem(r, scope)),
    page: page.page || 1,
    pageSize,
    total,
    hasMore: total !== undefined ? (page.page || 1) * pageSize < total : rows.length === pageSize,
  };
}

export async function getWorkItem(cfg: ProviderConfig, scope: ForgeWorkItemScope, id: string, http = httpFor(cfg)): Promise<ForgeWorkItem> {
  const { type, id: local } = typeOf({ id });
  const data = await http.json<Obj>(`/open_api/${encodeURIComponent(scope.id)}/work_item/${encodeURIComponent(type)}/query`, {
    method: "POST", body: { work_item_ids: [local], ids: [local], id: local },
  });
  const rows = Array.isArray(data?.data) ? data.data as Obj[] : data?.data && typeof data.data === "object" ? [data.data as Obj] : [];
  if (!rows.length) throw new ForgeHttpError("Feishu Project work item not found", { code: "not_found" });
  return mapWorkItem(rows[0], scope);
}

export async function listComments(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<ForgeComment[]> {
  const { type, id } = typeOf(item);
  const data = await http.json<Obj>(`/open_api/${encodeURIComponent(item.scope.id)}/work_item/${encodeURIComponent(type)}/${encodeURIComponent(id)}/comments`, {
    query: { page_num: 1, page_size: 200 },
  });
  const rows = Array.isArray(data?.data) ? data.data as Obj[] : [];
  return rows.map((c) => {
    const rich = htmlToText(String(c.content || c.description || ""));
    return {
      id: String(c.id || ""),
      author: str(c.operator || c.creator || c.author),
      body: rich.text,
      bodyFormat: "text" as const,
      createdAt: ts(c.created_at || c.createdAt),
    };
  });
}

function recordValue(v: unknown): string | undefined {
  if (Array.isArray(v)) return v.map((x) => labelOf(x)).join(", ");
  return labelOf(v) || undefined;
}

export async function listActivities(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<ForgeActivity[]> {
  const { type, id } = typeOf(item);
  const data = await http.json<Obj>("/open_api/op_record/work_item/list", {
    method: "POST",
    body: { project_key: item.scope.id, work_item_type_key: type, work_item_id: id, page_num: 1, page_size: 200 },
  });
  const payload = (data?.data && typeof data.data === "object" ? data.data : {}) as Obj;
  const rows = Array.isArray(payload.op_records) ? payload.op_records as Obj[] : [];
  return rows.map((r) => {
    const contents = Array.isArray(r.record_contents) ? r.record_contents as Obj[] : [];
    const fields = contents.map((c) => {
      const object = (c.object || {}) as Obj;
      return {
        label: String(labelOf(object.object_value || object.object_type || "")),
        oldValue: recordValue(c.old),
        newValue: recordValue(c.new),
      };
    });
    return {
      id: `event:${String(r.operation_time || r.work_item_id || "")}:${fields.length}`,
      kind: "event" as const,
      action: String(r.operation_type || "updated").toLowerCase(),
      rawAction: String(r.operation_type || ""),
      actor: str(r.operator),
      createdAt: ts(r.operation_time),
      fields,
    };
  });
}

export async function counts(cfg: ProviderConfig, scope: ForgeWorkItemScope, _seenAt?: number, http = httpFor(cfg)): Promise<WICounts> {
  const data = await http.json<Obj>(`/open_api/${encodeURIComponent(scope.id)}/work_item/filter`, {
    method: "POST", body: { page_num: 1, page_size: 1 },
  });
  const pagination = (data?.pagination || {}) as Obj;
  const open = typeof pagination.total === "number" ? pagination.total : 0;
  return { open, changed: open };
}

/* ───────────────────────────── work item writes ───────────────────────────── */

/**
 * Create + comment only: the community API reference documents the create and
 * comment endpoints, while the update/delete shapes are tenant-specific and not
 * verified yet. capabilities stays honest instead of guessing.
 */
export async function createWorkItem(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  input: WorkItemCreateInput,
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const title = input.title?.trim();
  if (!title) throw new ForgeHttpError("title is required", { status: 400, code: "bad_request" });
  const type = input.type?.trim() || "story";
  const data = await http.json<Obj>(`/open_api/${encodeURIComponent(scope.id)}/work_item/create`, {
    method: "POST",
    body: {
      work_item_type_key: type,
      name: title,
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.assignees?.length ? { fields: [{ field_key: "role_owners", field_value: input.assignees }] } : {}),
    },
  });
  const payload = (data?.data && typeof data.data === "object" ? data.data : {}) as Obj;
  const id = String(payload.id || payload.work_item_id || "");
  if (!id) throw new ForgeHttpError("Feishu Project did not return the created work item id", { code: "server" });
  return getWorkItem(cfg, scope, `${type}:${id}`, http);
}

export async function addWorkItemComment(cfg: ProviderConfig, item: ForgeWorkItem, body: string, http = httpFor(cfg)): Promise<ForgeComment> {
  const text = body?.trim();
  if (!text) throw new ForgeHttpError("comment body is required", { status: 400, code: "bad_request" });
  const { type, id } = typeOf(item);
  const data = await http.json<Obj>(`/open_api/${encodeURIComponent(item.scope.id)}/work_item/${encodeURIComponent(type)}/${encodeURIComponent(id)}/comments`, {
    method: "POST",
    body: { content: text },
  });
  const payload = (data?.data && typeof data.data === "object" ? data.data : {}) as Obj;
  return { id: String(payload.id || ""), author: str(payload.operator || payload.creator), body: text, bodyFormat: "text", createdAt: ts(payload.created_at) };
}

export async function validateBase(cfg: ProviderConfig, http = httpFor(cfg)): Promise<void> {
  if (!projectKeyOf(cfg) || !String((cfg as Obj).pluginToken || "").trim()) {
    throw new ForgeHttpError("Feishu Project needs a project key and plugin token", { code: "auth" });
  }
  await getUser(cfg, http);
}
