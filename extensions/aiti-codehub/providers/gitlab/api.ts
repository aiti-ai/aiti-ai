/**
 * GitLab adapter (read-only: repos / branches / issues / comments + clone URLs).
 * Supports self-hosted instances via baseUrl (API under /api/v4).
 */
import { createHttp, ForgeHttpError, intHeader, parseLinkNext } from "../../server/http.ts";
import {
  type ForgeAccount,
  type ForgeActivity,
  type ForgeActivityField,
  type ForgeBranch,
  type ForgeComment,
  type ForgeNamespace,
  type ForgeRepo,
  type ForgeWorkItem,
  type ForgeWorkItemScope,
  type Http,
  type Page,
  type ProviderConfig,
  type ForgePullRequestListQuery,
  type WICounts,
  type WorkItemCreateInput,
  type WorkItemFilter,
  type WorkItemPatch,
} from "../../server/contract.ts";

export const DEFAULT_BASE_URL = "https://gitlab.com";
export const ALLOWED_HOSTS = ["gitlab.com", "gitlab.cn", "jihulab.com"];

export function webBase(cfg: ProviderConfig): string {
  return (cfg.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "").replace(/\/api\/v4$/, "");
}

export function apiBase(cfg: ProviderConfig): string {
  const base = (cfg.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
  return /\/api\/v4$/.test(base) ? base : `${base}/api/v4`;
}

export function httpFor(cfg: ProviderConfig, fetchImpl?: typeof fetch): Http {
  return createHttp(apiBase(cfg), {
    headers: {
      // OAuth access tokens use Bearer; PATs also accept Bearer (keep PRIVATE-TOKEN for pats).
      ...(cfg.token ? (cfg.authType === "oauth" ? { authorization: `Bearer ${cfg.token}` } : { "PRIVATE-TOKEN": cfg.token }) : {}),
      "user-agent": "aiti-codehub",
    },
    fetchImpl,
  });
}

function ts(v: unknown): number | undefined {
  if (!v) return undefined;
  const n = new Date(String(v)).getTime();
  return Number.isFinite(n) ? n : undefined;
}

function pageOf<T>(items: T[], headers: Headers, page: number, pageSize: number): Page<T> {
  const total = intHeader(headers, "x-total");
  const totalPages = intHeader(headers, "x-total-pages");
  return {
    items,
    page,
    pageSize,
    total,
    hasMore: totalPages !== undefined ? page < totalPages : !!parseLinkNext(headers.get("link")),
  };
}

export async function getUser(cfg: ProviderConfig, http = httpFor(cfg)): Promise<ForgeAccount> {
  const u = await http.json<Record<string, unknown>>("/user");
  return {
    provider: "gitlab",
    userId: String(u.id || ""),
    username: String(u.username || ""),
    displayName: String(u.name || u.username || ""),
    avatarUrl: u.avatar_url ? String(u.avatar_url) : undefined,
  };
}

function mapRepo(raw: Record<string, unknown>): ForgeRepo {
  const path = String(raw.path_with_namespace || raw.path || raw.name || "");
  return {
    id: raw.id !== undefined ? String(raw.id) : path,
    name: String(raw.name || path.split("/").pop() || ""),
    path,
    namespace: raw.namespace && typeof raw.namespace === "object"
      ? String((raw.namespace as Record<string, unknown>).full_path || (raw.namespace as Record<string, unknown>).name || "")
      : path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : undefined,
    description: raw.description ? String(raw.description) : undefined,
    defaultBranch: raw.default_branch ? String(raw.default_branch) : undefined,
    webUrl: raw.web_url ? String(raw.web_url) : undefined,
    cloneSsh: raw.ssh_url_to_repo ? String(raw.ssh_url_to_repo) : undefined,
    cloneHttp: raw.http_url_to_repo ? String(raw.http_url_to_repo) : undefined,
    archived: raw.archived === true,
    updatedAt: ts(raw.last_activity_at),
  };
}

export async function listNamespaces(cfg: ProviderConfig, page: { page?: number; pageSize?: number } = {}, http = httpFor(cfg)): Promise<Page<ForgeNamespace>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(100, page.pageSize || 50);
  const res = await http.req<unknown>("/groups", { query: { membership: true, page: pageNo, per_page: perPage, order_by: "name", sort: "asc" } });
  const items = (Array.isArray(res.data) ? res.data : []).map((g) => {
    const raw = g as Record<string, unknown>;
    return {
      id: String(raw.id || raw.full_path || ""),
      name: String(raw.name || raw.full_path || ""),
      path: String(raw.full_path || raw.path || ""),
      kind: "group" as const,
    };
  });
  return pageOf(items, res.headers, pageNo, perPage);
}

