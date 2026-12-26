/**
 * Jira Cloud (REST v3) and Data Center / Server (REST v2) adapter.
 *
 * Edition is inferred from the base URL (*.atlassian.net => Cloud) and can be
 * overridden with the optional `edition` credential field. Work items are
 * project-scoped; code hosting lives in Bitbucket / GitHub, never in Jira.
 */
import { ForgeHttpError, createHttp } from "../../server/http.ts";
import { adfToMarkdown, htmlToText } from "../../server/format.ts";
import type {
  ForgeAccount, ForgeActivity, ForgeComment, ForgeWorkItem, ForgeWorkItemScope,
  Http, Page, ProviderConfig, WICounts, WorkItemCreateInput, WorkItemFilter, WorkItemPatch,
} from "../../server/contract.ts";

export const DEFAULT_BASE_URL = "https://your-domain.atlassian.net";
export const ALLOWED_HOSTS = ["atlassian.net"];

type Obj = Record<string, unknown>;

export function editionOf(cfg: ProviderConfig): "cloud" | "dc" {
  const explicit = String((cfg as Obj).edition || "").toLowerCase();
  if (explicit === "dc" || explicit === "data-center" || explicit === "server") return "dc";
  if (explicit === "cloud") return "cloud";
  return /\.atlassian\.net$/i.test(new URL(apiBase(cfg)).hostname) ? "cloud" : "dc";
}

export function apiBase(cfg: ProviderConfig): string {
  return String(cfg.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

export function httpFor(cfg: ProviderConfig, fetchImpl?: typeof fetch): Http {
  const token = String(cfg.token || "").trim();
  const userOrEmail = String((cfg as Obj).email || cfg.username || "").trim();
  const isCloud = editionOf(cfg) === "cloud";
  const auth = isCloud || userOrEmail
    ? `Basic ${Buffer.from(`${userOrEmail}:${token}`).toString("base64")}`
    : `Bearer ${token}`;
  return createHttp(apiBase(cfg), {
    headers: { authorization: auth, "user-agent": "aiti-codehub", accept: "application/json" },
    fetchImpl,
  });
}

export async function getUser(cfg: ProviderConfig, http = httpFor(cfg)): Promise<ForgeAccount> {
  const cloud = editionOf(cfg) === "cloud";
  const me = await http.json<Obj>(cloud ? "/rest/api/3/myself" : "/rest/api/2/myself");
  return {
    provider: "jira",
    userId: String(me.accountId || me.name || me.key || ""),
    username: String(me.name || me.emailAddress || me.accountId || ""),
    displayName: String(me.displayName || me.name || ""),
  };
}

function ts(v: unknown): number | undefined {
  if (!v) return undefined;
  const n = typeof v === "number" ? v : new Date(String(v)).getTime();
  return Number.isFinite(n) ? n : undefined;
}

function str(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  const s = String(v);
  return s.trim() === "" ? undefined : s;
}

function named(v: unknown): string | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as Obj;
  return str(o.name) || str(o.displayName) || str(o.value);
}

function bodyOf(raw: unknown): { text: string; images: string[] } {
  if (raw === null || raw === undefined) return { text: "", images: [] };
  if (typeof raw === "string") {
    if (/<[a-z][^>]*>/i.test(raw)) return htmlToText(raw);
    return { text: raw, images: [] };
  }
  if (typeof raw === "object" && (raw as Obj).type === "doc") return adfToMarkdown(raw);
  return adfToMarkdown({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: String((raw as Obj).renderedBody || "") }] }] });
}

const FIELDS = "summary,status,assignee,creator,priority,labels,description,created,updated,issuetype";

export function mapWorkItem(raw: Obj, cfg: ProviderConfig, scope: ForgeWorkItemScope): ForgeWorkItem {
  const cloud = editionOf(cfg) === "cloud";
  const f = (raw.fields || {}) as Obj;
  const key = String(raw.key || raw.id || "");
  const status = named(f.status);
  const category = (f.status && typeof f.status === "object" ? (f.status as Obj).statusCategory : undefined) as Obj | undefined;
  const catKey = String(category?.key || "");
  const state = catKey === "done" ? "closed" : "open";
  const rich = bodyOf(f.description);
  return {
    id: key,
    key,
    number: /^\D*-(\d+)$/.test(key) ? Number(key.split("-").pop()) : undefined,
    title: String(f.summary || key),
    type: named(f.issuetype) || "Issue",
    status: status || (state === "closed" ? "Done" : "Open"),
    state,
    assignee: named(f.assignee),
    creator: named(f.creator),
    priority: named(f.priority),
    tags: Array.isArray(f.labels) ? (f.labels as unknown[]).map((x) => String(x)) : [],
    description: rich.text,
    descriptionFormat: "markdown",
    ...(rich.images.length ? { images: rich.images } : {}),
    createdAt: ts(f.created),
    updatedAt: ts(f.updated),
    webUrl: `${apiBase(cfg)}/browse/${encodeURIComponent(key)}`,
    scope,
  };
}

