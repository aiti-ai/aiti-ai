/**
 * GitHub adapter (read-only: repos / branches / issues / comments + clone URLs).
 */
import { createHttp, ForgeHttpError, intHeader, parseLinkLastPage, parseLinkNext } from "../../server/http.ts";
import {
  emptyPage,
  type ForgeAccount,
  type ForgeActivity,
  type ForgeActivityField,
  type ForgeBranch,
  type ForgeComment,
  type ForgeDiscussionCategory,
  type ForgeDiscussionListQuery,
  type ForgeNamespace,
  type ForgeProvider,
  type ForgePullRequestListQuery,
  type ForgeRepo,
  type ForgeWorkItem,
  type ForgeWorkItemScope,
  type Http,
  type Page,
  type ProviderConfig,
  type WICounts,
  type WorkItemCreateInput,
  type WorkItemFilter,
  type WorkItemPatch,
  DEFAULT_TEMPLATES,
} from "../../server/contract.ts";

export const DEFAULT_BASE_URL = "https://api.github.com";
export const ALLOWED_HOSTS = ["github.com", "api.github.com"];

/** GHES: a plain host gets /api/v3 appended (unless already present). */
export function apiBase(cfg: ProviderConfig): string {
  let base = (cfg.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
  if (!/\/api\/v3$/.test(base) && !/api\.github\.com$/.test(base)) base += "/api/v3";
  return base;
}

export function webBase(cfg: ProviderConfig): string {
  const base = apiBase(cfg);
  return base.replace(/\/api\/v3$/, "").replace(/^https:\/\/api\.github\.com$/, "https://github.com");
}

export function httpFor(cfg: ProviderConfig, fetchImpl?: typeof fetch): Http {
  return createHttp(apiBase(cfg), {
    headers: {
      ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}),
      "x-github-api-version": "2022-11-28",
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
  const next = parseLinkNext(headers.get("link"));
  return { items, page, pageSize, total, hasMore: !!next };
}

export async function getUser(cfg: ProviderConfig, http = httpFor(cfg)): Promise<ForgeAccount> {
  const u = await http.json<Record<string, unknown>>("/user");
  return {
    provider: "github",
    userId: String(u.id || ""),
    username: String(u.login || ""),
    displayName: String(u.name || u.login || ""),
    avatarUrl: u.avatar_url ? String(u.avatar_url) : undefined,
  };
}

function mapRepo(raw: Record<string, unknown>): ForgeRepo {
  return {
    id: String(raw.full_name || raw.name || ""),
    name: String(raw.name || ""),
    path: String(raw.full_name || ""),
    namespace: raw.owner && typeof raw.owner === "object" ? String((raw.owner as Record<string, unknown>).login || "") : undefined,
    description: raw.description ? String(raw.description) : undefined,
    defaultBranch: raw.default_branch ? String(raw.default_branch) : undefined,
    webUrl: raw.html_url ? String(raw.html_url) : undefined,
    cloneSsh: raw.ssh_url ? String(raw.ssh_url) : undefined,
    cloneHttp: raw.clone_url ? String(raw.clone_url) : undefined,
    archived: raw.archived === true,
    updatedAt: ts(raw.updated_at),
  };
}

export async function listNamespaces(cfg: ProviderConfig, page: { page?: number; pageSize?: number } = {}, http = httpFor(cfg)): Promise<Page<ForgeNamespace>> {
  const pageNo = page.page || 1;
  const perPage = page.pageSize || 50;
  const [me, orgs] = await Promise.all([
    http.json<Record<string, unknown>>("/user").catch(() => null),
    http.json<unknown>("/user/orgs", { query: { page: pageNo, per_page: perPage } }).catch(() => []),
  ]);
  const items: ForgeNamespace[] = [];
  if (me && me.login) items.push({ id: String(me.login), name: String(me.login), path: String(me.login), kind: "org" });
  for (const o of Array.isArray(orgs) ? (orgs as Array<Record<string, unknown>>) : []) {
    items.push({ id: String(o.login || o.id), name: String(o.login || ""), path: String(o.login || ""), kind: "org" });
  }
  return { items, page: pageNo, pageSize: perPage, hasMore: items.length === perPage };
}

export async function listRepos(
  cfg: ProviderConfig,
  namespace: string | undefined,
  page: { page?: number; pageSize?: number; q?: string } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeRepo>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(100, page.pageSize || 50);
  if (!namespace) {
    const res = await http.req<unknown>("/user/repos", {
      query: { page: pageNo, per_page: perPage, sort: "updated", affiliation: "owner,collaborator,organization_member" },
    });
    return toRepoPage(res, page, pageNo, perPage);
  }
  try {
    const res = await http.req<unknown>(`/orgs/${encodeURIComponent(namespace)}/repos`, {
      query: { page: pageNo, per_page: perPage, sort: "updated", type: "all" },
    });
    return toRepoPage(res, page, pageNo, perPage);
  } catch (e) {
    // a personal login is not an org: GitHub answers 404 — fall back to that user's repos
    if ((e as { code?: string })?.code !== "not_found") throw e;
  }
  const res = await http.req<unknown>(`/users/${encodeURIComponent(namespace)}/repos`, {
    query: { page: pageNo, per_page: perPage, sort: "updated", type: "owner" },
  });
  return toRepoPage(res, page, pageNo, perPage);
}

function toRepoPage(
  res: { data: unknown; headers: Headers },
  page: { q?: string },
  pageNo: number,
  perPage: number,
): Page<ForgeRepo> {
  const items = (Array.isArray(res.data) ? res.data : []).map((r) => mapRepo(r as Record<string, unknown>));
  const filtered = page.q ? items.filter((r) => `${r.path} ${r.description || ""}`.toLowerCase().includes(page.q!.toLowerCase())) : items;
  return pageOf(filtered, res.headers, pageNo, perPage);
}

export async function getRepo(cfg: ProviderConfig, id: string, http = httpFor(cfg)): Promise<ForgeRepo> {
  return mapRepo(await http.json<Record<string, unknown>>(`/repos/${id}`));
}

function asList(data: unknown): Record<string, unknown>[] {
  return Array.isArray(data) ? data as Record<string, unknown>[] : [];
}

/** Repositories starred by the user. */
export async function listStarred(cfg: ProviderConfig, page: { page?: number; pageSize?: number; q?: string } = {}, http = httpFor(cfg)): Promise<Page<ForgeRepo>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(100, page.pageSize || 50);
  const res = await http.req<unknown>("/user/starred", {
    query: { page: pageNo, per_page: perPage, sort: "updated" },
  });
  return toRepoPage(res, page, pageNo, perPage);
}

/** User's forked repositories (their own repos with fork: true). */
export async function listForks(cfg: ProviderConfig, page: { page?: number; pageSize?: number; q?: string } = {}, http = httpFor(cfg)): Promise<Page<ForgeRepo>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(100, page.pageSize || 50);
  const res = await http.req<unknown>("/user/repos", {
    query: { page: pageNo, per_page: perPage, sort: "updated", affiliation: "owner" },
  });
  const items = asList(res.data).filter((r) => r.fork === true).map((r) => mapRepo(r));
  const filtered = page.q ? items.filter((r) => `${r.path} ${r.description || ""}`.toLowerCase().includes(page.q!.toLowerCase())) : items;
  return pageOf(filtered, res.headers, pageNo, perPage);
}