export async function listRepos(
  cfg: ProviderConfig,
  namespace: string | undefined,
  page: { page?: number; pageSize?: number; q?: string } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeRepo>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(100, page.pageSize || 50);
  const path = namespace ? `/groups/${encodeURIComponent(namespace)}/projects` : "/projects";
  const res = await http.req<unknown>(path, {
    query: {
      page: pageNo,
      per_page: perPage,
      order_by: "last_activity_at",
      sort: "desc",
      ...(namespace ? { include_subgroups: true } : { membership: true }),
      ...(page.q ? { search: page.q } : {}),
    },
  });
  const items = (Array.isArray(res.data) ? res.data : []).map((r) => mapRepo(r as Record<string, unknown>));
  const filtered = page.q ? items.filter((r) => `${r.path} ${r.description || ""}`.toLowerCase().includes(page.q!.toLowerCase())) : items;
  return pageOf(filtered, res.headers, pageNo, perPage);
}

export async function getRepo(cfg: ProviderConfig, id: string, http = httpFor(cfg)): Promise<ForgeRepo> {
  return mapRepo(await http.json<Record<string, unknown>>(`/projects/${encodeURIComponent(id)}`));
}

/** Repositories starred by the user. */
export async function listStarred(cfg: ProviderConfig, page: { page?: number; pageSize?: number; q?: string } = {}, http = httpFor(cfg)): Promise<Page<ForgeRepo>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(100, page.pageSize || 50);
  const res = await http.req<unknown>("/projects", {
    query: {
      page: pageNo,
      per_page: perPage,
      starred: true,
      order_by: "last_activity_at",
      sort: "desc",
    },
  });
  const items = (Array.isArray(res.data) ? res.data : []).map((r) => mapRepo(r as Record<string, unknown>));
  const filtered = page.q ? items.filter((r) => `${r.path} ${r.description || ""}`.toLowerCase().includes(page.q!.toLowerCase())) : items;
  return pageOf(filtered, res.headers, pageNo, perPage);
}

/** User's forked repositories (server-side forked=true filter). */
export async function listForks(cfg: ProviderConfig, page: { page?: number; pageSize?: number; q?: string } = {}, http = httpFor(cfg)): Promise<Page<ForgeRepo>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(100, page.pageSize || 50);
  const res = await http.req<unknown>("/projects", {
    query: {
      page: pageNo,
      per_page: perPage,
      membership: true,
      forked: true,
      order_by: "last_activity_at",
      sort: "desc",
    },
  });
  const items = (Array.isArray(res.data) ? res.data : []).map((r) => mapRepo(r as Record<string, unknown>));
  const filtered = page.q ? items.filter((r) => `${r.path} ${r.description || ""}`.toLowerCase().includes(page.q!.toLowerCase())) : items;
  return pageOf(filtered, res.headers, pageNo, perPage);
}

/** Remote repository search across all namespaces (public repos included). */
export async function searchRepos(cfg: ProviderConfig, q: string, page: { page?: number; pageSize?: number } = {}, http = httpFor(cfg)): Promise<Page<ForgeRepo>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(50, page.pageSize || 30);
  const res = await http.req<unknown>("/projects", {
    query: {
      page: pageNo,
      per_page: perPage,
      search: q.trim(),
      membership: false,
      order_by: "last_activity_at",
      sort: "desc",
    },
  });
  const total = intHeader(res.headers, "x-total");
  const items = (Array.isArray(res.data) ? res.data : []).map((r) => mapRepo(r as Record<string, unknown>));
  return { items, page: pageNo, pageSize: perPage, total, hasMore: total !== undefined ? pageNo * perPage < total : items.length === perPage };
}

export async function listBranches(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  page: { page?: number; pageSize?: number; q?: string } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeBranch>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(100, page.pageSize || 50);
  const res = await http.req<unknown>(`/projects/${encodeURIComponent(repo.id)}/repository/branches`, {
    query: { page: pageNo, per_page: perPage, ...(page.q ? { search: page.q } : {}) },
  });
  const items = (Array.isArray(res.data) ? res.data : []).map((b) => {
    const raw = b as Record<string, unknown>;
    const commit = (raw.commit || {}) as Record<string, unknown>;
    return {
      name: String(raw.name || ""),
      default: raw.default === true || String(raw.name || "") === String(repo.defaultBranch || ""),
      protected: raw.protected === true,
      commit: commit.id
        ? {
            id: String(commit.id),
            shortId: commit.short_id ? String(commit.short_id) : String(commit.id).slice(0, 8),
            title: commit.title ? String(commit.title) : undefined,
            author: commit.author_name ? String(commit.author_name) : undefined,
            date: commit.committed_date ? String(commit.committed_date) : undefined,
          }
        : undefined,
    } satisfies ForgeBranch;
  });
  return pageOf(items, res.headers, pageNo, perPage);
}

