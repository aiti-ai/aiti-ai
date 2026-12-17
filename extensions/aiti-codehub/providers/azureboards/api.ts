/**
 * Azure Boards adapter (Azure DevOps WIT / Work Item Tracking REST).
 *
 * Azure Repos is a separate product: this adapter never implements `code`.
 * Comments use the dedicated 7.1-preview comments resource; `System.History`
 * revisions stay system events instead of masquerading as conversation.
 */
import { ForgeHttpError, createHttp } from "../../server/http.ts";
import { htmlToText } from "../../server/format.ts";
import type {
  ForgeAccount, ForgeActivity, ForgeComment, ForgeWorkItem, ForgeWorkItemScope,
  Http, Page, ProviderConfig, WorkItemCreateInput, WorkItemFilter, WorkItemPatch,
} from "../../server/contract.ts";

export const DEFAULT_BASE_URL = "https://dev.azure.com/your-org";
export const ALLOWED_HOSTS = ["dev.azure.com", "visualstudio.com"];
const API = "7.1";
const COMMENTS_API = "7.1-preview.4";

type Obj = Record<string, unknown>;

export function orgOf(cfg: ProviderConfig): string {
  return String((cfg as Obj).org || cfg.orgId || "").trim();
}

export function apiBase(cfg: ProviderConfig): string {
  const explicit = String(cfg.baseUrl || "").trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  return `https://dev.azure.com/${encodeURIComponent(orgOf(cfg)) || "your-org"}`;
}

export function httpFor(cfg: ProviderConfig, fetchImpl?: typeof fetch): Http {
  const token = String(cfg.token || "").trim();
  return createHttp(apiBase(cfg), {
    headers: {
      authorization: `Basic ${Buffer.from(`:${token}`).toString("base64")}`,
      "content-type": "application/json",
      "user-agent": "aiti-codehub",
    },
    fetchImpl,
  });
}

export async function getUser(cfg: ProviderConfig, http = httpFor(cfg)): Promise<ForgeAccount> {
  const me = await http.json<Obj>("/_apis/profile/profiles/me", { query: { "api-version": API } });
  return {
    provider: "azureboards",
    userId: String(me.id || ""),
    username: String(me.emailAddress || me.displayName || me.id || ""),
    displayName: String(me.displayName || ""),
  };
}

function ts(v: unknown): number | undefined {
  if (!v) return undefined;
  const n = new Date(String(v)).getTime();
  return Number.isFinite(n) ? n : undefined;
}

function str(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  if (typeof v === "object") {
    const o = v as Obj;
    return str(o.displayName || o.name || o.uniqueName || o.formattedName);
  }
  const s = String(v).trim();
  return s || undefined;
}

function projectPath(scope: ForgeWorkItemScope): string {
  return scope.id ? `/${encodeURIComponent(scope.id)}` : "";
}

function queryFor(scope: ForgeWorkItemScope, filter: WorkItemFilter): string {
  const clauses = ["[System.WorkItemType] <> ''"];
  if (filter.keyword) clauses.push(`[System.Title] CONTAINS '${filter.keyword.replace(/'/g, "''")}'`);
  if (filter.statuses?.length) clauses.push(`[System.State] IN (${filter.statuses.map((s) => `'${s.replace(/'/g, "''")}'`).join(", ")})`);
  if (filter.assignee) clauses.push(`[System.AssignedTo] = '${filter.assignee.replace(/'/g, "''")}'`);
  if (filter.updatedFrom) clauses.push(`[System.ChangedDate] >= '${filter.updatedFrom.replace(/'/g, "''")}'`);
  if (filter.excludeTerminal) clauses.push("[System.State] NOT IN ('Closed', 'Done', 'Resolved', 'Completed')");
  return `SELECT [System.Id] FROM WorkItems WHERE ${clauses.join(" AND ")} ORDER BY [System.ChangedDate] DESC`;
}