/** Remote repository search across all namespaces (public repos included). */
export async function searchRepos(cfg: ProviderConfig, q: string, page: { page?: number; pageSize?: number } = {}, http = httpFor(cfg)): Promise<Page<ForgeRepo>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(50, page.pageSize || 30);
  const res = await http.req<Record<string, unknown>>("/search/repositories", {
    query: { q: q.trim(), page: pageNo, per_page: perPage, sort: "updated" },
  });
  const data = res.data || {};
  const items = (Array.isArray(data.items) ? data.items : []).map((r) => mapRepo(r as Record<string, unknown>));
  const total = Number(data.total_count || 0);
  return { items, page: pageNo, pageSize: perPage, total, hasMore: pageNo * perPage < total };
}

export async function listBranches(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  page: { page?: number; pageSize?: number; q?: string } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeBranch>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(100, page.pageSize || 50);
  const res = await http.req<unknown>(`/repos/${repo.path}/branches`, { query: { page: pageNo, per_page: perPage } });
  let items = (Array.isArray(res.data) ? res.data : []).map((b) => {
    const raw = b as Record<string, unknown>;
    const commit = (raw.commit || {}) as Record<string, unknown>;
    return {
      name: String(raw.name || ""),
      default: String(raw.name || "") === String(repo.defaultBranch || ""),
      protected: raw.protected === true,
      commit: commit.sha
        ? { id: String(commit.sha), shortId: String(commit.sha).slice(0, 7), title: commit.message ? String(commit.message).split("\n")[0] : undefined }
        : undefined,
    } satisfies ForgeBranch;
  });
  if (page.q) {
    const q = page.q.toLowerCase();
    items = items.filter((b) => b.name.toLowerCase().includes(q));
  }
  return pageOf(items, res.headers, pageNo, perPage);
}

function splitRepo(path: string): { owner: string; repo: string } {
  const [owner, repo] = String(path || "").split("/");
  return { owner: owner || "", repo: repo || "" };
}