function mapIssue(raw: Record<string, unknown>, scope: ForgeWorkItemScope): ForgeWorkItem {
  const stateRaw = String(raw.state || "opened");
  const state = stateRaw === "closed" ? "closed" : "open";
  const author = (raw.author || {}) as Record<string, unknown>;
  const assignee = (raw.assignee || {}) as Record<string, unknown>;
  const labels = Array.isArray(raw.labels) ? (raw.labels as unknown[]) : [];
  const iid = Number(raw.iid || 0);
  return {
    /* get/comments key on the iid, not the internal id — use it as id too. */
    id: String(iid || raw.id || ""),
    key: String(iid),
    number: iid,
    title: String(raw.title || ""),
    type: "Issue",
    status: stateRaw,
    state,
    assignee: assignee.username ? String(assignee.username) : assignee.name ? String(assignee.name) : undefined,
    creator: author.username ? String(author.username) : undefined,
    tags: labels.map((l) => String(l)).filter(Boolean),
    description: raw.description ? String(raw.description) : undefined,
    createdAt: ts(raw.created_at),
    updatedAt: ts(raw.updated_at),
    webUrl: raw.web_url ? String(raw.web_url) : undefined,
    scope,
  };
}

export async function listWorkItems(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  filter: WorkItemFilter,
  page: { page?: number; pageSize?: number } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeWorkItem>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(100, page.pageSize || 50);
  const state = filter.states?.[0] || (filter.excludeTerminal ? "opened" : "all");
  const issueQuery = {
    page: pageNo,
    per_page: perPage,
    state,
    order_by: "updated_at",
    sort: "desc",
    ...(filter.labels?.length ? { labels: filter.labels.join(",") } : {}),
    ...(filter.assignee ? { assignee_username: filter.assignee } : {}),
    ...(filter.keyword?.trim() ? { search: filter.keyword.trim() } : {}),
  };
  /* Issues and MRs are separate endpoints (and MR state=closed excludes merged):
   * pull both, normalize the state filter, merge by updatedAt. Pagination is
   * approximate (hasMore = either source still has more) — documented. */
  const mrState = state === "opened" ? "opened" : state === "closed" ? "all" : "all";
  const [issueRes, mrRes] = await Promise.all([
    http.req<unknown>(`/projects/${encodeURIComponent(scope.id)}/issues`, { query: issueQuery }),
    http.req<unknown>(`/projects/${encodeURIComponent(scope.id)}/merge_requests`, {
      query: { ...issueQuery, state: mrState },
    }).catch(() => null),
  ]);
  const issueItems = (Array.isArray(issueRes.data) ? issueRes.data : []).map((i) => mapIssue(i as Record<string, unknown>, scope));
  let mrItems = mrRes && Array.isArray(mrRes.data) ? (mrRes.data as Record<string, unknown>[]).map((i) => mapMergeRequest(i, scope)) : [];
  if (state === "closed") mrItems = mrItems.filter((i) => i.state !== "open");
  else if (state === "opened") mrItems = mrItems.filter((i) => i.state === "open");
  const items = [...issueItems, ...mrItems].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const issueMore = hasNextPage(issueRes.headers, pageNo);
  const mrMore = mrRes ? hasNextPage(mrRes.headers, pageNo) : false;
  return { items, page: pageNo, pageSize: perPage, total: intHeader(issueRes.headers, "x-total"), hasMore: issueMore || mrMore };
}

/** GitLab pagination: x-total-pages is authoritative when present, Link otherwise. */
function hasNextPage(headers: Headers, page: number): boolean {
  const totalPages = intHeader(headers, "x-total-pages");
  return totalPages !== undefined ? page < totalPages : !!parseLinkNext(headers.get("link"));
}

export async function getWorkItem(cfg: ProviderConfig, scope: ForgeWorkItemScope, id: string, http = httpFor(cfg)): Promise<ForgeWorkItem> {
  const raw = await http.json<Record<string, unknown>>(`/projects/${encodeURIComponent(scope.id)}/issues/${encodeURIComponent(id)}`);
  return mapIssue(raw, scope);
}

interface GlTotal {
  total: number;
  changed: number;
  capped: boolean;
}

