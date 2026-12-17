/**
 * Linear adapter (GraphQL, single endpoint). Work items are team-scoped; Linear
 * only stores a branch *name* on issues — it never hosts code.
 */
import { ForgeHttpError, createHttp } from "../../server/http.ts";
import type {
  ForgeAccount, ForgeActivity, ForgeComment, ForgeWorkItem, ForgeWorkItemScope,
  Http, Page, ProviderConfig, WICounts, WorkItemCreateInput, WorkItemFilter, WorkItemPatch,
} from "../../server/contract.ts";

export const DEFAULT_BASE_URL = "https://api.linear.app";
export const ALLOWED_HOSTS = ["api.linear.app"];

type Obj = Record<string, unknown>;
type Variables = Record<string, unknown>;

export function httpFor(cfg: ProviderConfig, fetchImpl?: typeof fetch): Http {
  return createHttp(String(cfg.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, ""), {
    headers: { authorization: String(cfg.token || "").trim(), "content-type": "application/json", "user-agent": "aiti-codehub" },
    fetchImpl,
  });
}

async function gql<T = Obj>(http: Http, query: string, variables: Variables = {}): Promise<T> {
  const res = await http.json<{ data?: T; errors?: Array<{ message?: string }> }>("/graphql", { method: "POST", body: { query, variables } });
  if (res?.errors?.length) throw new ForgeHttpError(res.errors.map((e) => e.message || "GraphQL error").join("; "), { code: "server" });
  if (!res?.data) throw new ForgeHttpError("Linear GraphQL returned no data", { code: "server" });
  return res.data;
}

export async function getUser(cfg: ProviderConfig, http = httpFor(cfg)): Promise<ForgeAccount> {
  const { viewer } = await gql<{ viewer: Obj }>(http, "query Viewer { viewer { id name email } }");
  return {
    provider: "linear",
    userId: String(viewer?.id || ""),
    username: String(viewer?.email || viewer?.name || ""),
    displayName: String(viewer?.name || ""),
  };
}

const ISSUE_FIELDS = `
  id identifier title description url createdAt updatedAt priority
  state { name type }
  assignee { name }
  creator { name }
  labels { nodes { name } }
  team { id name key }
`;
const CONNECTION = `pageInfo { endCursor hasNextPage } nodes { ${ISSUE_FIELDS} }`;

function ts(v: unknown): number | undefined {
  if (!v) return undefined;
  const n = new Date(String(v)).getTime();
  return Number.isFinite(n) ? n : undefined;
}

function obj(v: unknown): Obj {
  return v && typeof v === "object" && !Array.isArray(v) ? v as Obj : {};
}

export function mapWorkItem(raw: Obj, scope: ForgeWorkItemScope): ForgeWorkItem {
  const state = obj(raw.state);
  const labels = obj(raw.labels).nodes;
  const done = String(state.type || "").toLowerCase() === "completed" || /^(done|complete|completed|canceled|cancelled|duplicate)$/i.test(String(state.name || ""));
  const key = String(raw.identifier || raw.id || "");
  return {
    id: String(raw.id || key),
    key,
    title: String(raw.title || key),
    type: "Issue",
    status: String(state.name || ""),
    state: done ? "closed" : "open",
    assignee: String(obj(raw.assignee).name || "") || undefined,
    creator: String(obj(raw.creator).name || "") || undefined,
    priority: String(raw.priority || "") || undefined,
    tags: Array.isArray(labels) ? labels.map((l) => String(obj(l).name || "")) : [],
    description: String(raw.description || ""),
    descriptionFormat: "markdown",
    createdAt: ts(raw.createdAt),
    updatedAt: ts(raw.updatedAt),
    webUrl: String(raw.url || "") || undefined,
    scope,
  };
}

export async function listScopes(cfg: ProviderConfig, _page: { page?: number; pageSize?: number; q?: string } = {}, http = httpFor(cfg)): Promise<Page<{ id: string; name: string; key?: string }>> {
  const { teams } = await gql<{ teams: { nodes: Obj[] } }>(http, "query Teams { teams(first: 100) { nodes { id name key } } }");
  const items = (teams?.nodes || []).map((t) => ({ id: String(t.id || ""), name: String(t.name || t.key || ""), key: t.key ? String(t.key) : undefined }));
  return { items, page: 1, pageSize: Math.max(100, items.length), total: items.length, hasMore: false };
}

