/**
 * YouTrack adapter (REST API, issue-scoped work items; no code hosting).
 *
 * Activities are fetched with every documented category EXCEPT CommentsCategory —
 * comments come from the dedicated `/comments` resource. This avoids duplicate
 * timeline entries without relying on provider-side de-duplication.
 */
import { ForgeHttpError, createHttp } from "../../server/http.ts";
import { htmlToText } from "../../server/format.ts";
import type {
  ForgeAccount, ForgeActivity, ForgeComment, ForgeWorkItem, ForgeWorkItemScope,
  Http, Page, ProviderConfig, WorkItemCreateInput, WorkItemFilter, WorkItemPatch,
} from "../../server/contract.ts";

export const DEFAULT_BASE_URL = "https://example.youtrack.cloud";
export const ALLOWED_HOSTS = ["youtrack.cloud", "myjetbrains.com"];

type Obj = Record<string, unknown>;

/** Official ActivityCategory IDs (except CommentsCategory) from the YouTrack dev portal. */
export const ACTIVITY_CATEGORIES = [
  "AttachmentsCategory", "CommentAttachmentsCategory", "CommentTextCategory", "CommentVisibilityCategory",
  "CustomFieldCategory", "DescriptionCategory", "IssueCreatedCategory", "IssueResolvedCategory",
  "IssueVisibilityCategory", "LinksCategory", "ProjectCategory", "PullRequestChangeCategory",
  "SprintCategory", "SummaryCategory", "TagsCategory", "TotalVotesCategory", "VcsChangeCategory",
  "VcsChangeStateCategory", "VotersCategory",
].join(",");

const ISSUE_FIELDS = "id,idReadable,summary,description,created,updated,resolved,project(id,name,shortName),state(name),assignee(login,name),creator(login,name),priority(name),tags(name)";