/** One-request count via x-total (+local changed when the header is missing). */
async function glTotal(
  http: Http,
  path: string,
  query: Record<string, string | number>,
  seenAt: number | undefined,
): Promise<GlTotal> {
  const res = await http.req<unknown[]>(path, {
    query: { page: 1, per_page: 100, order_by: "updated_at", sort: "desc", ...query },
  });
  const items = Array.isArray(res.data) ? res.data as Record<string, unknown>[] : [];
  const total = intHeader(res.headers, "x-total");
  let changed = 0;
  if (seenAt !== undefined) {
    const ch = await http.req<unknown[]>(path, {
      query: { page: 1, per_page: 100, updated_after: new Date(seenAt).toISOString(), order_by: "updated_at", sort: "desc", ...query },
    });
    const chItems = Array.isArray(ch.data) ? ch.data : [];
    const chTotal = intHeader(ch.headers, "x-total");
    changed = chTotal !== undefined ? chTotal : chItems.length;
  }
  return {
    total: total !== undefined ? total : items.length,
    changed,
    capped: total === undefined && items.length >= 100,
  };
}

function addTotals(a: GlTotal, b: GlTotal): GlTotal {
  return {
    total: a.total + b.total,
    changed: a.changed + b.changed,
    capped: a.capped || b.capped,
  };
}

/** Open count + changes since the seen mark; includes issues and merge requests (closed covered by updated_after). */
export async function counts(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  seenAt: number | undefined,
  http = httpFor(cfg),
): Promise<WICounts> {
  const proj = encodeURIComponent(scope.id);
  const issues = await glTotal(http, `/projects/${proj}/issues`, { state: "opened" }, seenAt);
  let mrs: GlTotal = { total: 0, changed: 0, capped: false };
  try {
    mrs = await glTotal(http, `/projects/${proj}/merge_requests`, { state: "opened" }, seenAt);
  } catch (e) {
    if ((e as { code?: string })?.code !== "not_found") throw e;
  }
  const sum = addTotals(issues, mrs);
  return {
    open: Math.min(sum.total, 999),
    changed: Math.min(sum.changed, 999),
    openCapped: sum.capped || sum.total > 999,
    changedCapped: sum.capped || sum.changed > 999,
  };
}

export async function listComments(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<ForgeComment[]> {
  const raw = await http.json<unknown>(`/projects/${encodeURIComponent(item.scope.id)}/issues/${encodeURIComponent(item.key)}/notes`, {
    query: { per_page: 100, sort: "asc", order_by: "created_at" },
  });
  return (Array.isArray(raw) ? raw : []).map((n) => {
    const o = n as Record<string, unknown>;
    const author = (o.author || {}) as Record<string, unknown>;
    return {
      id: String(o.id || ""),
      author: author.username ? String(author.username) : author.name ? String(author.name) : undefined,
      body: String(o.body || ""),
      createdAt: ts(o.created_at),
      updatedAt: ts(o.updated_at),
      top: o.system === true ? false : undefined,
    } satisfies ForgeComment;
  });
}

/* ───────────────────────────── work-item activity ───────────────────────────── */

/* ───────────────────────────── issue writes ───────────────────────────── */

function issueStateEvent(status: string): "close" | "reopen" {
  const v = status.trim().toLowerCase();
  if (["open", "opened", "reopen", "reopened"].includes(v)) return "reopen";
  if (["closed", "close", "done", "resolved", "completed"].includes(v)) return "close";
  throw new ForgeHttpError(`unsupported status "${status}": GitLab accepts open / closed`, { status: 400, code: "bad_request" });
}

async function assigneeIds(cfg: ProviderConfig, projectId: string, usernames: string[], http: Http): Promise<number[]> {
  const ids: number[] = [];
  for (const name of usernames) {
    const rows = await http.json<Array<Record<string, unknown>>>(`/users`, { query: { username: name } });
    const hit = (Array.isArray(rows) ? rows : []).find((u) => String(u.username || "").toLowerCase() === name.toLowerCase());
    if (!hit) throw new ForgeHttpError(`unknown GitLab user: ${name}`, { status: 400, code: "bad_request" });
    ids.push(Number(hit.id));
  }
  return ids;
}

async function milestoneIdOf(cfg: ProviderConfig, projectId: string, title: string, http: Http): Promise<number> {
  const rows = await http.json<Array<Record<string, unknown>>>(`/projects/${encodeURIComponent(projectId)}/milestones`, {
    query: { title, per_page: 100 },
  });
  const hit = (Array.isArray(rows) ? rows : []).find((m) => String(m.title || "").toLowerCase() === title.toLowerCase());
  if (!hit) throw new ForgeHttpError(`unknown milestone: ${title}`, { status: 400, code: "bad_request" });
  return Number(hit.id);
}

async function issueWriteBody(
  cfg: ProviderConfig,
  projectId: string,
  patch: { title?: string; description?: string; status?: string; labels?: string[]; assignees?: string[]; milestone?: string | null; forUpdate?: boolean },
  http: Http,
): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = {};
  if (patch.title !== undefined) body.title = patch.title;
  if (patch.description !== undefined) body.description = patch.description;
  if (patch.status !== undefined) {
    if (patch.forUpdate) body.state_event = issueStateEvent(patch.status);
    else if (issueStateEvent(patch.status) === "close") body.state_event = "close";
  }
  if (patch.labels !== undefined) body.labels = patch.labels.join(",");
  if (patch.assignees !== undefined) body.assignee_ids = await assigneeIds(cfg, projectId, patch.assignees, http);
  if (patch.milestone !== undefined) body.milestone_id = patch.milestone === null ? 0 : await milestoneIdOf(cfg, projectId, patch.milestone, http);
  return body;
}