const WIT_FIELDS = [
  "System.Id", "System.Title", "System.State", "System.WorkItemType", "System.Description",
  "System.AssignedTo", "System.CreatedBy", "System.Priority", "System.Tags", "System.CreatedDate", "System.ChangedDate",
].join(",");

export function mapWorkItem(raw: Obj, cfg: ProviderConfig, scope: ForgeWorkItemScope): ForgeWorkItem {
  const f = (raw.fields || {}) as Obj;
  const id = String(f["System.Id"] ?? raw.id ?? "");
  const state = String(f["System.State"] || "");
  const closed = /^(closed|done|resolved|completed|cancelled|removed)$/i.test(state);
  const rawDescription = String(f["System.Description"] || "");
  const desc = htmlToText(rawDescription);
  const links = (raw._links || {}) as Obj;
  const html = (links.html || {}) as Obj;
  const webUrl = typeof html.href === "string" ? html.href : `${apiBase(cfg)}${projectPath(scope)}/_workitems/edit/${id}`;
  return {
    id,
    key: id,
    title: String(f["System.Title"] || id),
    type: String(f["System.WorkItemType"] || "Work item"),
    status: state,
    state: closed ? "closed" : "open",
    assignee: str(f["System.AssignedTo"]),
    creator: str(f["System.CreatedBy"]),
    priority: str(f["System.Priority"]),
    tags: String(f["System.Tags"] || "").split(";").map((s) => s.trim()).filter(Boolean),
    description: desc.text,
    descriptionFormat: "text",
    ...(desc.images.length ? { images: desc.images } : {}),
    createdAt: ts(f["System.CreatedDate"]),
    updatedAt: ts(f["System.ChangedDate"]),
    webUrl,
    scope,
  };
}

export async function listScopes(cfg: ProviderConfig, page: { page?: number; pageSize?: number; q?: string } = {}, http = httpFor(cfg)): Promise<Page<{ id: string; name: string }>> {
  const data = await http.json<{ value?: Obj[] }>("/_apis/projects", { query: { "api-version": API, $top: Math.min(100, page.pageSize || 100) } });
  const items = (data?.value || []).map((p) => ({ id: String(p.id || ""), name: String(p.name || "") }));
  return { items, page: 1, pageSize: items.length, total: items.length, hasMore: false };
}

async function batchWorkItems(cfg: ProviderConfig, scope: ForgeWorkItemScope, ids: string[], http: Http): Promise<ForgeWorkItem[]> {
  if (!ids.length) return [];
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += 200) chunks.push(ids.slice(i, i + 200));
  const out: ForgeWorkItem[] = [];
  for (const chunk of chunks) {
    const data = await http.json<{ value?: Obj[] }>("/_apis/wit/workItems", { query: { ids: chunk.join(","), fields: WIT_FIELDS, "api-version": API } });
    for (const raw of data?.value || []) out.push(mapWorkItem(raw, cfg, scope));
  }
  return out;
}

export async function listWorkItems(cfg: ProviderConfig, scope: ForgeWorkItemScope, filter: WorkItemFilter, page: { page?: number; pageSize?: number } = {}, http = httpFor(cfg)): Promise<Page<ForgeWorkItem>> {
  const wiql = await http.json<{ workItems?: Obj[] }>(`${projectPath(scope)}/_apis/wit/wiql`, {
    method: "POST", query: { "api-version": API }, body: { query: queryFor(scope, filter) },
  });
  const ids = (wiql.workItems || []).map((w) => String(w.id || "")).filter(Boolean);
  const pageSize = Math.min(200, Math.max(1, page.pageSize || 50));
  const start = ((page.page || 1) - 1) * pageSize;
  const pageIds = ids.slice(start, start + pageSize);
  return { items: await batchWorkItems(cfg, scope, pageIds, http), page: page.page || 1, pageSize, total: ids.length, hasMore: start + pageIds.length < ids.length };
}