export function apiBase(cfg: ProviderConfig): string {
  return String(cfg.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

export function httpFor(cfg: ProviderConfig, fetchImpl?: typeof fetch): Http {
  const secret = String(cfg.token || "").trim();
  return createHttp(apiBase(cfg), {
    headers: { authorization: `Bearer ${secret}`, "user-agent": "aiti-codehub", accept: "application/json" },
    fetchImpl,
  });
}

export async function getUser(cfg: ProviderConfig, http = httpFor(cfg)): Promise<ForgeAccount> {
  const me = await http.json<Obj>("/api/users/me", { query: { fields: "id,login,name,email" } });
  return {
    provider: "youtrack",
    userId: String(me.id || ""),
    username: String(me.login || me.email || ""),
    displayName: String(me.name || me.login || ""),
  };
}

function str(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  if (typeof v === "object") {
    const o = v as Obj;
    return str(o.name || o.login || o.fullName);
  }
  const s = String(v).trim();
  return s || undefined;
}

function ts(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (!v) return undefined;
  const n = new Date(String(v)).getTime();
  return Number.isFinite(n) ? n : undefined;
}

export function mapWorkItem(raw: Obj, scope: ForgeWorkItemScope, cfg: ProviderConfig): ForgeWorkItem {
  const key = String(raw.idReadable || raw.id || "");
  const id = String(raw.id || key);
  const state = str(raw.state) || "";
  const closed = !!raw.resolved || /^(done|closed|resolved|completed|fixed|cancelled)$/i.test(state);
  const desc = htmlToText(String(raw.description || ""));
  const tags = Array.isArray(raw.tags) ? (raw.tags as Obj[]).map((t) => String(str(t) || "")) : [];
  return {
    id,
    key,
    title: String(raw.summary || key),
    type: "Issue",
    status: state,
    state: closed ? "closed" : "open",
    assignee: str(raw.assignee),
    creator: str(raw.creator),
    priority: str(raw.priority),
    tags,
    description: desc.text,
    descriptionFormat: "text",
    ...(desc.images.length ? { images: desc.images } : {}),
    createdAt: ts(raw.created),
    updatedAt: ts(raw.updated),
    webUrl: `${apiBase(cfg)}/issue/${encodeURIComponent(key)}`,
    scope,
  };
}

export async function listScopes(cfg: ProviderConfig, page: { page?: number; pageSize?: number; q?: string } = {}, http = httpFor(cfg)): Promise<Page<{ id: string; name: string; key?: string }>> {
  const top = Math.min(100, page.pageSize || 100);
  const rows = await http.json<Obj[]>("/api/projects", { query: { fields: "id,name,shortName", $top: top, $skip: ((page.page || 1) - 1) * top } });
  const items = (Array.isArray(rows) ? rows : []).map((p) => ({ id: String(p.id || ""), name: String(p.name || p.shortName || ""), key: str(p.shortName) }));
  return { items, page: page.page || 1, pageSize: top, hasMore: items.length === top };
}

export async function listWorkItems(cfg: ProviderConfig, scope: ForgeWorkItemScope, filter: WorkItemFilter, page: { page?: number; pageSize?: number } = {}, http = httpFor(cfg)): Promise<Page<ForgeWorkItem>> {
  const top = Math.min(100, Math.max(1, page.pageSize || 50));
  const query: Record<string, string | number> = {
    fields: ISSUE_FIELDS, $top: top, $skip: ((page.page || 1) - 1) * top,
  };
  const parts: string[] = [`project: ${JSON.stringify(scope.id)}`];
  if (filter.keyword) parts.push(filter.keyword);
  if (filter.excludeTerminal) parts.push("state: Open");
  if (filter.assignee) parts.push(`assignee: ${JSON.stringify(filter.assignee)}`);
  if (filter.statuses?.length) parts.push(`state: {${filter.statuses.join(", ")}}`);
  if (parts.length > 1) query.query = parts.join(" ");
  const rows = await http.json<Obj[]>("/api/issues", { query });
  const items = (Array.isArray(rows) ? rows : []).map((r) => mapWorkItem(r, scope, cfg));
  return { items, page: page.page || 1, pageSize: top, hasMore: items.length === top };
}

export async function getWorkItem(cfg: ProviderConfig, scope: ForgeWorkItemScope, id: string, http = httpFor(cfg)): Promise<ForgeWorkItem> {
  const raw = await http.json<Obj>(`/api/issues/${encodeURIComponent(id)}`, { query: { fields: ISSUE_FIELDS } });
  if (!raw?.id) throw new ForgeHttpError("YouTrack issue not found", { code: "not_found" });
  return mapWorkItem(raw, scope, cfg);
}

export async function listComments(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<ForgeComment[]> {
  const rows = await http.json<Obj[]>(`/api/issues/${encodeURIComponent(item.id)}/comments`, {
    query: { fields: "id,author(login,name),created,updated,text,textPreview,deleted", $top: 200, $skip: 0 },
  });
  return (Array.isArray(rows) ? rows : []).map((c) => {
    const text = String(c.textPreview || c.text || "");
    const rich = htmlToText(text);
    return {
      id: String(c.id || ""),
      author: str(c.author),
      body: rich.text,
      bodyFormat: "text" as const,
      createdAt: ts(c.created),
      updatedAt: ts(c.updated),
    };
  });
}

function activityFields(v: unknown): string | undefined {
  if (Array.isArray(v)) return v.map((x) => str(x) || String(x)).join(", ");
  return str(v);
}

export async function listActivities(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<ForgeActivity[]> {
  const rows = await http.json<Obj[]>(`/api/issues/${encodeURIComponent(item.id)}/activities`, {
    query: {
      fields: "id,author(login,name),timestamp,target(id,text),added,removed,field(name),targetMember,category",
      categories: ACTIVITY_CATEGORIES, $top: 200, $skip: 0, reverse: false,
    },
  });
  return (Array.isArray(rows) ? rows : []).map((a) => {
    const fields: Array<{ label: string; oldValue?: string; newValue?: string }> = [];
    const label = str(a.field) || str(a.targetMember) || String(a.category || "field");
    const oldValue = activityFields(a.removed);
    const newValue = activityFields(a.added);
    if (oldValue !== undefined || newValue !== undefined) fields.push({ label, oldValue, newValue });
    const target = (a.target && typeof a.target === "object" ? a.target : {}) as Obj;
    return {
      id: `event:${String(a.id || a.timestamp || "")}`,
      kind: "event" as const,
      action: String(a.category || "updated").replace(/Category$/, "").toLowerCase(),
      rawAction: String(a.category || ""),
      actor: str(a.author),
      createdAt: ts(a.timestamp),
      ...(fields.length ? { fields } : {}),
      ...(fields.length === 0 && target.text ? { body: String(target.text) } : {}),
    };
  });
}

/* ───────────────────────────── issue writes ───────────────────────────── */

/** A custom-field write needs the field's own $type (State / SingleUser / Enum ...). */
async function customFieldValue(item: ForgeWorkItem, name: string, value: Obj, http: Http): Promise<Obj> {
  const raw = await http.json<Obj>(`/api/issues/${encodeURIComponent(item.id)}`, { query: { fields: "id,customFields(name,$type)" } });
  const rows = Array.isArray(raw.customFields) ? (raw.customFields as Obj[]) : [];
  const field = rows.find((f) => String(f.name || "").toLowerCase() === name.toLowerCase());
  if (!field) throw new ForgeHttpError(`this YouTrack project has no "${name}" field`, { status: 400, code: "bad_request" });
  return { name: String(field.name), $type: String(field.$type || ""), value };
}

export async function createWorkItem(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  input: WorkItemCreateInput,
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const title = input.title?.trim();
  if (!title) throw new ForgeHttpError("title is required", { status: 400, code: "bad_request" });
  const raw = await http.json<Obj>("/api/issues", {
    method: "POST",
    query: { fields: "id,idReadable" },
    body: { project: { id: scope.id }, summary: title, ...(input.description !== undefined ? { description: input.description } : {}) },
  });
  const id = String(raw.id || "");
  if (!id) throw new ForgeHttpError("YouTrack did not return the created issue id", { code: "server" });
  const created = await getWorkItem(cfg, scope, id, http);
  if (input.status !== undefined || input.assignees?.length) {
    return updateWorkItem(cfg, created, { ...(input.status !== undefined ? { status: input.status } : {}), ...(input.assignees?.length ? { assignees: input.assignees } : {}) }, http);
  }
  return created;
}

export async function updateWorkItem(
  cfg: ProviderConfig,
  item: ForgeWorkItem,
  patch: WorkItemPatch,
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const body: Obj = {};
  if (patch.title !== undefined) body.summary = patch.title;
  if (patch.description !== undefined) body.description = patch.description;
  const customFields: Obj[] = [];
  if (patch.status !== undefined) customFields.push(await customFieldValue(item, "State", { name: patch.status }, http));
  if (patch.assignees !== undefined) {
    customFields.push(await customFieldValue(item, "Assignee", patch.assignees.length ? { login: patch.assignees[0] } : null as unknown as Obj, http));
  }
  if (patch.priority !== undefined && patch.priority !== null) customFields.push(await customFieldValue(item, "Priority", { name: patch.priority }, http));
  if (customFields.length) body.customFields = customFields;
  if (!Object.keys(body).length) throw new ForgeHttpError("nothing to update", { status: 400, code: "bad_request" });
  await http.json<Obj>(`/api/issues/${encodeURIComponent(item.id)}`, { method: "POST", query: { fields: "id" }, body });
  return getWorkItem(cfg, item.scope, item.id, http);
}

export async function addWorkItemComment(cfg: ProviderConfig, item: ForgeWorkItem, body: string, http = httpFor(cfg)): Promise<ForgeComment> {
  const text = body?.trim();
  if (!text) throw new ForgeHttpError("comment body is required", { status: 400, code: "bad_request" });
  const raw = await http.json<Obj>(`/api/issues/${encodeURIComponent(item.id)}/comments`, {
    method: "POST", query: { fields: "id,text,created,author(login,name)" }, body: { text },
  });
  return { id: String(raw.id || ""), author: str(raw.author), body: text, bodyFormat: "text", createdAt: ts(raw.created) };
}

export async function deleteWorkItem(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<void> {
  await http.json<unknown>(`/api/issues/${encodeURIComponent(item.id)}`, { method: "DELETE" });
}

export async function validateBase(cfg: ProviderConfig, http = httpFor(cfg)): Promise<void> {
  if (!String(cfg.baseUrl || "").trim() || !String(cfg.token || "").trim()) {
    throw new ForgeHttpError("YouTrack needs the instance URL and a permanent token", { code: "auth" });
  }
  await getUser(cfg, http);
}