export async function createWorkItem(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  input: WorkItemCreateInput,
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const title = input.title?.trim();
  if (!title) throw new ForgeHttpError("title is required", { status: 400, code: "bad_request" });
  const body = await issueWriteBody(cfg, scope.id, {
    title,
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.labels !== undefined ? { labels: input.labels } : {}),
    ...(input.assignees !== undefined ? { assignees: input.assignees } : {}),
    ...(input.milestone !== undefined ? { milestone: input.milestone } : {}),
  }, http);
  const raw = await http.json<Record<string, unknown>>(`/projects/${encodeURIComponent(scope.id)}/issues`, { method: "POST", body });
  return mapIssue(raw, scope);
}

export async function updateWorkItem(
  cfg: ProviderConfig,
  item: ForgeWorkItem,
  patch: WorkItemPatch,
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const body = await issueWriteBody(cfg, item.scope.id, { ...patch, forUpdate: true }, http);
  if (!Object.keys(body).length) throw new ForgeHttpError("nothing to update", { status: 400, code: "bad_request" });
  const raw = await http.json<Record<string, unknown>>(`/projects/${encodeURIComponent(item.scope.id)}/issues/${encodeURIComponent(item.key)}`, { method: "PUT", body });
  return mapIssue(raw, item.scope);
}

export async function addWorkItemComment(cfg: ProviderConfig, item: ForgeWorkItem, body: string, http = httpFor(cfg)): Promise<ForgeComment> {
  const text = body?.trim();
  if (!text) throw new ForgeHttpError("comment body is required", { status: 400, code: "bad_request" });
  const raw = await http.json<Record<string, unknown>>(`/projects/${encodeURIComponent(item.scope.id)}/issues/${encodeURIComponent(item.key)}/notes`, {
    method: "POST",
    body: { body: text },
  });
  const author = (raw.author || {}) as Record<string, unknown>;
  return { id: String(raw.id || ""), author: author.username ? String(author.username) : undefined, body: String(raw.body || text), createdAt: ts(raw.created_at) };
}