function issueFilter(scope: ForgeWorkItemScope, filter: WorkItemFilter): Obj {
  const conds: Obj[] = [{ team: { id: { eq: scope.id } } }];
  if (filter.excludeTerminal) conds.push({ state: { type: { neq: "completed" } } });
  if (filter.statuses?.length) conds.push({ state: { name: { in: filter.statuses } } });
  if (filter.assignee) conds.push({ assignee: { name: { eq: filter.assignee } } });
  return { and: conds };
}

interface CursorPage { page?: number; pageSize?: number; nextPageToken?: string }

export async function listWorkItems(cfg: ProviderConfig, scope: ForgeWorkItemScope, filter: WorkItemFilter, page: CursorPage = {}, http = httpFor(cfg)): Promise<Page<ForgeWorkItem>> {
  const pageSize = Math.min(100, Math.max(1, page.pageSize || 50));
  const data = await gql<{ issues: { nodes: Obj[]; pageInfo: Obj } }>(http,
    `query Issues($filter: IssueFilter, $first: Int!, $after: String) {
      issues(filter: $filter, first: $first, after: $after, orderBy: updatedAt) { ${CONNECTION} }
    }`,
    { filter: issueFilter(scope, filter), first: pageSize, after: page.nextPageToken || null });
  const info = obj(data.issues?.pageInfo);
  const items = (data.issues?.nodes || []).map((i) => mapWorkItem(i, scope));
  if (filter.keyword) {
    const q = filter.keyword.toLowerCase();
    return { items: items.filter((i) => `${i.key} ${i.title}`.toLowerCase().includes(q)), page: page.page || 1, pageSize, hasMore: !!info.hasNextPage, ...(info.endCursor ? { nextPageToken: String(info.endCursor) } : {}) };
  }
  return { items, page: page.page || 1, pageSize, hasMore: !!info.hasNextPage, ...(info.endCursor ? { nextPageToken: String(info.endCursor) } : {}) };
}

export async function getWorkItem(cfg: ProviderConfig, scope: ForgeWorkItemScope, id: string, http = httpFor(cfg)): Promise<ForgeWorkItem> {
  const data = await gql<{ issue: Obj }>(http,
    `query Issue($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} } }`, { id });
  if (!data.issue) throw new ForgeHttpError("Linear issue not found", { code: "not_found" });
  return mapWorkItem(data.issue, scope);
}