export async function getWorkItem(cfg: ProviderConfig, scope: ForgeWorkItemScope, id: string, http = httpFor(cfg)): Promise<ForgeWorkItem> {
  const items = await batchWorkItems(cfg, scope, [id], http);
  if (!items.length) throw new ForgeHttpError("Azure Boards work item not found", { code: "not_found" });
  return items[0];
}

export async function listComments(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<ForgeComment[]> {
  const data = await http.json<Obj>(`${projectPath(item.scope)}/_apis/wit/workItems/${encodeURIComponent(item.id)}/comments`, {
    query: { "api-version": COMMENTS_API, $top: 200 },
  });
  const rows = (Array.isArray(data?.comments) ? data.comments : Array.isArray(data?.value) ? data.value : []) as Obj[];
  return rows.map((c) => {
    const rich = htmlToText(String(c.text || ""));
    return {
      id: String(c.id || ""),
      author: str(c.createdBy || c.author),
      body: rich.text,
      bodyFormat: "text" as const,
      createdAt: ts(c.createdDate || c.publishedDate),
      updatedAt: ts(c.updatedDate),
    };
  });
}

function fieldValue(v: unknown): string | undefined {
  return str(v);
}

export async function listActivities(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<ForgeActivity[]> {
  const scope = item.scope;
  const data = await http.json<Obj[]>(`${projectPath(scope)}/_apis/wit/workItems/${encodeURIComponent(item.id)}/updates`, {
    query: { "api-version": API, $top: 200, $skip: 0 },
  });
  const rows = Array.isArray(data) ? data : [];
  return rows.map((u) => {
    const fields = (u.fields || {}) as Obj;
    const changes: Array<{ label: string; oldValue?: string; newValue?: string }> = [];
    for (const [key, val] of Object.entries(fields)) {
      const delta = (val && typeof val === "object" && !Array.isArray(val)) ? val as Obj : {};
      changes.push({
        label: key.replace(/^System\./, "").replace(/^Custom\./, ""),
        oldValue: fieldValue(delta.oldValue),
        newValue: fieldValue(delta.newValue),
      });
    }
    const history = fields["System.History"];
    const historyText = history && typeof history === "object" ? str((history as Obj).newValue) : undefined;
    const body = historyText ? htmlToText(historyText).text : undefined;
    return {
      id: `event:${String(u.id ?? u.rev ?? "")}`,
      kind: "event" as const,
      action: changes.length ? String(changes[0].label).toLowerCase() : "updated",
      rawAction: "WorkItemUpdate",
      actor: str(u.revisedBy) || str(fields["System.ChangedBy"]),
      createdAt: ts(u.revisedDate || u.updatedDate || fields["System.ChangedDate"]),
      ...(body ? { body } : {}),
      fields: changes,
    };
  });
}

/* ───────────────────────────── work item writes ───────────────────────────── */

const JSON_PATCH = { "content-type": "application/json-patch+json" };

/** Plain text → the minimal HTML Azure Boards renders for a description. */
function htmlOf(text: string): string {
  return String(text)
    .split(/\r?\n/)
    .map((line) => `<p>${line.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</p>`)
    .join("");
}

function priorityNumber(value: string): number {
  if (/^[1-4]$/.test(value.trim())) return Number(value.trim());
  const v = value.trim().toLowerCase();
  if (["urgent", "critical", "blocker"].includes(v)) return 1;
  if (v === "high") return 2;
  if (["normal", "medium", "mid"].includes(v)) return 3;
  if (v === "low") return 4;
  throw new ForgeHttpError(`unsupported priority "${value}": Azure Boards accepts 1-4 or Urgent / High / Normal / Low`, { status: 400, code: "bad_request" });
}

function patchOps(fields: { title?: string; description?: string; status?: string; assignees?: string[]; labels?: string[]; priority?: string | null }): Obj[] {
  const ops: Obj[] = [];
  const add = (name: string, value: unknown): void => { ops.push({ op: "add", path: `/fields/${name}`, value }); };
  if (fields.title !== undefined) add("System.Title", fields.title);
  if (fields.description !== undefined) add("System.Description", htmlOf(fields.description));
  if (fields.status !== undefined) add("System.State", fields.status);
  if (fields.assignees !== undefined) add("System.AssignedTo", fields.assignees[0] || "");
  if (fields.labels !== undefined) add("System.Tags", fields.labels.join("; "));
  if (fields.priority !== undefined && fields.priority !== null) add("Microsoft.VSTS.Common.Priority", priorityNumber(fields.priority));
  return ops;
}

export async function createWorkItem(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  input: WorkItemCreateInput,
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const title = input.title?.trim();
  if (!title) throw new ForgeHttpError("title is required", { status: 400, code: "bad_request" });
  const type = (input.type?.trim() || "Issue").replace(/\s+/g, " ");
  const ops = patchOps({
    title,
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.assignees !== undefined ? { assignees: input.assignees } : {}),
    ...(input.labels !== undefined ? { labels: input.labels } : {}),
    ...(input.priority !== undefined ? { priority: input.priority } : {}),
  });
  const raw = await http.json<Obj>(
    `${projectPath(scope)}/_apis/wit/workitems/$${encodeURIComponent(type)}`,
    { method: "POST", query: { "api-version": API }, headers: JSON_PATCH, body: ops },
  );
  const id = String(((raw.fields || {}) as Obj)["System.Id"] ?? raw.id ?? "");
  if (!id) throw new ForgeHttpError("Azure Boards did not return the created work item id", { code: "server" });
  return getWorkItem(cfg, scope, id, http);
}

export async function updateWorkItem(
  cfg: ProviderConfig,
  item: ForgeWorkItem,
  patch: WorkItemPatch,
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const ops = patchOps({
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    ...(patch.description !== undefined ? { description: patch.description } : {}),
    ...(patch.status !== undefined ? { status: patch.status } : {}),
    ...(patch.assignees !== undefined ? { assignees: patch.assignees } : {}),
    ...(patch.labels !== undefined ? { labels: patch.labels } : {}),
    ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
  }).map((op) => ({ ...op, op: "replace" }));
  if (!ops.length) throw new ForgeHttpError("nothing to update", { status: 400, code: "bad_request" });
  await http.json<Obj>(`${projectPath(item.scope)}/_apis/wit/workitems/${encodeURIComponent(item.id)}`, {
    method: "PATCH", query: { "api-version": API }, headers: JSON_PATCH, body: ops,
  });
  return getWorkItem(cfg, item.scope, item.id, http);
}

export async function addWorkItemComment(cfg: ProviderConfig, item: ForgeWorkItem, body: string, http = httpFor(cfg)): Promise<ForgeComment> {
  const text = body?.trim();
  if (!text) throw new ForgeHttpError("comment body is required", { status: 400, code: "bad_request" });
  const raw = await http.json<Obj>(`${projectPath(item.scope)}/_apis/wit/workItems/${encodeURIComponent(item.id)}/comments`, {
    method: "POST", query: { "api-version": COMMENTS_API }, body: { text: htmlOf(text) },
  });
  return { id: String(raw.id || ""), author: str(raw.createdBy), body: text, bodyFormat: "text", createdAt: ts(raw.createdDate) };
}

export async function deleteWorkItem(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<void> {
  await http.json<unknown>(`${projectPath(item.scope)}/_apis/wit/workitems/${encodeURIComponent(item.id)}`, {
    method: "DELETE", query: { "api-version": API },
  });
}

export async function validateBase(cfg: ProviderConfig, http = httpFor(cfg)): Promise<void> {
  if (!String(cfg.token || "").trim()) throw new ForgeHttpError("Azure Boards needs a PAT", { code: "auth" });
  if (!orgOf(cfg) && !String(cfg.baseUrl || "").trim()) throw new ForgeHttpError("Azure Boards needs the organization name", { code: "bad_request" });
  await getUser(cfg, http);
}