export async function deleteWorkItem(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<void> {
  await http.json<unknown>(`/projects/${encodeURIComponent(item.scope.id)}/issues/${encodeURIComponent(item.key)}`, { method: "DELETE" });
}

function plainText(value: unknown): string {
  return String(value || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 1000);
}

function systemAction(body: string): string {
  if (/\bclosed\b/i.test(body)) return "closed";
  if (/\breopened\b/i.test(body)) return "reopened";
  if (/\badded\b/i.test(body)) return "labeled";
  if (/\bremoved\b/i.test(body)) return "unlabeled";
  if (/\bassigned\b/i.test(body)) return "assigned";
  if (/\bchanged title\b/i.test(body)) return "renamed";
  return "updated";
}

export async function listActivities(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<ForgeActivity[]> {
  /* MRs and issues have separate note endpoints (same note shape). */
  const prefix = item.kind === "pr"
    ? `/projects/${encodeURIComponent(item.scope.id)}/merge_requests/${encodeURIComponent(item.key)}`
    : `/projects/${encodeURIComponent(item.scope.id)}/issues/${encodeURIComponent(item.key)}`;
  const raw = await http.json<unknown>(`${prefix}/notes`, { query: { per_page: 100, sort: "asc", order_by: "created_at" } });
  const notes = (Array.isArray(raw) ? raw : []) as Record<string, unknown>[];
  const rows: ForgeActivity[] = notes.map((n) => {
    const author = (n.author || {}) as Record<string, unknown>;
    const actor = String(author.username ?? author.name ?? "") || undefined;
    const created = ts(n.created_at);
    if (n.system !== true) {
      return {
        id: `note:${String(n.id || "")}`,
        kind: "comment",
        action: "commented",
        rawAction: "note",
        ...(actor ? { actor } : {}),
        ...(created !== undefined ? { createdAt: created } : {}),
        body: String(n.body || ""),
        bodyFormat: "text",
      } satisfies ForgeActivity;
    }
    const body = plainText(n.body);
    return {
      id: `note:${String(n.id || "")}`,
      kind: "event",
      action: systemAction(body),
      rawAction: "system",
      ...(actor ? { actor } : {}),
      ...(created !== undefined ? { createdAt: created } : {}),
      body,
      bodyFormat: "text",
    } satisfies ForgeActivity;
  });
  // Resource events live outside the notes API; losing them must not lose the conversation.
  const [labelResult, stateResult, milestoneResult, weightResult, iterationResult] = await Promise.allSettled([
    http.json<unknown>(`${prefix}/resource_label_events`, { query: { per_page: 100 } }),
    http.json<unknown>(`${prefix}/resource_state_events`, { query: { per_page: 100 } }),
    http.json<unknown>(`${prefix}/resource_milestone_events`, { query: { per_page: 100 } }),
    http.json<unknown>(`${prefix}/resource_weight_events`, { query: { per_page: 100 } }),
    http.json<unknown>(`${prefix}/resource_iteration_events`, { query: { per_page: 100 } }),
  ]);
  if (labelResult.status === "fulfilled" && Array.isArray(labelResult.value)) {
    for (const e of labelResult.value as Record<string, unknown>[]) {
      const user = (e.user || {}) as Record<string, unknown>;
      const label = (e.label || {}) as Record<string, unknown>;
      const created = ts(e.created_at);
      const fields: ForgeActivityField[] = [{ label: "label", newValue: String(label.name || "") }];
      rows.push({
        id: `label:${String(e.id || "")}`,
        kind: "event",
        action: e.action === "remove" ? "unlabeled" : "labeled",
        rawAction: String(e.action || "add"),
        ...(user.username ? { actor: String(user.username) } : {}),
        ...(created !== undefined ? { createdAt: created } : {}),
        fields,
      });
    }
  }
  if (stateResult.status === "fulfilled" && Array.isArray(stateResult.value)) {
    for (const e of stateResult.value as Record<string, unknown>[]) {
      const user = (e.user || {}) as Record<string, unknown>;
      const created = ts(e.created_at);
      rows.push({
        id: `state:${String(e.id || "")}`,
        kind: "event",
        action: String(e.state || "") === "closed" ? "closed" : "reopened",
        rawAction: String(e.state || ""),
        ...(user.username ? { actor: String(user.username) } : {}),
        ...(created !== undefined ? { createdAt: created } : {}),
        fields: [{ label: "status", newValue: String(e.state || "") }],
      });
    }
  }
  const resourceEvents: Array<[PromiseSettledResult<unknown>, string, string]> = [
    [milestoneResult, "milestone", "milestone"],
    [weightResult, "weight", "weight"],
    [iterationResult, "iteration", "iteration"],
  ];
  for (const [result, prefixId, label] of resourceEvents) {
    if (result.status !== "fulfilled" || !Array.isArray(result.value)) continue;
    for (const e of result.value as Record<string, unknown>[]) {
      const user = (e.user || {}) as Record<string, unknown>;
      const created = ts(e.created_at);
      const target = (e[label] || {}) as Record<string, unknown>;
      const value = target.title ?? target.name ?? e.weight ?? e.iteration_id ?? e.milestone_id ?? "";
      const fields: ForgeActivityField[] = value === "" ? [] : [{ label, newValue: String(value) }];
      rows.push({
        id: `${prefixId}:${String(e.id || "")}`,
        kind: "event",
        action: label === "milestone" ? "milestone" : "updated",
        rawAction: `resource_${prefixId}`,
        ...(user.username ? { actor: String(user.username) } : {}),
        ...(created !== undefined ? { createdAt: created } : {}),
        ...(fields.length ? { fields } : {}),
      });
    }
  }
  return rows;
}

/* ───────────────────────────── read-only browsing ───────────────────────────── */

export async function listTree(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  q: { ref?: string; path?: string },
  http = httpFor(cfg),
): Promise<import("../../server/contract.ts").ForgeTreeEntry[]> {
  const raw = await http.json<unknown>(`/projects/${encodeURIComponent(repo.id)}/repository/tree`, {
    query: {
      per_page: 100,
      ...(q.ref ? { ref: q.ref } : {}),
      ...(q.path ? { path: q.path } : {}),
    },
  });
  return (Array.isArray(raw) ? raw : []).map((x) => {
    const o = x as Record<string, unknown>;
    return {
      name: String(o.name || ""),
      path: String(o.path || ""),
      type: o.type === "tree" ? "dir" : "file",
      sha: o.id ? String(o.id) : undefined,
    } satisfies import("../../server/contract.ts").ForgeTreeEntry;
  });
}

export async function getFile(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  q: { ref?: string; path: string },
  http = httpFor(cfg),
): Promise<import("../../server/contract.ts").ForgeFileContent> {
  const data = await http.json<Record<string, unknown>>(`/projects/${encodeURIComponent(repo.id)}/repository/files/${encodeURIComponent(q.path)}`, {
    query: q.ref ? { ref: q.ref } : {},
  });
  return {
    content: String(data.content || "").replace(/\n/g, ""),
    encoding: String(data.encoding || "base64") === "base64" ? "base64" : "utf8",
    size: Number(data.size) || 0,
  };
}

export async function listCommits(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  q: { ref?: string; path?: string; page?: number; pageSize?: number },
  http = httpFor(cfg),
): Promise<Page<import("../../server/contract.ts").ForgeCommit>> {
  const page = Math.max(1, q.page || 1);
  const perPage = Math.min(100, Math.max(1, q.pageSize || 30));
  const raw = await http.json<unknown>(`/projects/${encodeURIComponent(repo.id)}/repository/commits`, {
    query: {
      page,
      per_page: perPage,
      ...(q.ref ? { ref_name: q.ref } : {}),
      ...(q.path ? { path: q.path } : {}),
    },
  });
  const items = (Array.isArray(raw) ? raw : []).map((x) => {
    const o = x as Record<string, unknown>;
    const sha = String(o.id || "");
    const message = String(o.message || "");
    return {
      sha,
      shortSha: String(o.short_id || sha.slice(0, 8)),
      title: String(o.title || message.split("\n")[0] || ""),
      message,
      author: o.author_name ? String(o.author_name) : undefined,
      date: o.authored_date ? String(o.authored_date) : undefined,
      parents: Array.isArray(o.parent_ids) ? o.parent_ids.map(String) : undefined,
    } satisfies import("../../server/contract.ts").ForgeCommit;
  });
  return { items, page, pageSize: perPage, hasMore: items.length === perPage };
}

export async function getCommit(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  q: { sha: string },
  http = httpFor(cfg),
): Promise<import("../../server/contract.ts").ForgeCommitDetail> {
  const base = `/projects/${encodeURIComponent(repo.id)}/repository/commits/${encodeURIComponent(q.sha)}`;
  const meta = await http.json<Record<string, unknown>>(base);
  const sha = String(meta.id || q.sha);
  const message = String(meta.message || "");
  let files: import("../../server/contract.ts").ForgeCommitFile[] = [];
  try {
    const diffs = await http.json<unknown>(`${base}/diff`);
    files = (Array.isArray(diffs) ? diffs : []).slice(0, 300).map((x) => {
      const d = x as Record<string, unknown>;
      const patch = String(d.diff || "");
      const additions = (patch.match(/^\+(?!\+\+)/gm) || []).length;
      const deletions = (patch.match(/^-(?!--)/gm) || []).length;
      const status = d.new_file ? "added" : d.deleted_file ? "deleted" : d.renamed_file ? "renamed" : "modified";
      return {
        path: String(d.new_path || d.old_path || ""),
        oldPath: d.old_path && d.old_path !== d.new_path ? String(d.old_path) : undefined,
        status: status as import("../../server/contract.ts").ForgeCommitFile["status"],
        additions,
        deletions,
        patch: patch ? (patch.length > 1_000_000 ? patch.slice(0, 1_000_000) + "\n… (truncated)" : patch) : undefined,
      } satisfies import("../../server/contract.ts").ForgeCommitFile;
    });
  } catch {
    /* diff unavailable */
  }
  return {
    sha,
    shortSha: String(meta.short_id || sha.slice(0, 8)),
    title: String(meta.title || message.split("\n")[0] || ""),
    message,
    author: meta.author_name ? String(meta.author_name) : undefined,
    date: meta.authored_date ? String(meta.authored_date) : undefined,
    stats: meta.stats && typeof meta.stats === "object"
      ? {
          additions: Number((meta.stats as Record<string, unknown>).additions) || 0,
          deletions: Number((meta.stats as Record<string, unknown>).deletions) || 0,
          total: Number((meta.stats as Record<string, unknown>).total) || 0,
        }
      : undefined,
    files,
  };
}

/* ───────────────────────────── merge requests ───────────────────────────── */

function repoScope(repo: ForgeRepo): ForgeWorkItemScope {
  return { kind: "repo", id: repo.path, label: repo.displayPath || repo.path };
}

function mapNote(n: unknown): ForgeComment {
  const o = (n || {}) as Record<string, unknown>;
  const author = (o.author || {}) as Record<string, unknown>;
  return {
    id: String(o.id || ""),
    author: author.username ? String(author.username) : author.name ? String(author.name) : undefined,
    body: String(o.body || ""),
    createdAt: ts(o.created_at),
    updatedAt: ts(o.updated_at),
    top: o.system === true ? false : undefined,
  } satisfies ForgeComment;
}

function mapMergeRequest(raw: Record<string, unknown>, scope: ForgeWorkItemScope): ForgeWorkItem {
  const item = mapIssue(raw, scope);
  const merged = String(raw.state || "") === "merged";
  const draft = raw.draft === true || raw.work_in_progress === true;
  const mergeStatus = String(raw.merge_status || raw.detailed_merge_status || "");
  return {
    ...item,
    type: "MR",
    kind: "pr",
    status: merged ? "merged" : item.status,
    state: merged ? "other" : item.state,
    pr: {
      sourceBranch: String(raw.source_branch || ""),
      targetBranch: String(raw.target_branch || ""),
      ...(draft ? { draft: true } : {}),
      ...(merged ? { merged: true } : {}),
      mergeable:
        mergeStatus === ""
          ? null
          : mergeStatus === "can_be_merged" || mergeStatus === "mergeable"
            ? true
            : mergeStatus === "cannot_be_merged" || mergeStatus === "conflict"
              ? false
              : null,
    },
  };
}

export async function listPullRequests(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  q: ForgePullRequestListQuery = {},
  http = httpFor(cfg),
): Promise<Page<ForgeWorkItem>> {
  const pageNo = q.page || 1;
  const perPage = Math.min(100, q.pageSize || 50);
  /* MR state=closed excludes merged: fetch all and filter locally for closed. */
  const state = q.state === "open" ? "opened" : "all";
  const res = await http.req<unknown>(`/projects/${encodeURIComponent(repo.path)}/merge_requests`, {
    query: {
      page: pageNo,
      per_page: perPage,
      state,
      order_by: "updated_at",
      sort: "desc",
      ...(q.keyword?.trim() ? { search: q.keyword.trim() } : {}),
      ...(q.author ? { author_username: q.author } : {}),
    },
  });
  let items = (Array.isArray(res.data) ? res.data : []).map((i) => mapMergeRequest(i as Record<string, unknown>, repoScope(repo)));
  if (q.state === "closed") items = items.filter((i) => i.state !== "open");
  else if (q.state === "open") items = items.filter((i) => i.state === "open");
  return pageOf(items, res.headers, pageNo, perPage);
}

export async function getPullRequest(cfg: ProviderConfig, repo: ForgeRepo, id: string, http = httpFor(cfg)): Promise<ForgeWorkItem> {
  const raw = await http.json<Record<string, unknown>>(`/projects/${encodeURIComponent(repo.path)}/merge_requests/${encodeURIComponent(id)}`);
  return mapMergeRequest(raw, repoScope(repo));
}

export async function pullRequestComments(cfg: ProviderConfig, repo: ForgeRepo, id: string, http = httpFor(cfg)): Promise<ForgeComment[]> {
  const raw = await http.json<unknown>(`/projects/${encodeURIComponent(repo.path)}/merge_requests/${encodeURIComponent(id)}/notes`, {
    query: { per_page: 100, sort: "asc", order_by: "created_at" },
  });
  return (Array.isArray(raw) ? raw : []).map(mapNote);
}

export async function addPullRequestComment(cfg: ProviderConfig, repo: ForgeRepo, id: string, body: string, http = httpFor(cfg)): Promise<ForgeComment> {
  const raw = await http.json<unknown>(`/projects/${encodeURIComponent(repo.path)}/merge_requests/${encodeURIComponent(id)}/notes`, {
    method: "POST",
    body: { body },
  });
  return mapNote(raw);
}

export async function setPullRequestState(cfg: ProviderConfig, repo: ForgeRepo, id: string, state: "open" | "closed", http = httpFor(cfg)): Promise<ForgeWorkItem> {
  const raw = await http.json<Record<string, unknown>>(`/projects/${encodeURIComponent(repo.path)}/merge_requests/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: { state_event: state === "closed" ? "close" : "reopen" },
  });
  return mapMergeRequest(raw, repoScope(repo));
}

export async function mergePullRequest(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  id: string,
  input: { mergeMethod?: "merge" | "squash" | "rebase" } = {},
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  /* GitLab has no merge_method: squash is a boolean, the rest comes from project settings. */
  await http.json<unknown>(`/projects/${encodeURIComponent(repo.path)}/merge_requests/${encodeURIComponent(id)}/merge`, {
    method: "PUT",
    body: input.mergeMethod === "squash" ? { squash: true } : {},
  });
  return getPullRequest(cfg, repo, id, http);
}

export async function createPullRequest(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  input: { sourceBranch: string; targetBranch: string; title: string; description?: string },
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const raw = await http.json<Record<string, unknown>>(`/projects/${encodeURIComponent(repo.path)}/merge_requests`, {
    method: "POST",
    body: { source_branch: input.sourceBranch, target_branch: input.targetBranch, title: input.title, ...(input.description ? { description: input.description } : {}) },
  });
  return mapMergeRequest(raw, repoScope(repo));
}