export async function listComments(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<ForgeComment[]> {
  const data = await gql<{ issue: { comments: { nodes: Obj[] } } }>(http,
    `query Comments($id: String!) { issue(id: $id) { comments(first: 100) { nodes { id body createdAt updatedAt url user { name } } } } }`, { id: item.id });
  return (data.issue?.comments?.nodes || []).map((c) => ({
    id: String(c.id || ""),
    author: String(obj(c.user).name || "") || undefined,
    body: String(c.body || ""),
    bodyFormat: "markdown" as const,
    createdAt: ts(c.createdAt),
    updatedAt: ts(c.updatedAt),
    webUrl: String(c.url || "") || undefined,
  }));
}

/* ───────────────────────────── issue writes ───────────────────────────── */

const PRIORITY_NAMES: Record<string, number> = {
  none: 0, "no priority": 0, urgent: 1, critical: 1, high: 2, medium: 3, normal: 3, low: 4,
};

function priorityValue(value: string | null | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (value === null) return 0;
  const v = String(value).trim().toLowerCase();
  if (/^[0-4]$/.test(v)) return Number(v);
  const hit = PRIORITY_NAMES[v];
  if (hit === undefined) throw new ForgeHttpError(`unsupported priority "${value}": Linear accepts Urgent / High / Normal / Low (or 1-4)`, { status: 400, code: "bad_request" });
  return hit;
}

async function stateIdOf(teamId: string, status: string, http: Http): Promise<string> {
  const data = await gql<{ team: { states: { nodes: Obj[] } } }>(http,
    "query States($id: String!) { team(id: $id) { states(first: 100) { nodes { id name } } } }", { id: teamId });
  const rows = data.team?.states?.nodes || [];
  const hit = rows.find((s) => String(s.name || "").toLowerCase() === status.trim().toLowerCase());
  if (!hit?.id) {
    const available = rows.map((s) => String(s.name || "")).filter(Boolean).join(", ");
    throw new ForgeHttpError(`unknown Linear state "${status}"${available ? `; available: ${available}` : ""}`, { status: 400, code: "bad_request" });
  }
  return String(hit.id);
}

async function userIdOf(name: string, http: Http): Promise<string> {
  const data = await gql<{ users: { nodes: Obj[] } }>(http,
    "query Users { users(first: 250) { nodes { id name displayName email } } }");
  const rows = data.users?.nodes || [];
  const want = name.trim().toLowerCase();
  const hit = rows.find((u) => [u.name, u.displayName, u.email].some((v) => String(v || "").toLowerCase() === want));
  if (!hit?.id) throw new ForgeHttpError(`unknown Linear user "${name}"`, { status: 400, code: "bad_request" });
  return String(hit.id);
}

async function labelIdsOf(teamId: string, names: string[], http: Http): Promise<string[]> {
  const data = await gql<{ team: { labels: { nodes: Obj[] } } }>(http,
    "query Labels($id: String!) { team(id: $id) { labels(first: 100) { nodes { id name } } } }", { id: teamId });
  const rows = data.team?.labels?.nodes || [];
  const ids: string[] = [];
  const missing: string[] = [];
  for (const n of names) {
    const hit = rows.find((l) => String(l.name || "").toLowerCase() === n.toLowerCase());
    if (hit?.id) ids.push(String(hit.id));
    else missing.push(n);
  }
  if (missing.length) throw new ForgeHttpError(`unknown Linear label(s): ${missing.join(", ")}`, { status: 400, code: "bad_request" });
  return ids;
}

export async function createWorkItem(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  input: WorkItemCreateInput,
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const title = input.title?.trim();
  if (!title) throw new ForgeHttpError("title is required", { status: 400, code: "bad_request" });
  const issueInput: Obj = { teamId: scope.id, title };
  if (input.description !== undefined) issueInput.description = input.description;
  if (input.status !== undefined) issueInput.stateId = await stateIdOf(scope.id, input.status, http);
  if (input.assignees?.length) issueInput.assigneeId = await userIdOf(input.assignees[0], http);
  if (input.labels?.length) issueInput.labelIds = await labelIdsOf(scope.id, input.labels, http);
  if (input.priority !== undefined) issueInput.priority = priorityValue(input.priority);
  const data = await gql<{ issueCreate: { success: boolean; issue: Obj } }>(http,
    `mutation Create($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { ${ISSUE_FIELDS} } } }`,
    { input: issueInput });
  if (!data.issueCreate?.success || !data.issueCreate.issue) throw new ForgeHttpError("Linear did not create the issue", { code: "server" });
  return mapWorkItem(data.issueCreate.issue, scope);
}

export async function updateWorkItem(
  cfg: ProviderConfig,
  item: ForgeWorkItem,
  patch: WorkItemPatch,
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const input: Obj = {};
  if (patch.title !== undefined) input.title = patch.title;
  if (patch.description !== undefined) input.description = patch.description;
  if (patch.status !== undefined) input.stateId = await stateIdOf(item.scope.id, patch.status, http);
  if (patch.assignees !== undefined) input.assigneeId = patch.assignees.length ? await userIdOf(patch.assignees[0], http) : null;
  if (patch.labels !== undefined) input.labelIds = await labelIdsOf(item.scope.id, patch.labels, http);
  if (patch.priority !== undefined) input.priority = priorityValue(patch.priority);
  if (!Object.keys(input).length) throw new ForgeHttpError("nothing to update", { status: 400, code: "bad_request" });
  const data = await gql<{ issueUpdate: { success: boolean; issue: Obj } }>(http,
    `mutation Update($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success issue { ${ISSUE_FIELDS} } } }`,
    { id: item.id, input });
  if (!data.issueUpdate?.success || !data.issueUpdate.issue) throw new ForgeHttpError("Linear did not update the issue", { code: "server" });
  return mapWorkItem(data.issueUpdate.issue, item.scope);
}

export async function addWorkItemComment(cfg: ProviderConfig, item: ForgeWorkItem, body: string, http = httpFor(cfg)): Promise<ForgeComment> {
  const text = body?.trim();
  if (!text) throw new ForgeHttpError("comment body is required", { status: 400, code: "bad_request" });
  const data = await gql<{ commentCreate: { success: boolean; comment: Obj } }>(http,
    "mutation Comment($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id body createdAt updatedAt url user { name } } } }",
    { input: { issueId: item.id, body: text } });
  const c = data.commentCreate?.comment || {};
  return { id: String(c.id || ""), author: String(obj(c.user).name || "") || undefined, body: String(c.body || text), bodyFormat: "markdown", createdAt: ts(c.createdAt) };
}

export async function archiveWorkItem(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<void> {
  const data = await gql<{ issueArchive: { success: boolean } }>(http,
    "mutation Archive($id: String!) { issueArchive(id: $id) { success } }", { id: item.id });
  if (!data.issueArchive?.success) throw new ForgeHttpError("Linear did not archive the issue", { code: "server" });
}

/** Resolve the UUIDs in issue.history into readable names (one metadata query per call). */async function names(http: Http): Promise<{ states: Map<string, string>; users: Map<string, string> }> {
  const data = await gql<{ workflowStates: { nodes: Obj[] }; users: { nodes: Obj[] } }>(http,
    "query Meta { workflowStates(first: 100) { nodes { id name } } users(first: 100) { nodes { id name } } }");
  const states = new Map<string, string>();
  for (const s of data.workflowStates?.nodes || []) states.set(String(s.id || ""), String(s.name || ""));
  const users = new Map<string, string>();
  for (const u of data.users?.nodes || []) users.set(String(u.id || ""), String(u.name || ""));
  return { states, users };
}

export async function listActivities(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<ForgeActivity[]> {
  const data = await gql<{ issue: { history: { nodes: Obj[] } } }>(http,
    `query History($id: String!) { issue(id: $id) { history(first: 100) {
      nodes { id createdAt fromTitle toTitle fromStateId toStateId fromAssigneeId toAssigneeId
        addedLabelIds removedLabelIds fromPriority toPriority actor { name } }
    } } }`, { id: item.id });
  const rows = data.issue?.history?.nodes || [];
  if (!rows.length) return [];
  let meta: Awaited<ReturnType<typeof names>> | undefined;
  try { meta = await names(http); } catch { meta = undefined; }
  return rows.map((h) => {
    const fields: Array<{ label: string; oldValue?: string; newValue?: string }> = [];
    const nameOf = (id: unknown): string => String(id || "") && (meta?.states.get(String(id)) || meta?.users.get(String(id)) || String(id));
    if (h.fromStateId || h.toStateId) fields.push({ label: "state", oldValue: h.fromStateId ? nameOf(h.fromStateId) : undefined, newValue: h.toStateId ? nameOf(h.toStateId) : undefined });
    if (h.fromAssigneeId || h.toAssigneeId) fields.push({ label: "assignee", oldValue: h.fromAssigneeId ? nameOf(h.fromAssigneeId) : undefined, newValue: h.toAssigneeId ? nameOf(h.toAssigneeId) : undefined });
    if (Array.isArray(h.addedLabelIds) || Array.isArray(h.removedLabelIds)) fields.push({ label: "labels", oldValue: (h.removedLabelIds as unknown[] || []).map(nameOf).join(", "), newValue: (h.addedLabelIds as unknown[] || []).map(nameOf).join(", ") });
    if (h.fromPriority || h.toPriority) fields.push({ label: "priority", oldValue: String(h.fromPriority || ""), newValue: String(h.toPriority || "") });
    if (h.fromTitle || h.toTitle) fields.push({ label: "title", oldValue: String(h.fromTitle || ""), newValue: String(h.toTitle || "") });
    return {
      id: `event:${String(h.id || h.createdAt || "history")}`,
      kind: "event" as const,
      action: fields.length ? String(fields[0].label) : "updated",
      rawAction: "IssueHistory",
      actor: String(obj(h.actor).name || "") || undefined,
      createdAt: ts(h.createdAt),
      fields,
    };
  });
}

export async function counts(cfg: ProviderConfig, scope: ForgeWorkItemScope, seenAt?: number, http = httpFor(cfg)): Promise<WICounts> {
  const query = `query Count($filter: IssueFilter, $changed: IssueFilter) {
    open: issues(filter: $filter, first: 1) { totalCount }
    changed: issues(filter: $changed, first: 1) { totalCount }
  }`;
  const changed: Obj = issueFilter(scope, { excludeTerminal: true });
  if (seenAt !== undefined) (changed as Obj).and = [...((changed.and as Obj[]) || []), { updatedAt: { gte: new Date(seenAt).toISOString() } }];
  const data = await gql<{ open: { totalCount: number }; changed: { totalCount: number } }>(http, query, { filter: issueFilter(scope, { excludeTerminal: true }), changed });
  return { open: Number(data.open?.totalCount || 0), changed: Number(data.changed?.totalCount || 0) };
}

export async function validateBase(cfg: ProviderConfig, http = httpFor(cfg)): Promise<void> {
  if (!String(cfg.token || "").trim()) throw new ForgeHttpError("Linear needs an API key", { code: "auth" });
  await getUser(cfg, http);
}