function jqlFor(scope: ForgeWorkItemScope, filter: WorkItemFilter): string {
  const parts = [`project = "${String(scope.id).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`];
  if (filter.excludeTerminal) parts.push("statusCategory != Done");
  if (filter.keyword) parts.push(`text ~ "${filter.keyword.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`);
  if (filter.statuses?.length) parts.push(`status in (${filter.statuses.map((s) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(", ")})`);
  if (filter.assignee) parts.push(`assignee = "${filter.assignee.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`);
  if (filter.updatedFrom) parts.push(`updated >= "${filter.updatedFrom.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`);
  return `${parts.join(" AND ")} ORDER BY updated DESC`;
}

export async function listScopes(cfg: ProviderConfig, page: { page?: number; pageSize?: number; q?: string } = {}, http = httpFor(cfg)): Promise<Page<{ id: string; name: string; key?: string; description?: string }>> {
  const cloud = editionOf(cfg) === "cloud";
  const pageSize = Math.min(100, Math.max(1, page.pageSize || 50));
  if (cloud) {
    const res = await http.json<Obj>("/rest/api/3/project/search", { query: { maxResults: pageSize, startAt: ((page.page || 1) - 1) * pageSize } });
    const values = Array.isArray(res.values) ? res.values as Obj[] : [];
    return {
      items: values.map((p) => ({ id: String(p.key || p.id || ""), name: String(p.name || p.key || ""), key: str(p.key), description: str(p.description) })),
      page: page.page || 1,
      pageSize,
      hasMore: !!res.isLast === false && values.length === pageSize,
    };
  }
  const rows = await http.json<Obj[]>("/rest/api/2/project");
  const items = (Array.isArray(rows) ? rows : []).map((p) => ({ id: String(p.key || p.id || ""), name: String(p.name || p.key || "") }));
  const start = ((page.page || 1) - 1) * pageSize;
  return { items: items.slice(start, start + pageSize), page: page.page || 1, pageSize, total: items.length, hasMore: start + pageSize < items.length };
}

export async function listWorkItems(cfg: ProviderConfig, scope: ForgeWorkItemScope, filter: WorkItemFilter, page: { page?: number; pageSize?: number } = {}, http = httpFor(cfg)): Promise<Page<ForgeWorkItem>> {
  const cloud = editionOf(cfg) === "cloud";
  const pageSize = Math.min(100, Math.max(1, page.pageSize || 50));
  const jql = jqlFor(scope, filter);
  if (cloud) {
    const query: Record<string, string | number> = { jql, fields: FIELDS, maxResults: pageSize };
    if ((page.page || 1) > 1) query.nextPageToken = String((page as Obj).nextPageToken || "");
    const data = await http.json<Obj>("/rest/api/3/search/jql", { query });
    const issues = Array.isArray(data.issues) ? data.issues as Obj[] : [];
    return {
      items: issues.map((i) => mapWorkItem(i, cfg, scope)),
      page: page.page || 1,
      pageSize,
      hasMore: !!data.nextPageToken,
      ...(data.nextPageToken ? { nextPageToken: String(data.nextPageToken) } : {}),
    };
  }
  const data = await http.json<Obj>("/rest/api/2/search", {
    query: { jql, fields: FIELDS, startAt: ((page.page || 1) - 1) * pageSize, maxResults: pageSize },
  });
  const issues = Array.isArray(data.issues) ? data.issues as Obj[] : [];
  const total = typeof data.total === "number" ? data.total : undefined;
  const startAt = typeof data.startAt === "number" ? data.startAt : 0;
  return { items: issues.map((i) => mapWorkItem(i, cfg, scope)), page: page.page || 1, pageSize, total, hasMore: total !== undefined ? startAt + issues.length < total : issues.length === pageSize };
}

export async function getWorkItem(cfg: ProviderConfig, scope: ForgeWorkItemScope, id: string, http = httpFor(cfg)): Promise<ForgeWorkItem> {
  const cloud = editionOf(cfg) === "cloud";
  const path = `${cloud ? "/rest/api/3/issue" : "/rest/api/2/issue"}/${encodeURIComponent(id)}`;
  const raw = await http.json<Obj>(path, { query: { fields: FIELDS } });
  return mapWorkItem(raw, cfg, scope);
}