function mapIssue(raw: Record<string, unknown>, scope: ForgeWorkItemScope): ForgeWorkItem {
  const state = String(raw.state || "open");
  const user = (raw.user || {}) as Record<string, unknown>;
  const assignee = (raw.assignee || {}) as Record<string, unknown>;
  const labels = Array.isArray(raw.labels) ? (raw.labels as Array<Record<string, unknown>>) : [];
  /* get/comments key on the issue number, not the internal id — use it as id too. */
  const number = Number(raw.number || 0);
  /* The issues API mixes PRs in; keep them and tag the kind (detail goes to getPullRequest). */
  const prMeta = raw.pull_request && typeof raw.pull_request === "object" ? (raw.pull_request as Record<string, unknown>) : null;
  return {
    id: String(number || raw.id || ""),
    key: String(number),
    number,
    title: String(raw.title || ""),
    type: prMeta ? "PR" : "Issue",
    ...(prMeta ? { kind: "pr" as const, pr: { sourceBranch: "", targetBranch: "", ...(prMeta.merged_at ? { merged: true } : {}) } } : {}),
    status: state,
    state: state === "closed" ? "closed" : "open",
    assignee: assignee.login ? String(assignee.login) : undefined,
    creator: user.login ? String(user.login) : undefined,
    tags: labels.map((l) => String(l.name || "")).filter(Boolean),
    description: raw.body ? String(raw.body) : undefined,
    descriptionFormat: "markdown" as const,
    createdAt: ts(raw.created_at),
    updatedAt: ts(raw.updated_at),
    webUrl: raw.html_url ? String(raw.html_url) : undefined,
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
  const { owner, repo } = splitRepo(scope.id);
  const pageNo = page.page || 1;
  const perPage = Math.min(100, page.pageSize || 50);
  const state = filter.states?.[0] || (filter.excludeTerminal ? "open" : "all");
  const query: Record<string, string | number> = { page: pageNo, per_page: perPage, state };
  if (filter.labels?.length) query.labels = filter.labels.join(",");
  if (filter.assignee) query.assignee = filter.assignee;

  if (filter.keyword?.trim()) {
    const q = `repo:${owner}/${repo} ${filter.keyword.trim()}`;
    const res = await http.req<unknown>("/search/issues", { query: { q, page: pageNo, per_page: perPage } });
    const data = (res.data || {}) as Record<string, unknown>;
    const items = (Array.isArray(data.items) ? data.items : []).map((i) => mapIssue(i as Record<string, unknown>, scope));
    return { items, page: pageNo, pageSize: perPage, total: Number(data.total_count || 0), hasMore: items.length === perPage };
  }

  const res = await http.req<unknown>(`/repos/${owner}/${repo}/issues`, { query });
  const items = (Array.isArray(res.data) ? res.data : []).map((i) => mapIssue(i as Record<string, unknown>, scope));
  return pageOf(items, res.headers, pageNo, perPage);
}

/**
 * Provider-level global search: /search/issues spans every repo the token can
 * see, and each result's repository_url maps back to its repo scope.
 */
export async function searchGlobal(
  cfg: ProviderConfig,
  q: { keyword: string; limit: number },
  http = httpFor(cfg),
): Promise<Array<{ item: ForgeWorkItem; scope: ForgeWorkItemScope }>> {
  const keyword = q.keyword.trim();
  if (!keyword) return [];
  const perPage = Math.min(100, Math.max(1, q.limit));
  const res = await http.req<unknown>("/search/issues", { query: { q: keyword, per_page: perPage, sort: "updated" } });
  const data = (res.data || {}) as Record<string, unknown>;
  const out: Array<{ item: ForgeWorkItem; scope: ForgeWorkItemScope }> = [];
  for (const raw of Array.isArray(data.items) ? data.items : []) {
    const row = raw as Record<string, unknown>;
    const repo = String(row.repository_url || "").replace(/^.*\/repos\//, "");
    if (!repo) continue;
    const scope: ForgeWorkItemScope = { kind: "repo", id: repo, label: repo };
    out.push({ item: mapIssue(row, scope), scope });
  }
  return out;
}

export async function getWorkItem(cfg: ProviderConfig, scope: ForgeWorkItemScope, id: string, http = httpFor(cfg)): Promise<ForgeWorkItem> {
  const { owner, repo } = splitRepo(scope.id);
  const raw = await http.json<Record<string, unknown>>(`/repos/${owner}/${repo}/issues/${encodeURIComponent(id)}`);
  return mapIssue(raw, scope);
}

const COUNTS_MAX_PAGES = 10;
const COUNTS_CAP = 999;
const DISCUSSIONS_MAX_PAGES = 3;

interface PageSum {
  total: number;
  changed: number;
  capped: boolean;
}

/** Sum records over pages; stop on a short *raw* page (lists mix in PRs, so filtered length is not a page-end signal). */
async function sumPages(
  http: Http,
  path: string,
  query: Record<string, string | number>,
  seenAt: number | undefined,
  maxPages = COUNTS_MAX_PAGES,
): Promise<PageSum> {
  let total = 0;
  let changed = 0;
  let capped = false;
  for (let page = 1; page <= maxPages; page++) {
    const res = await http.req<unknown[]>(path, { query: { ...query, page, per_page: 100 } });
    const raw = Array.isArray(res.data) ? res.data as Record<string, unknown>[] : [];
    for (const item of raw) {
      total++;
      if (seenAt !== undefined && (ts(item.updated_at) ?? 0) > seenAt) changed++;
    }
    if (total >= COUNTS_CAP) { capped = true; break; }
    if (raw.length < 100) break;
    if (page === maxPages) capped = true;
  }
  return { total: Math.min(total, COUNTS_CAP), changed: Math.min(changed, COUNTS_CAP), capped };
}

/** GitHub Discussions via REST (issues/PR endpoint does not include them). 404 on old hosts → treated as none. */
async function discussionsSum(
  http: Http,
  owner: string,
  repo: string,
  seenAt: number | undefined,
): Promise<PageSum> {
  const empty: PageSum = { total: 0, changed: 0, capped: false };
  let total = 0;
  let changed = 0;
  let capped = false;
  for (let page = 1; page <= DISCUSSIONS_MAX_PAGES; page++) {
    let res;
    try {
      res = await http.req<unknown[]>(`/repos/${owner}/${repo}/discussions`, {
        query: { page, per_page: 100, state: "open" },
      });
    } catch (e) {
      const code = (e as { code?: string })?.code;
      /* discussions disabled (410) / endpoint missing (404) / bad params → treat as none;
         auth / network / rate-limit / server errors still surface for retry */
      if (code && code !== "auth" && code !== "network" && code !== "rate_limited" && code !== "server") return empty;
      throw e;
    }
    const raw = Array.isArray(res.data) ? res.data as Record<string, unknown>[] : [];
    for (const item of raw) {
      total++;
      if (seenAt !== undefined && (ts(item.updated_at) ?? 0) > seenAt) changed++;
    }
    if (total >= COUNTS_CAP) { capped = true; break; }
    if (raw.length < 100) break;
    if (page === DISCUSSIONS_MAX_PAGES) capped = true;
  }
  return { total, changed, capped };
}

function add(a: PageSum, b: PageSum): PageSum {
  const total = Math.min(a.total + b.total, COUNTS_CAP);
  const changed = Math.min(a.changed + b.changed, COUNTS_CAP);
  return { total, changed, capped: a.capped || b.capped || a.total + b.total > COUNTS_CAP || a.changed + b.changed > COUNTS_CAP };
}

/** Open count + changes since the seen mark; includes issues, PRs and discussions (closed covered by `since` on issues/PRs). */
export async function counts(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  seenAt: number | undefined,
  http = httpFor(cfg),
): Promise<WICounts> {
  const { owner, repo } = splitRepo(scope.id);
  const base = `/repos/${owner}/${repo}/issues`;
  const issuePrOpen = await sumPages(http, base, { state: "open" }, undefined);
  const issuePrChanged = seenAt !== undefined
    ? await sumPages(http, base, { state: "all", since: new Date(seenAt).toISOString() }, seenAt)
    : null;
  const disc = await discussionsSum(http, owner, repo, seenAt);
  const open = add(issuePrOpen, disc);
  const changed = issuePrChanged
    ? add(issuePrChanged, disc)
    : { total: open.total, changed: open.total, capped: open.capped };
  return {
    open: open.total,
    changed: changed.total,
    openCapped: open.capped,
    changedCapped: changed.capped,
  };
}

function mapComment(c: unknown): ForgeComment {
  const o = (c || {}) as Record<string, unknown>;
  const user = (o.user || {}) as Record<string, unknown>;
  return {
    id: String(o.id || ""),
    author: user.login ? String(user.login) : undefined,
    body: String(o.body || ""),
    createdAt: ts(o.created_at),
    updatedAt: ts(o.updated_at),
  };
}

export async function listComments(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<ForgeComment[]> {
  const { owner, repo } = splitRepo(item.scope.id);
  const raw = await http.json<unknown>(`/repos/${owner}/${repo}/issues/${encodeURIComponent(item.key)}/comments`, {
    query: { per_page: 100 },
  });
  return (Array.isArray(raw) ? raw : []).map(mapComment);
}

/* ───────────────────────────── issue writes ───────────────────────────── */

function issueState(status: string): "open" | "closed" {
  const v = status.trim().toLowerCase();
  if (["open", "opened", "reopen", "reopened"].includes(v)) return "open";
  if (["closed", "close", "done", "resolved", "completed"].includes(v)) return "closed";
  throw new ForgeHttpError(`unsupported status "${status}": GitHub accepts open / closed`, { status: 400, code: "bad_request" });
}

async function milestoneNumber(owner: string, repo: string, title: string, http: Http): Promise<number> {
  const rows = await http.json<Array<Record<string, unknown>>>(`/repos/${owner}/${repo}/milestones`, {
    query: { state: "all", per_page: 100 },
  });
  const hit = (Array.isArray(rows) ? rows : []).find((m) => String(m.title || "").toLowerCase() === title.toLowerCase());
  if (!hit) throw new ForgeHttpError(`unknown milestone: ${title}`, { status: 400, code: "bad_request" });
  return Number(hit.number);
}

async function issueWriteBody(
  owner: string,
  repo: string,
  patch: { title?: string; description?: string; status?: string; labels?: string[]; assignees?: string[]; milestone?: string | null },
  http: Http,
): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = {};
  if (patch.title !== undefined) body.title = patch.title;
  if (patch.description !== undefined) body.body = patch.description;
  if (patch.status !== undefined) body.state = issueState(patch.status);
  if (patch.labels !== undefined) body.labels = patch.labels;
  if (patch.assignees !== undefined) body.assignees = patch.assignees;
  if (patch.milestone !== undefined) body.milestone = patch.milestone === null ? null : await milestoneNumber(owner, repo, patch.milestone, http);
  return body;
}

export async function createWorkItem(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  input: WorkItemCreateInput,
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const { owner, repo } = splitRepo(scope.id);
  const title = input.title?.trim();
  if (!title) throw new ForgeHttpError("title is required", { status: 400, code: "bad_request" });
  const body = await issueWriteBody(owner, repo, {
    title,
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.labels !== undefined ? { labels: input.labels } : {}),
    ...(input.assignees !== undefined ? { assignees: input.assignees } : {}),
    ...(input.milestone !== undefined ? { milestone: input.milestone } : {}),
  }, http);
  const raw = await http.json<Record<string, unknown>>(`/repos/${owner}/${repo}/issues`, { method: "POST", body });
  return mapIssue(raw, scope);
}

export async function updateWorkItem(
  cfg: ProviderConfig,
  item: ForgeWorkItem,
  patch: WorkItemPatch,
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const { owner, repo } = splitRepo(item.scope.id);
  const body = await issueWriteBody(owner, repo, patch, http);
  if (!Object.keys(body).length) throw new ForgeHttpError("nothing to update", { status: 400, code: "bad_request" });
  const raw = await http.json<Record<string, unknown>>(`/repos/${owner}/${repo}/issues/${encodeURIComponent(item.key)}`, { method: "PATCH", body });
  return mapIssue(raw, item.scope);
}

export async function addWorkItemComment(cfg: ProviderConfig, item: ForgeWorkItem, body: string, http = httpFor(cfg)): Promise<ForgeComment> {
  const text = body?.trim();
  if (!text) throw new ForgeHttpError("comment body is required", { status: 400, code: "bad_request" });
  const { owner, repo } = splitRepo(item.scope.id);
  const raw = await http.json<unknown>(`/repos/${owner}/${repo}/issues/${encodeURIComponent(item.key)}/comments`, {
    method: "POST",
    body: { body: text },
  });
  return mapComment(raw);
}

/* ───────────────────────────── work-item activity ───────────────────────────── */

const TIMELINE_EVENTS = new Set([
  "assigned", "unassigned", "labeled", "unlabeled", "closed", "reopened",
  "renamed", "referenced", "committed", "commented", "subscribed", "other",
]);

function timelineFields(o: Record<string, unknown>): ForgeActivityField[] {
  const fields: ForgeActivityField[] = [];
  const label = (o.label || {}) as Record<string, unknown>;
  if (label.name) fields.push({ label: "label", newValue: String(label.name) });
  const rename = (o.rename || {}) as Record<string, unknown>;
  if (rename.from || rename.to) {
    fields.push({ label: "title", ...(rename.from ? { oldValue: String(rename.from) } : {}), ...(rename.to ? { newValue: String(rename.to) } : {}) });
  }
  if (o.commit_id) fields.push({ label: "commit", newValue: String(o.commit_id).slice(0, 12) });
  if (o.assignee && typeof o.assignee === "object") {
    fields.push({ label: "assignee", newValue: String((o.assignee as Record<string, unknown>).login || "") });
  }
  return fields;
}

export async function listActivities(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<ForgeActivity[]> {
  const { owner, repo } = splitRepo(item.scope.id);
  const rows: Record<string, unknown>[] = [];
  for (let page = 1; page <= 2; page++) {
    const res = await http.req<unknown>(`/repos/${owner}/${repo}/issues/${encodeURIComponent(item.key)}/timeline`, {
      query: { per_page: 100, page },
    });
    if (Array.isArray(res.data)) rows.push(...(res.data as Record<string, unknown>[]));
    if (!parseLinkNext(res.headers.get("link"))) break;
  }
  return rows.map((o) => {
    const event = String(o.event || "");
    const isComment = event === "commented" || (!event && typeof o.body === "string");
    const user = (o.user || o.actor || {}) as Record<string, unknown>;
    const created = ts(String(o.created_at || ""));
    if (isComment) {
      return {
        id: `comment:${String(o.id || "")}`,
        kind: "comment",
        action: "commented",
        rawAction: event || "comment",
        ...(user.login ? { actor: String(user.login) } : {}),
        ...(created !== undefined ? { createdAt: created } : {}),
        body: String(o.body || ""),
        bodyFormat: "markdown",
        ...(o.html_url ? { webUrl: String(o.html_url) } : {}),
      } satisfies ForgeActivity;
    }
    const fields = timelineFields(o);
    return {
      id: `event:${String(o.id || "")}`,
      kind: "event",
      action: TIMELINE_EVENTS.has(event) ? event : "other",
      rawAction: event || "unknown",
      ...(user.login ? { actor: String(user.login) } : {}),
      ...(created !== undefined ? { createdAt: created } : {}),
      ...(fields.length ? { fields } : {}),
      ...(o.html_url ? { webUrl: String(o.html_url) } : {}),
    } satisfies ForgeActivity;
  });
}

/* ───────────────────────────── read-only browsing ───────────────────────────── */

function encPath(path: string): string {
  return String(path || "").split("/").filter(Boolean).map(encodeURIComponent).join("/");
}

export async function listTree(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  q: { ref?: string; path?: string },
  http = httpFor(cfg),
): Promise<import("../../server/contract.ts").ForgeTreeEntry[]> {
  const p = encPath(q.path || "");
  const data = await http.json<unknown>(`/repos/${repo.path}/contents${p ? "/" + p : ""}`, {
    query: q.ref ? { ref: q.ref } : {},
  });
  const arr = Array.isArray(data) ? data : [data];
  return (arr as Array<Record<string, unknown>>).map((x) => ({
    name: String(x.name || ""),
    path: String(x.path || ""),
    type: x.type === "dir" ? "dir" : x.type === "submodule" ? "submodule" : "file",
    size: x.size !== undefined ? Number(x.size) || undefined : undefined,
    sha: x.sha ? String(x.sha) : undefined,
  }));
}

export async function getFile(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  q: { ref?: string; path: string },
  http = httpFor(cfg),
): Promise<import("../../server/contract.ts").ForgeFileContent> {
  const data = await http.json<Record<string, unknown>>(`/repos/${repo.path}/contents/${encPath(q.path)}`, {
    query: q.ref ? { ref: q.ref } : {},
  });
  const content = String(data.content || "").replace(/\n/g, "");
  const size = Number(data.size) || 0;
  if (!content && size > 0) throw new Error("File too large (GitHub contents API 1MB limit) — download or clone the repo to view");
  return { content, encoding: "base64", size };
}

export async function listCommits(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  q: { ref?: string; path?: string; page?: number; pageSize?: number },
  http = httpFor(cfg),
): Promise<Page<import("../../server/contract.ts").ForgeCommit>> {
  const page = Math.max(1, q.page || 1);
  const perPage = Math.min(100, Math.max(1, q.pageSize || 30));
  const raw = await http.json<unknown>(`/repos/${repo.path}/commits`, {
    query: {
      page,
      per_page: perPage,
      ...(q.ref ? { sha: q.ref } : {}),
      ...(q.path ? { path: q.path } : {}),
    },
  });
  const items = (Array.isArray(raw) ? raw : []).map((x) => {
    const c = (x as Record<string, unknown>).commit as Record<string, unknown> | undefined;
    const a = c && (c.author as Record<string, unknown> | undefined);
    const sha = String((x as Record<string, unknown>).sha || "");
    const message = String(c?.message || "");
    return {
      sha,
      shortSha: sha.slice(0, 7),
      title: message.split("\n")[0] || "",
      message,
      author: a?.name ? String(a.name) : undefined,
      date: a?.date ? String(a.date) : undefined,
      parents: Array.isArray((x as Record<string, unknown>).parents) ? ((x as Record<string, unknown>).parents as Array<Record<string, unknown>>).map((p) => String(p.sha || "")) : undefined,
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
  const raw = await http.json<Record<string, unknown>>(`/repos/${repo.path}/commits/${encodeURIComponent(q.sha)}`);
  const c = (raw.commit || {}) as Record<string, unknown>;
  const a = (c.author || {}) as Record<string, unknown>;
  const sha = String(raw.sha || q.sha);
  const message = String(c.message || "");
  const files = (Array.isArray(raw.files) ? (raw.files as Array<Record<string, unknown>>) : []).slice(0, 300).map((f) => {
    const patch = String(f.patch || "");
    return {
      path: String(f.filename || ""),
      oldPath: f.previous_filename ? String(f.previous_filename) : undefined,
      status: (String(f.status || "modified") as import("../../server/contract.ts").ForgeCommitFile["status"]),
      additions: Number(f.additions) || 0,
      deletions: Number(f.deletions) || 0,
      patch: patch ? (patch.length > 1_000_000 ? patch.slice(0, 1_000_000) + "\n… (truncated)" : patch) : undefined,
      binary: !patch && Number(f.additions) === 0 && Number(f.deletions) === 0 ? undefined : undefined,
    } satisfies import("../../server/contract.ts").ForgeCommitFile;
  });
  return {
    sha,
    shortSha: sha.slice(0, 7),
    title: message.split("\n")[0] || "",
    message,
    author: a.name ? String(a.name) : undefined,
    date: a.date ? String(a.date) : undefined,
    stats: raw.stats && typeof raw.stats === "object"
      ? {
          additions: Number((raw.stats as Record<string, unknown>).additions) || 0,
          deletions: Number((raw.stats as Record<string, unknown>).deletions) || 0,
          total: Number((raw.stats as Record<string, unknown>).total) || 0,
        }
      : undefined,
    files,
  };
}

/* ───────────────────────────── pull requests ───────────────────────────── */

function repoScope(repo: ForgeRepo): ForgeWorkItemScope {
  return { kind: "repo", id: repo.path, label: repo.displayPath || repo.path };
}

function mapPullRequest(raw: Record<string, unknown>, scope: ForgeWorkItemScope): ForgeWorkItem {
  const number = Number(raw.number || 0);
  const state = String(raw.state || "open");
  const merged = raw.merged_at != null || raw.merged === true;
  const user = (raw.user || {}) as Record<string, unknown>;
  const assignee = (raw.assignee || {}) as Record<string, unknown>;
  const labels = Array.isArray(raw.labels) ? (raw.labels as Array<Record<string, unknown>>) : [];
  const head = (raw.head || {}) as Record<string, unknown>;
  const base = (raw.base || {}) as Record<string, unknown>;
  const pr: NonNullable<ForgeWorkItem["pr"]> = {
    sourceBranch: String(head.ref || ""),
    targetBranch: String(base.ref || ""),
    ...(raw.draft === true ? { draft: true } : {}),
    ...(merged ? { merged: true } : {}),
    mergeable: raw.mergeable === null || raw.mergeable === undefined ? null : raw.mergeable === true,
    ...(typeof raw.additions === "number" ? { additions: raw.additions } : {}),
    ...(typeof raw.deletions === "number" ? { deletions: raw.deletions } : {}),
    ...(typeof raw.changed_files === "number" ? { changedFiles: raw.changed_files } : {}),
    ...(typeof raw.commits === "number" ? { commitCount: raw.commits } : {}),
  };
  return {
    id: String(number || raw.id || ""),
    key: String(number),
    number,
    title: String(raw.title || ""),
    type: "PR",
    status: merged ? "merged" : state,
    state: merged ? "other" : state === "closed" ? "closed" : "open",
    kind: "pr",
    pr,
    assignee: assignee.login ? String(assignee.login) : undefined,
    creator: user.login ? String(user.login) : undefined,
    tags: labels.map((l) => String(l.name || "")).filter(Boolean),
    description: raw.body ? String(raw.body) : undefined,
    descriptionFormat: "markdown",
    createdAt: ts(raw.created_at),
    updatedAt: ts(raw.updated_at),
    webUrl: raw.html_url ? String(raw.html_url) : undefined,
    scope,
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
  const state = q.state === "open" || q.state === "closed" ? q.state : "all";
  const scope = repoScope(repo);
  /* pulls has no keyword/author filter; search covers both (issue view: no branch fields). */
  if (q.keyword?.trim() || q.author) {
    const parts = [`repo:${repo.path}`, "is:pr"];
    if (state !== "all") parts.push(`state:${state}`);
    if (q.keyword?.trim()) parts.push(q.keyword.trim());
    if (q.author) parts.push(`author:${q.author}`);
    const res = await http.req<unknown>("/search/issues", { query: { q: parts.join(" "), page: pageNo, per_page: perPage } });
    const data = (res.data || {}) as Record<string, unknown>;
    const items = (Array.isArray(data.items) ? data.items : []).map((i) => mapIssue(i as Record<string, unknown>, scope));
    return { items, page: pageNo, pageSize: perPage, total: Number(data.total_count || 0), hasMore: items.length === perPage };
  }
  const res = await http.req<unknown>(`/repos/${repo.path}/pulls`, { query: { page: pageNo, per_page: perPage, state } });
  const items = (Array.isArray(res.data) ? res.data : []).map((i) => mapPullRequest(i as Record<string, unknown>, scope));
  return pageOf(items, res.headers, pageNo, perPage);
}

export async function getPullRequest(cfg: ProviderConfig, repo: ForgeRepo, id: string, http = httpFor(cfg)): Promise<ForgeWorkItem> {
  const raw = await http.json<Record<string, unknown>>(`/repos/${repo.path}/pulls/${encodeURIComponent(id)}`);
  return mapPullRequest(raw, repoScope(repo));
}

export async function pullRequestComments(cfg: ProviderConfig, repo: ForgeRepo, id: string, http = httpFor(cfg)): Promise<ForgeComment[]> {
  const raw = await http.json<unknown>(`/repos/${repo.path}/issues/${encodeURIComponent(id)}/comments`, { query: { per_page: 100 } });
  return (Array.isArray(raw) ? raw : []).map(mapComment);
}

export async function addPullRequestComment(cfg: ProviderConfig, repo: ForgeRepo, id: string, body: string, http = httpFor(cfg)): Promise<ForgeComment> {
  const raw = await http.json<unknown>(`/repos/${repo.path}/issues/${encodeURIComponent(id)}/comments`, {
    method: "POST",
    body: { body },
  });
  return mapComment(raw);
}

export async function setPullRequestState(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  id: string,
  state: "open" | "closed",
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const raw = await http.json<Record<string, unknown>>(`/repos/${repo.path}/pulls/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: { state },
  });
  return mapPullRequest(raw, repoScope(repo));
}

export async function mergePullRequest(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  id: string,
  input: { mergeMethod?: "merge" | "squash" | "rebase" } = {},
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  await http.json<unknown>(`/repos/${repo.path}/pulls/${encodeURIComponent(id)}/merge`, {
    method: "PUT",
    body: { ...(input.mergeMethod ? { merge_method: input.mergeMethod } : {}) },
  });
  return getPullRequest(cfg, repo, id, http);
}

export async function createPullRequest(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  input: { sourceBranch: string; targetBranch: string; title: string; description?: string },
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const raw = await http.json<Record<string, unknown>>(`/repos/${repo.path}/pulls`, {
    method: "POST",
    body: { head: input.sourceBranch, base: input.targetBranch, title: input.title, ...(input.description ? { body: input.description } : {}) },
  });
  return mapPullRequest(raw, repoScope(repo));
}

/* ───────────────────────────── discussions (GitHub) ───────────────────────────── */

function mapDiscussion(raw: Record<string, unknown>, scope: ForgeWorkItemScope): ForgeWorkItem {
  const number = Number(raw.number || 0);
  const user = (raw.user || {}) as Record<string, unknown>;
  const category = (raw.category || {}) as Record<string, unknown>;
  const extraFields: Array<{ label: string; value: string }> = [];
  if (category.name) extraFields.push({ label: "category", value: String(category.name) });
  if (raw.answer_chosen_at) extraFields.push({ label: "answered", value: "yes" });
  return {
    id: String(number || raw.id || ""),
    key: String(number),
    number,
    title: String(raw.title || ""),
    type: "Discussion",
    status: "open",
    state: "open",
    kind: "discussion",
    creator: user.login ? String(user.login) : undefined,
    tags: category.name ? [String(category.name)] : [],
    description: raw.body ? String(raw.body) : undefined,
    descriptionFormat: "markdown",
    createdAt: ts(raw.created_at),
    updatedAt: ts(raw.updated_at),
    webUrl: raw.html_url ? String(raw.html_url) : undefined,
    scope,
    ...(extraFields.length ? { extraFields } : {}),
  };
}

/** Discussions disabled (410) / endpoint missing (404) → empty page; auth/network/rate-limit/server errors surface. */
function discussionsDisabled(e: unknown): boolean {
  const code = (e as { code?: string })?.code;
  return !!code && code !== "auth" && code !== "network" && code !== "rate_limited" && code !== "server";
}

export async function listDiscussions(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  q: ForgeDiscussionListQuery = {},
  http = httpFor(cfg),
): Promise<Page<ForgeWorkItem>> {
  const pageNo = q.page || 1;
  const perPage = Math.min(100, q.pageSize || 50);
  let res;
  try {
    res = await http.req<unknown>(`/repos/${repo.path}/discussions`, { query: { page: pageNo, per_page: perPage } });
  } catch (e) {
    if (discussionsDisabled(e)) return emptyPage(pageNo, perPage);
    throw e;
  }
  const scope = repoScope(repo);
  let items = (Array.isArray(res.data) ? res.data : []).map((i) => mapDiscussion(i as Record<string, unknown>, scope));
  /* REST has no server-side category/keyword filter: apply within the page (documented approximation). */
  if (q.category) items = items.filter((i) => i.tags.includes(q.category!));
  if (q.keyword?.trim()) {
    const kw = q.keyword.toLowerCase();
    items = items.filter((i) => `${i.title} ${i.description || ""}`.toLowerCase().includes(kw));
  }
  return pageOf(items, res.headers, pageNo, perPage);
}

export async function getDiscussion(cfg: ProviderConfig, repo: ForgeRepo, id: string, http = httpFor(cfg)): Promise<ForgeWorkItem> {
  const raw = await http.json<Record<string, unknown>>(`/repos/${repo.path}/discussions/${encodeURIComponent(id)}`);
  return mapDiscussion(raw, repoScope(repo));
}

export async function discussionComments(cfg: ProviderConfig, repo: ForgeRepo, id: string, http = httpFor(cfg)): Promise<ForgeComment[]> {
  const raw = await http.json<unknown>(`/repos/${repo.path}/discussions/${encodeURIComponent(id)}/comments`, { query: { per_page: 100 } });
  const out: ForgeComment[] = [];
  for (const c of Array.isArray(raw) ? raw : []) {
    const o = (c || {}) as Record<string, unknown>;
    out.push(mapComment(o));
    for (const r of Array.isArray(o.replies) ? (o.replies as unknown[]) : []) out.push(mapComment(r));
  }
  return out;
}

/** GraphQL endpoint: api.github.com/graphql; GHES lives at <host>/api/graphql (not /api/v3/graphql). */
function graphqlUrl(cfg: ProviderConfig): string {
  const base = apiBase(cfg);
  return /\/api\/v3$/.test(base) ? base.replace(/\/api\/v3$/, "/api/graphql") : `${base}/graphql`;
}

async function gql<T>(http: Http, cfg: ProviderConfig, query: string, variables: Record<string, unknown>): Promise<T> {
  const res = await http.json<{ data?: T; errors?: Array<{ message?: string }> }>(graphqlUrl(cfg), {
    method: "POST",
    body: { query, variables },
  });
  if (res?.errors?.length) throw new Error(`GitHub GraphQL: ${res.errors.map((e) => e.message || "error").join("; ")}`);
  if (!res?.data) throw new Error("GitHub GraphQL: empty response");
  return res.data;
}

async function discussionNodeId(http: Http, repo: ForgeRepo, id: string): Promise<string> {
  const raw = await http.json<Record<string, unknown>>(`/repos/${repo.path}/discussions/${encodeURIComponent(id)}`);
  const nodeId = String(raw.node_id || "");
  if (!nodeId) throw new Error(`discussion #${id} has no node id`);
  return nodeId;
}

export async function addDiscussionComment(cfg: ProviderConfig, repo: ForgeRepo, id: string, body: string, http = httpFor(cfg)): Promise<ForgeComment> {
  const discussionId = await discussionNodeId(http, repo, id);
  const data = await gql<{ addDiscussionComment?: { comment?: Record<string, unknown> } }>(
    http,
    cfg,
    `mutation($discussionId: ID!, $body: String!) {
       addDiscussionComment(input: { discussionId: $discussionId, body: $body }) {
         comment { id body createdAt author { login } }
       }
     }`,
    { discussionId, body },
  );
  const c = data.addDiscussionComment?.comment || {};
  const author = (c.author || {}) as Record<string, unknown>;
  return {
    id: String(c.id || ""),
    author: author.login ? String(author.login) : undefined,
    body: String(c.body || body),
    createdAt: ts(c.createdAt),
  };
}

export async function discussionCategories(cfg: ProviderConfig, repo: ForgeRepo, http = httpFor(cfg)): Promise<ForgeDiscussionCategory[]> {
  const [owner, name] = repo.path.split("/");
  const data = await gql<{ repository?: { discussionCategories?: { nodes?: Array<Record<string, unknown>> } } }>(
    http,
    cfg,
    `query($owner: String!, $name: String!) {
       repository(owner: $owner, name: $name) {
         discussionCategories(first: 100) { nodes { id name description emoji } }
       }
     }`,
    { owner: owner || "", name: name || "" },
  );
  return (data.repository?.discussionCategories?.nodes || []).map((n) => ({
    id: String(n.id || ""),
    name: String(n.name || ""),
    description: n.description ? String(n.description) : undefined,
    emoji: n.emoji ? String(n.emoji) : undefined,
  }));
}

export async function createDiscussion(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  input: { title: string; body: string; categoryId: string },
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const [owner, name] = repo.path.split("/");
  const repoData = await gql<{ repository?: { id?: string } }>(
    http,
    cfg,
    `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id } }`,
    { owner: owner || "", name: name || "" },
  );
  const repositoryId = String(repoData.repository?.id || "");
  if (!repositoryId) throw new Error("repository not found");
  const data = await gql<{ createDiscussion?: { discussion?: Record<string, unknown> } }>(
    http,
    cfg,
    `mutation($repositoryId: ID!, $title: String!, $body: String!, $categoryId: ID!) {
       createDiscussion(input: { repositoryId: $repositoryId, title: $title, body: $body, categoryId: $categoryId }) {
         discussion { number title url createdAt author { login } category { name } }
       }
     }`,
    { repositoryId, title: input.title, body: input.body, categoryId: input.categoryId },
  );
  const d = data.createDiscussion?.discussion || {};
  const author = (d.author || {}) as Record<string, unknown>;
  const category = (d.category || {}) as Record<string, unknown>;
  const number = Number(d.number || 0);
  return {
    id: String(number),
    key: String(number),
    number,
    title: String(d.title || input.title),
    type: "Discussion",
    status: "open",
    state: "open",
    kind: "discussion",
    creator: author.login ? String(author.login) : undefined,
    tags: category.name ? [String(category.name)] : [],
    description: input.body,
    descriptionFormat: "markdown",
    createdAt: ts(d.createdAt),
    webUrl: d.url ? String(d.url) : undefined,
    scope: repoScope(repo),
  };
}