export async function listComments(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<ForgeComment[]> {
  const cloud = editionOf(cfg) === "cloud";
  const path = `${cloud ? "/rest/api/3/issue" : "/rest/api/2/issue"}/${encodeURIComponent(item.id)}/comment`;
  const data = await http.json<Obj>(path, { query: { startAt: 0, maxResults: 200 } });
  const rows = Array.isArray(data.comments) ? data.comments as Obj[] : [];
  return rows.map((c) => {
    const rich = bodyOf(c.body);
    return {
      id: String(c.id || ""),
      author: named(c.author),
      body: rich.text,
      ...(rich.images.length ? { bodyFormat: "markdown" as const } : {}),
      createdAt: ts(c.created),
      updatedAt: ts(c.updated),
    };
  });
}

function changelogRows(histories: unknown): Obj[] {
  return Array.isArray(histories) ? histories as Obj[] : [];
}

export async function listActivities(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<ForgeActivity[]> {
  const cloud = editionOf(cfg) === "cloud";
  let histories: Obj[];
  if (cloud) {
    const data = await http.json<Obj>(`/rest/api/3/issue/${encodeURIComponent(item.id)}/changelog`, { query: { startAt: 0, maxResults: 200 } });
    histories = changelogRows(data.values || data.histories);
  } else {
    const data = await http.json<Obj>(`/rest/api/2/issue/${encodeURIComponent(item.id)}`, { query: { expand: "changelog" } });
    histories = changelogRows((data.changelog as Obj | undefined)?.histories);
  }
  return histories.map((h) => {
    const items = Array.isArray(h.items) ? h.items as Obj[] : [];
    return {
      id: `event:${String(h.id || h.created || "change")}`,
      kind: "event" as const,
      action: "updated",
      rawAction: "changelog",
      actor: named(h.author),
      createdAt: ts(h.created),
      fields: items.map((it) => ({
        label: String(it.field || ""),
        oldValue: str(it.fromString) ?? str(it.from),
        newValue: str(it.toString) ?? str(it.to),
      })),
    };
  });
}

function jqlCount(scope: ForgeWorkItemScope, seenAt?: number): string {
  const parts = [`project = "${String(scope.id).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`, "statusCategory != Done"];
  if (seenAt !== undefined) parts.push(`updated >= "${new Date(seenAt).toISOString().slice(0, 16).replace("T", " ")}"`);
  return parts.join(" AND ");
}

export async function counts(cfg: ProviderConfig, scope: ForgeWorkItemScope, seenAt?: number, http = httpFor(cfg)): Promise<WICounts> {
  const open = await countJql(cfg, jqlCount(scope), http);
  const changed = seenAt === undefined ? open : await countJql(cfg, jqlCount(scope, seenAt), http);
  return { open, changed };
}

async function countJql(cfg: ProviderConfig, jql: string, http: Http): Promise<number> {
  if (editionOf(cfg) === "cloud") {
    const data = await http.json<Obj>("/rest/api/3/search/approximate-count", { method: "POST", body: { jql } });
    return typeof data.count === "number" ? data.count : 0;
  }
  const data = await http.json<Obj>("/rest/api/2/search", { query: { jql, maxResults: 0, fields: "id" } });
  return typeof data.total === "number" ? data.total : 0;
}

/* ───────────────────────────── issue writes ───────────────────────────── */

/** Plain text → Atlassian Document Format (Cloud v3 writes take ADF, DC v2 takes a string). */
function adfOf(text: string): Obj {
  const content = String(text).split(/\r?\n/).map((line) =>
    line.trim()
      ? { type: "paragraph", content: [{ type: "text", text: line }] }
      : { type: "paragraph", content: [] },
  );
  return { type: "doc", version: 1, content: content.length ? content : [{ type: "paragraph", content: [] }] };
}

function richBody(cfg: ProviderConfig, text: string): unknown {
  return editionOf(cfg) === "cloud" ? adfOf(text) : text;
}

async function assigneeField(cfg: ProviderConfig, name: string, http: Http): Promise<Obj> {
  if (editionOf(cfg) !== "cloud") return { name };
  const rows = await http.json<Obj[]>("/rest/api/3/user/search", { query: { query: name, maxResults: 50 } });
  const want = name.trim().toLowerCase();
  const hit = (Array.isArray(rows) ? rows : []).find((u) =>
    [u.displayName, u.emailAddress, u.accountId].some((v) => String(v || "").toLowerCase() === want));
  if (!hit?.accountId) throw new ForgeHttpError(`unknown Jira user "${name}"`, { status: 400, code: "bad_request" });
  return { accountId: String(hit.accountId) };
}

async function transitionTo(cfg: ProviderConfig, key: string, status: string, http: Http): Promise<void> {
  const base = editionOf(cfg) === "cloud" ? "/rest/api/3" : "/rest/api/2";
  const data = await http.json<Obj>(`${base}/issue/${encodeURIComponent(key)}/transitions`);
  const rows = Array.isArray(data.transitions) ? (data.transitions as Obj[]) : [];
  const want = status.trim().toLowerCase();
  const hit = rows.find((t) => {
    const to = (t.to || {}) as Obj;
    return String(to.name || "").toLowerCase() === want || String(t.name || "").toLowerCase() === want;
  });
  if (!hit?.id) {
    const available = rows.map((t) => String(((t.to || {}) as Obj).name || t.name || "")).filter(Boolean).join(", ");
    throw new ForgeHttpError(`unknown Jira transition "${status}"${available ? `; available: ${available}` : ""}`, { status: 400, code: "bad_request" });
  }
  await http.json<unknown>(`${base}/issue/${encodeURIComponent(key)}/transitions`, { method: "POST", body: { transition: { id: String(hit.id) } } });
}

export async function createWorkItem(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  input: WorkItemCreateInput,
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const title = input.title?.trim();
  if (!title) throw new ForgeHttpError("title is required", { status: 400, code: "bad_request" });
  const base = editionOf(cfg) === "cloud" ? "/rest/api/3" : "/rest/api/2";
  const fields: Obj = { project: { key: scope.id }, summary: title, issuetype: { name: input.type?.trim() || "Task" } };
  if (input.description !== undefined) fields.description = richBody(cfg, input.description);
  if (input.assignees?.length) fields.assignee = await assigneeField(cfg, input.assignees[0], http);
  if (input.labels?.length) fields.labels = input.labels;
  if (input.priority) fields.priority = { name: input.priority };
  const created = await http.json<Obj>(`${base}/issue`, { method: "POST", body: { fields } });
  const key = String(created.key || created.id || "");
  if (!key) throw new ForgeHttpError("Jira did not return the created issue key", { code: "server" });
  return getWorkItem(cfg, scope, key, http);
}

export async function updateWorkItem(
  cfg: ProviderConfig,
  item: ForgeWorkItem,
  patch: WorkItemPatch,
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const base = editionOf(cfg) === "cloud" ? "/rest/api/3" : "/rest/api/2";
  const fields: Obj = {};
  if (patch.title !== undefined) fields.summary = patch.title;
  if (patch.description !== undefined) fields.description = richBody(cfg, patch.description);
  if (patch.labels !== undefined) fields.labels = patch.labels;
  if (patch.assignees !== undefined) fields.assignee = patch.assignees.length ? await assigneeField(cfg, patch.assignees[0], http) : null;
  if (patch.priority !== undefined) fields.priority = patch.priority === null ? null : { name: patch.priority };
  if (Object.keys(fields).length) {
    await http.json<unknown>(`${base}/issue/${encodeURIComponent(item.id)}`, { method: "PUT", body: { fields } });
  }
  if (patch.status !== undefined) await transitionTo(cfg, item.id, patch.status, http);
  if (!Object.keys(fields).length && patch.status === undefined) throw new ForgeHttpError("nothing to update", { status: 400, code: "bad_request" });
  return getWorkItem(cfg, item.scope, item.id, http);
}

export async function addWorkItemComment(cfg: ProviderConfig, item: ForgeWorkItem, body: string, http = httpFor(cfg)): Promise<ForgeComment> {
  const text = body?.trim();
  if (!text) throw new ForgeHttpError("comment body is required", { status: 400, code: "bad_request" });
  const base = editionOf(cfg) === "cloud" ? "/rest/api/3" : "/rest/api/2";
  const raw = await http.json<Obj>(`${base}/issue/${encodeURIComponent(item.id)}/comment`, {
    method: "POST",
    body: { body: richBody(cfg, text) },
  });
  return { id: String(raw.id || ""), author: named(raw.author), body: text, bodyFormat: "markdown", createdAt: ts(raw.created) };
}

export async function deleteWorkItem(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<void> {
  const base = editionOf(cfg) === "cloud" ? "/rest/api/3" : "/rest/api/2";
  await http.json<unknown>(`${base}/issue/${encodeURIComponent(item.id)}`, { method: "DELETE" });
}

export async function validateBase(cfg: ProviderConfig, http = httpFor(cfg)): Promise<void> {
  if (!String(cfg.token || "").trim()) throw new ForgeHttpError("Jira needs an API token", { code: "auth" });
  if (editionOf(cfg) === "cloud" && !String((cfg as Obj).email || cfg.username || "").trim()) {
    throw new ForgeHttpError("Jira Cloud needs the Atlassian account email next to the API token", { code: "auth" });
  }
  await getUser(cfg, http);
}
