/**
 * Gitee-v5 API family factory.
 *
 * Gitee, GitCode and AtomGit expose the same REST shape (`/api/v5/...`, token in the
 * `access_token` query parameter, `page`/`per_page` pagination, same resource paths).
 * GitCode and AtomGit are in fact byte-identical OpenAPI documents, so one adapter
 * covers both; only the host, the organisation endpoint and a few response fields
 * differ. Everything platform-specific lives in a `V5Dialect` — this file must never
 * branch on the dialect id.
 */
import { createHttp, ForgeHttpError, intHeader, parseLinkNext } from "../../server/http.ts";
import {
  type ForgeAccount,
  type ForgeActivity,
  type ForgeActivityField,
  type ForgeBranch,
  type ForgeComment,
  type ForgeCommit,
  type ForgeCommitDetail,
  type ForgeCommitFile,
  type ForgeFileContent,
  type ForgeNamespace,
  type ForgeRepo,
  type ForgeTreeEntry,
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

export interface V5Dialect {
  /** Provider id (`gitee` / `atomgit`; GitCode shares the AtomGit deployment). */
  id: string;
  /** Default API base URL (may be overridden per instance). */
  defaultBaseUrl: string;
  /** Web host used to derive html/clone URLs when the API omits them. */
  webHost: string;
  /** Optional: pick the web host from the instance base URL (mirrored deployments). */
  webHostOf?: (cfg: ProviderConfig) => string | undefined;
  /** Hosts accepted as an explicit base URL. */
  allowedHosts: string[];
  /** Hosts accepted for clone URLs. */
  cloneHosts: string[];
  paths: {
    user: string;
    /** Organisations the authenticated user belongs to. */
    userOrgs: string;
    userRepos: string;
    orgRepos: (org: string) => string;
    reposOf: (owner: string) => string;
    repo: (id: string) => string;
    branches: (repoPath: string) => string;
    issues: (repoPath: string) => string;
    issue: (repoPath: string, id: string) => string;
    issueComments: (repoPath: string, id: string) => string;
    /** Issue operation log; Gitee uses an owner-only path, AtomGit uses the full repo path. */
    operateLogs: (repoPath: string, id: string) => string;
    /** Optional: issue content snapshots (AtomGit only; Gitee answers 404). */
    issueModifyHistory?: (repoPath: string, id: string) => string;
    pulls: (repoPath: string) => string;
    contents: (repoPath: string, path?: string) => string;
    commits: (repoPath: string) => string;
    commit: (repoPath: string, sha: string) => string;
    searchRepos: string;
    starred: string;
  };
  /** Extra params sent to repo-list endpoints (Gitee accepts sort/direction). */
  repoListQuery?: Record<string, string>;
  /** Repo-list endpoints support a server-side `q` filter. */
  repoListQ?: boolean;
  /** The platform exposes DELETE /issues/{id} (Gitee does; AtomGit/GitCode is unverified). */
  supportsIssueDelete?: boolean;
  /** Issue-state write values: open/closed (Gitee) or close/reopen (AtomGit maps them to state_event). */
  issueStateValues?: "open-closed" | "close-reopen";
}

type Query = Record<string, string | number | boolean | undefined>;

function ts(v: unknown): number | undefined {
  if (!v) return undefined;
  const n = new Date(String(v)).getTime();
  return Number.isFinite(n) ? n : undefined;
}

function encPath(path: string): string {
  return String(path || "").split("/").filter(Boolean).map(encodeURIComponent).join("/");
}

function splitRepo(path: string): { owner: string; repo: string } {
  const [owner, repo] = String(path || "").split("/");
  return { owner: owner || "", repo: repo || "" };
}

function plainText(value: unknown): string {
  let s = String(value ?? "");
  const entities: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  s = s.replace(/&([a-z]+);/gi, (all, name: string) => entities[name.toLowerCase()] ?? all);
  return s.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 1000);
}

function logAction(actionType: unknown): string {
  const raw = String(actionType || "").toLowerCase();
  if (raw === "create" || raw === "created") return "created";
  if (raw.includes("label")) return "labeled";
  if (raw.includes("link") || raw.includes("associat")) return "associated";
  if (raw.includes("milestone")) return "milestone";
  if (raw.includes("delete")) return "deleted";
  return raw || "other";
}

const COUNTS_MAX_PAGES = 10;
const COUNTS_CAP = 999;

export function createV5Api(dialect: V5Dialect) {
  const DEFAULT_BASE_URL = dialect.defaultBaseUrl;

  function apiBase(cfg: ProviderConfig): string {
    return (cfg.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
  }

  function httpFor(cfg: ProviderConfig, fetchImpl?: typeof fetch): Http {
    return createHttp(apiBase(cfg), {
      headers: { "user-agent": "aiti-codehub" },
      fetchImpl,
    });
  }

  function tokenQuery(cfg: ProviderConfig, query: Query = {}): Query {
    return { ...query, ...(cfg.token ? { access_token: cfg.token } : {}) };
  }

  function pageOf<T>(items: T[], headers: Headers, page: number, pageSize: number): Page<T> {
    const total = intHeader(headers, "total_count", "x-total");
    const totalPages = intHeader(headers, "x-total-pages");
    return {
      items,
      page,
      pageSize,
      total,
      hasMore: totalPages !== undefined ? page < totalPages : !!parseLinkNext(headers.get("link")),
    };
  }

  function webHostOf(cfg: ProviderConfig): string {
    return dialect.webHostOf?.(cfg) || dialect.webHost;
  }

  function mapRepo(raw: Record<string, unknown>, cfg?: ProviderConfig): ForgeRepo {
    const full = String(raw.full_name || raw.path || raw.name || "");
    const webHost = cfg ? webHostOf(cfg) : dialect.webHost;
    const html = raw.html_url ? String(raw.html_url) : full ? `https://${webHost}/${full}` : undefined;
    return {
      id: full,
      name: String(raw.name || full.split("/").pop() || ""),
      path: full,
      namespace: raw.namespace && typeof raw.namespace === "object"
        ? String((raw.namespace as Record<string, unknown>).path || "")
        : full.includes("/") ? full.split("/")[0] : undefined,
      description: raw.description ? String(raw.description) : undefined,
      defaultBranch: raw.default_branch ? String(raw.default_branch) : undefined,
      webUrl: html,
      cloneSsh: raw.ssh_url ? String(raw.ssh_url) : full ? `git@${webHost}:${full}.git` : undefined,
      cloneHttp: raw.clone_url ? String(raw.clone_url) : html ? `${html}.git` : undefined,
      archived: raw.archived === true,
      updatedAt: ts(raw.updated_at || raw.pushed_at),
    };
  }

  function repoListQuery(cfg: ProviderConfig, pageNo: number, perPage: number, page: { q?: string }): Query {
    const base: Query = { page: pageNo, per_page: perPage, ...(dialect.repoListQuery || {}) };
    if (dialect.repoListQ && page.q) base.q = page.q;
    return tokenQuery(cfg, base);
  }

  function toRepoPage(
    res: { data: unknown; headers: Headers },
    page: { q?: string },
    pageNo: number,
    perPage: number,
    cfg?: ProviderConfig,
  ): Page<ForgeRepo> {
    const items = (Array.isArray(res.data) ? res.data : []).map((r) => mapRepo(r as Record<string, unknown>, cfg));
    // Local keyword filter only when the platform has no server-side search.
    const filtered = page.q && !dialect.repoListQ
      ? items.filter((r) => `${r.path} ${r.description || ""}`.toLowerCase().includes(page.q!.toLowerCase()))
      : items;
    return pageOf(filtered, res.headers, pageNo, perPage);
  }

  async function getUser(cfg: ProviderConfig, http = httpFor(cfg)): Promise<ForgeAccount> {
    const u = await http.json<Record<string, unknown>>(dialect.paths.user, { query: tokenQuery(cfg) });
    return {
      provider: dialect.id,
      userId: String(u.id || ""),
      username: String(u.login || ""),
      displayName: String(u.name || u.login || ""),
      avatarUrl: u.avatar_url ? String(u.avatar_url) : undefined,
    };
  }

  async function listNamespaces(cfg: ProviderConfig, page: { page?: number; pageSize?: number } = {}, http = httpFor(cfg)): Promise<Page<ForgeNamespace>> {
    const pageNo = page.page || 1;
    const perPage = page.pageSize || 50;
    const orgs = await http.json<unknown>(dialect.paths.userOrgs, { query: tokenQuery(cfg, { page: pageNo, per_page: perPage }) }).catch(() => []);
    const items: ForgeNamespace[] = [];
    try {
      const me = await http.json<Record<string, unknown>>(dialect.paths.user, { query: tokenQuery(cfg) });
      if (me.login) items.push({ id: String(me.login), name: String(me.login), path: String(me.login), kind: "org" });
    } catch {
      /* not logged in: no personal namespace */
    }
    for (const o of Array.isArray(orgs) ? (orgs as Array<Record<string, unknown>>) : []) {
      items.push({ id: String(o.login || o.id), name: String(o.name || o.login || ""), path: String(o.login || ""), kind: "org" });
    }
    return { items, page: pageNo, pageSize: perPage, hasMore: items.length === perPage };
  }

  async function listRepos(
    cfg: ProviderConfig,
    namespace: string | undefined,
    page: { page?: number; pageSize?: number; q?: string } = {},
    http = httpFor(cfg),
  ): Promise<Page<ForgeRepo>> {
    const pageNo = page.page || 1;
    const perPage = Math.min(100, page.pageSize || 50);
    if (!namespace) {
      const res = await http.req<unknown>(dialect.paths.userRepos, { query: repoListQuery(cfg, pageNo, perPage, page) });
      return toRepoPage(res, page, pageNo, perPage, cfg);
    }
    try {
      const res = await http.req<unknown>(dialect.paths.orgRepos(namespace), { query: repoListQuery(cfg, pageNo, perPage, page) });
      return toRepoPage(res, page, pageNo, perPage, cfg);
    } catch (e) {
      // a personal login is not an org: answer is 404 — fall back to that user's repos
      if ((e as { code?: string })?.code !== "not_found") throw e;
    }
    const res = await http.req<unknown>(dialect.paths.reposOf(namespace), { query: repoListQuery(cfg, pageNo, perPage, page) });
    return toRepoPage(res, page, pageNo, perPage, cfg);
  }

  async function getRepo(cfg: ProviderConfig, id: string, http = httpFor(cfg)): Promise<ForgeRepo> {
    return mapRepo(await http.json<Record<string, unknown>>(dialect.paths.repo(id), { query: tokenQuery(cfg) }), cfg);
  }

  async function listStarred(cfg: ProviderConfig, page: { page?: number; pageSize?: number; q?: string } = {}, http = httpFor(cfg)): Promise<Page<ForgeRepo>> {
    const pageNo = page.page || 1;
    const perPage = Math.min(100, page.pageSize || 50);
    const res = await http.req<unknown>(dialect.paths.starred, { query: repoListQuery(cfg, pageNo, perPage, page) });
    return toRepoPage(res, page, pageNo, perPage, cfg);
  }

  async function listForks(cfg: ProviderConfig, page: { page?: number; pageSize?: number; q?: string } = {}, http = httpFor(cfg)): Promise<Page<ForgeRepo>> {
    const pageNo = page.page || 1;
    const perPage = Math.min(100, page.pageSize || 50);
    const res = await http.req<unknown>(dialect.paths.userRepos, { query: repoListQuery(cfg, pageNo, perPage, page) });
    const items = (Array.isArray(res.data) ? res.data : [])
      .filter((r) => (r as Record<string, unknown>).fork === true)
      .map((r) => mapRepo(r as Record<string, unknown>, cfg));
    const filtered = page.q && !dialect.repoListQ
      ? items.filter((r) => `${r.path} ${r.description || ""}`.toLowerCase().includes(page.q!.toLowerCase()))
      : items;
    return pageOf(filtered, res.headers, pageNo, perPage);
  }

  async function searchRepos(cfg: ProviderConfig, q: string, page: { page?: number; pageSize?: number } = {}, http = httpFor(cfg)): Promise<Page<ForgeRepo>> {
    const pageNo = page.page || 1;
    const perPage = Math.min(50, page.pageSize || 30);
    const res = await http.req<unknown>(dialect.paths.searchRepos, {
      query: tokenQuery(cfg, { q: q.trim(), page: pageNo, per_page: perPage }),
    });
    const total = intHeader(res.headers, "total_count", "x-total");
    const items = (Array.isArray(res.data) ? res.data : []).map((r) => mapRepo(r as Record<string, unknown>, cfg));
    return { items, page: pageNo, pageSize: perPage, total, hasMore: total !== undefined ? pageNo * perPage < total : items.length === perPage };
  }

  async function listBranches(
    cfg: ProviderConfig,
    repo: ForgeRepo,
    page: { page?: number; pageSize?: number; q?: string } = {},
    http = httpFor(cfg),
  ): Promise<Page<ForgeBranch>> {
    const pageNo = page.page || 1;
    const perPage = Math.min(100, page.pageSize || 50);
    const res = await http.req<unknown>(dialect.paths.branches(repo.path), {
      query: tokenQuery(cfg, { page: pageNo, per_page: perPage }),
    });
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

  function mapIssue(raw: Record<string, unknown>, scope: ForgeWorkItemScope): ForgeWorkItem {
    const stateRaw = String(raw.state || "open");
    const state = stateRaw === "closed" || stateRaw === "rejected" ? "closed" : "open";
    const user = (raw.user || raw.creator || {}) as Record<string, unknown>;
    const assignee = (raw.assignee || {}) as Record<string, unknown>;
    const labels = Array.isArray(raw.labels) ? (raw.labels as Array<Record<string, unknown>>) : [];
    /* Gitee family: the issue "number" may be a string code (e.g. "I1Z9AB") rather than an
     * integer — the detail/comment endpoints key on it, so it is both id and display key. */
    const rawNum = raw.number != null && String(raw.number).trim() !== "" ? String(raw.number)
      : raw.iid != null ? String(raw.iid) : "";
    const numVal = Number(rawNum);
    const numeric = rawNum !== "" && Number.isFinite(numVal) && numVal > 0 ? numVal : undefined;
    return {
      id: rawNum || String(raw.id || ""),
      key: rawNum || String(raw.id || ""),
      number: numeric,
      title: String(raw.title || ""),
      type: "Issue",
      status: stateRaw,
      state,
      assignee: assignee.login ? String(assignee.login) : assignee.name ? String(assignee.name) : undefined,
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

  async function listWorkItems(
    cfg: ProviderConfig,
    scope: ForgeWorkItemScope,
    filter: WorkItemFilter,
    page: { page?: number; pageSize?: number } = {},
    http = httpFor(cfg),
  ): Promise<Page<ForgeWorkItem>> {
    const pageNo = page.page || 1;
    const perPage = Math.min(100, page.pageSize || 50);
    const state = filter.states?.[0] || (filter.excludeTerminal ? "open" : "all");
    const commonQuery = {
      page: pageNo,
      per_page: perPage,
      state,
      ...(filter.labels?.length ? { labels: filter.labels.join(",") } : {}),
      ...(filter.assignee ? { assignee: filter.assignee } : {}),
    };
    /* Issues and PRs are separate sources on this API: merge both, newest first.
     * Pagination is approximate (hasMore = either source) — documented. */
    const [issueRes, prRes] = await Promise.all([
      http.req<unknown>(dialect.paths.issues(scope.id), { query: tokenQuery(cfg, commonQuery) }),
      http.req<unknown>(dialect.paths.pulls(scope.id), { query: tokenQuery(cfg, commonQuery) }).catch(() => null),
    ]);
    let items = [
      ...(Array.isArray(issueRes.data) ? issueRes.data : []).map((i) => mapIssue(i as Record<string, unknown>, scope)),
      ...(prRes && Array.isArray(prRes.data) ? (prRes.data as Record<string, unknown>[]).map((i) => mapPullRequest(i, scope)) : []),
    ].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    if (filter.keyword?.trim()) {
      const q = filter.keyword.trim().toLowerCase();
      items = items.filter((i) => `${i.key} ${i.title}`.toLowerCase().includes(q));
    }
    if (filter.excludeTerminal) items = items.filter((i) => i.state !== "closed");
    const issueMore = pageOf([], issueRes.headers, pageNo, perPage).hasMore;
    const prMore = prRes ? pageOf([], prRes.headers, pageNo, perPage).hasMore : false;
    return { ...pageOf(items, issueRes.headers, pageNo, perPage), hasMore: issueMore || prMore };
  }

  async function getWorkItem(cfg: ProviderConfig, scope: ForgeWorkItemScope, id: string, http = httpFor(cfg)): Promise<ForgeWorkItem> {
    const raw = await http.json<Record<string, unknown>>(dialect.paths.issue(scope.id, id), { query: tokenQuery(cfg) });
    return mapIssue(raw, scope);
  }

  async function countPath(
    cfg: ProviderConfig,
    http: Http,
    path: string,
    query: Record<string, string | number>,
    seenAt: number | undefined,
  ): Promise<{ open: number; changed: number; capped: boolean }> {
    let open = 0;
    let changed = 0;
    let capped = false;
    for (let page = 1; page <= COUNTS_MAX_PAGES; page++) {
      if (open >= COUNTS_CAP) { capped = true; break; }
      const res = await http.req<unknown>(path, { query: tokenQuery(cfg, { ...query, page, per_page: 100 }) });
      const items = Array.isArray(res.data) ? res.data as Record<string, unknown>[] : [];
      for (const i of items) {
        open++;
        if (seenAt !== undefined && (ts(i.updated_at) ?? 0) > seenAt) changed++;
      }
      if (items.length < 100) break;
      if (page === COUNTS_MAX_PAGES || open >= COUNTS_CAP) capped = true;
    }
    return { open: Math.min(open, COUNTS_CAP), changed: Math.min(changed, COUNTS_CAP), capped };
  }

  function addCount(a: { open: number; changed: number; capped: boolean }, b: { open: number; changed: number; capped: boolean }): { open: number; changed: number; capped: boolean } {
    const open = Math.min(a.open + b.open, COUNTS_CAP);
    const changed = Math.min(a.changed + b.changed, COUNTS_CAP);
    return { open, changed, capped: a.capped || b.capped || a.open + b.open > COUNTS_CAP || a.changed + b.changed > COUNTS_CAP };
  }

  async function counts(cfg: ProviderConfig, scope: ForgeWorkItemScope, seenAt: number | undefined, http = httpFor(cfg)): Promise<WICounts> {
    const issues = await countPath(cfg, http, dialect.paths.issues(scope.id), { state: "open" }, seenAt);
    let prs = { open: 0, changed: 0, capped: false };
    try {
      prs = await countPath(cfg, http, dialect.paths.pulls(scope.id), { state: "open" }, seenAt);
    } catch (e) {
      if ((e as { code?: string })?.code !== "not_found") throw e;
    }
    const sum = addCount(issues, prs);
    return {
      open: sum.open,
      changed: seenAt !== undefined ? sum.changed : sum.open,
      openCapped: sum.capped,
    };
  }

  function mapV5Comment(c: unknown): ForgeComment {
    const o = (c || {}) as Record<string, unknown>;
    const user = (o.user || {}) as Record<string, unknown>;
    return {
      id: String(o.id || ""),
      author: user.login ? String(user.login) : user.name ? String(user.name) : undefined,
      body: String(o.body || ""),
      createdAt: ts(o.created_at),
      updatedAt: ts(o.updated_at),
    } satisfies ForgeComment;
  }

  async function listComments(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<ForgeComment[]> {
    const raw = await http.json<unknown>(dialect.paths.issueComments(item.scope.id, item.key), {
      query: tokenQuery(cfg, { per_page: 100 }),
    });
    return (Array.isArray(raw) ? raw : []).map(mapV5Comment);
  }

  async function listActivities(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<ForgeActivity[]> {
    const raw = await http.json<unknown>(dialect.paths.operateLogs(item.scope.id, item.key), {
      query: tokenQuery(cfg, { per_page: 100 }),
    });
    const rows: ForgeActivity[] = (Array.isArray(raw) ? raw : []).map((entry) => {
      const o = entry as Record<string, unknown>;
      const user = (o.user || {}) as Record<string, unknown>;
      const actor = String(user.login ?? user.name ?? "") || undefined;
      const fields: ForgeActivityField[] = [];
      const before = plainText(o.before_change_value);
      const after = plainText(o.after_change_value);
      const content = plainText(o.content);
      if (before || after) {
        fields.push({ label: logAction(o.action_type), ...(before ? { oldValue: before } : {}), ...(after ? { newValue: after } : {}) });
      } else if (content) {
        fields.push({ label: logAction(o.action_type), newValue: content });
      }
      return {
        id: `log:${String(o.id ?? "")}`,
        kind: "event",
        action: logAction(o.action_type),
        rawAction: String(o.action_type || ""),
        ...(actor ? { actor } : {}),
        ...(o.created_at !== undefined ? { createdAt: ts(o.created_at) } : {}),
        ...(fields.length ? { fields } : {}),
      } satisfies ForgeActivity;
    });
    /* Content snapshots are a secondary source: keep only entries the operation log does not
     * already cover (same actor + same minute), so descriptions do not show up twice. */
    const historyPath = dialect.paths.issueModifyHistory;
    if (historyPath) {
      const seen = new Set(rows.map((r) => `${r.actor || ""}|${Math.floor((r.createdAt || 0) / 60000)}`));
      const result = await Promise.allSettled([
        http.json<unknown>(historyPath(item.scope.id, item.key), { query: tokenQuery(cfg, { per_page: 100 }) }),
      ]);
      const [history] = result;
      if (history.status === "fulfilled" && Array.isArray(history.value)) {
        for (const entry of history.value as Record<string, unknown>[]) {
          const user = (entry.user || {}) as Record<string, unknown>;
          const actor = String(user.login ?? user.name ?? "") || undefined;
          const created = ts(entry.created_at || entry.updated_at);
          const key = `${actor || ""}|${Math.floor((created || 0) / 60000)}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const excerpt = plainText(entry.content).slice(0, 300);
          rows.push({
            id: `history:${String(entry.id ?? "")}`,
            kind: "event",
            action: entry.created === true ? "created" : "content_edited",
            rawAction: "modify_history",
            ...(actor ? { actor } : {}),
            ...(created !== undefined ? { createdAt: created } : {}),
            ...(excerpt ? { fields: [{ label: "content", newValue: excerpt }] } : {}),
          } satisfies ForgeActivity);
        }
      }
    }
    return rows;
  }

  /* ───────────────────────────── issue writes ───────────────────────────── */

  /** Normalize a user-supplied status to the v5 issue state (open / closed). */
  function issueStateFrom(status: string): "open" | "closed" {
    const v = status.trim().toLowerCase();
    if (["open", "opened", "reopen", "reopened", "progress", "in progress"].includes(v)) return "open";
    if (["closed", "close", "done", "resolved", "rejected", "completed"].includes(v)) return "closed";
    throw new ForgeHttpError(`unsupported status "${status}": this platform accepts open / closed`, { status: 400, code: "bad_request" });
  }

  function issueWriteBody(patch: { title?: string; description?: string; status?: string; labels?: string[]; assignees?: string[] }): Record<string, unknown> {
    const body: Record<string, unknown> = {};
    if (patch.title !== undefined) body.title = patch.title;
    if (patch.description !== undefined) body.body = patch.description;
    if (patch.status !== undefined) {
      const state = issueStateFrom(patch.status);
      body.state = dialect.issueStateValues === "close-reopen" ? (state === "closed" ? "close" : "reopen") : state;
    }
    if (patch.labels !== undefined) body.labels = patch.labels.join(",");
    if (patch.assignees !== undefined) {
      if (patch.assignees.length > 1) throw new ForgeHttpError("this platform accepts only one assignee", { status: 400, code: "bad_request" });
      body.assignee = patch.assignees[0] || "";
    }
    return body;
  }

  async function createWorkItem(
    cfg: ProviderConfig,
    scope: ForgeWorkItemScope,
    input: WorkItemCreateInput,
    http = httpFor(cfg),
  ): Promise<ForgeWorkItem> {
    const title = input.title?.trim();
    if (!title) throw new ForgeHttpError("title is required", { status: 400, code: "bad_request" });
    const body = issueWriteBody({
      title,
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.labels !== undefined ? { labels: input.labels } : {}),
      ...(input.assignees !== undefined ? { assignees: input.assignees } : {}),
    });
    const raw = await http.json<Record<string, unknown>>(dialect.paths.issues(scope.id), {
      method: "POST",
      query: tokenQuery(cfg),
      body,
    });
    return mapIssue(raw, scope);
  }

  async function updateWorkItem(
    cfg: ProviderConfig,
    item: ForgeWorkItem,
    patch: WorkItemPatch,
    http = httpFor(cfg),
  ): Promise<ForgeWorkItem> {
    const body = issueWriteBody({
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.labels !== undefined ? { labels: patch.labels } : {}),
      ...(patch.assignees !== undefined ? { assignees: patch.assignees } : {}),
    });
    if (!Object.keys(body).length) throw new ForgeHttpError("nothing to update", { status: 400, code: "bad_request" });
    const raw = await http.json<Record<string, unknown>>(dialect.paths.issue(item.scope.id, item.key), {
      method: "PATCH",
      query: tokenQuery(cfg),
      body,
    });
    return mapIssue(raw, item.scope);
  }

  async function addWorkItemComment(
    cfg: ProviderConfig,
    item: ForgeWorkItem,
    body: string,
    http = httpFor(cfg),
  ): Promise<ForgeComment> {
    const text = body?.trim();
    if (!text) throw new ForgeHttpError("comment body is required", { status: 400, code: "bad_request" });
    const raw = await http.json<unknown>(dialect.paths.issueComments(item.scope.id, item.key), {
      method: "POST",
      query: tokenQuery(cfg),
      body: { body: text },
    });
    return mapV5Comment(raw);
  }

  async function deleteWorkItem(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<void> {
    if (!dialect.supportsIssueDelete) {
      throw new ForgeHttpError("this platform does not support deleting issues", { status: 400, code: "bad_request" });
    }
    await http.json<unknown>(dialect.paths.issue(item.scope.id, item.key), { method: "DELETE", query: tokenQuery(cfg) });
  }

  async function listTree(
    cfg: ProviderConfig,
    repo: ForgeRepo,
    q: { ref?: string; path?: string },
    http = httpFor(cfg),
  ): Promise<ForgeTreeEntry[]> {
    const data = await http.json<unknown>(dialect.paths.contents(repo.path, q.path), {
      query: tokenQuery(cfg, q.ref ? { ref: q.ref } : {}),
    });
    const arr = Array.isArray(data) ? data : [data];
    return (arr as Array<Record<string, unknown>>).map((x) => ({
      name: String(x.name || ""),
      path: String(x.path || ""),
      type: x.type === "dir" ? "dir" : "file",
      size: x.size !== undefined ? Number(x.size) || undefined : undefined,
      sha: x.sha ? String(x.sha) : undefined,
    }));
  }

  async function getFile(
    cfg: ProviderConfig,
    repo: ForgeRepo,
    q: { ref?: string; path: string },
    http = httpFor(cfg),
  ): Promise<ForgeFileContent> {
    const data = await http.json<Record<string, unknown>>(dialect.paths.contents(repo.path, q.path), {
      query: tokenQuery(cfg, q.ref ? { ref: q.ref } : {}),
    });
    return {
      content: String(data.content || "").replace(/\n/g, ""),
      encoding: String(data.encoding || "base64") === "base64" ? "base64" : "utf8",
      size: Number(data.size) || 0,
    };
  }

  async function listCommits(
    cfg: ProviderConfig,
    repo: ForgeRepo,
    q: { ref?: string; path?: string; page?: number; pageSize?: number },
    http = httpFor(cfg),
  ): Promise<Page<ForgeCommit>> {
    const page = Math.max(1, q.page || 1);
    const perPage = Math.min(100, Math.max(1, q.pageSize || 30));
    const raw = await http.json<unknown>(dialect.paths.commits(repo.path), {
      query: tokenQuery(cfg, {
        page,
        per_page: perPage,
        ...(q.ref ? { sha: q.ref } : {}),
        ...(q.path ? { path: q.path } : {}),
      }),
    });
    const items = (Array.isArray(raw) ? raw : []).map((x) => {
      const o = x as Record<string, unknown>;
      const c = (o.commit || {}) as Record<string, unknown>;
      const a = (c.author || o.author || {}) as Record<string, unknown>;
      const sha = String(o.sha || o.id || "");
      const message = String(c.message || o.message || "");
      return {
        sha,
        shortSha: sha.slice(0, 7),
        title: message.split("\n")[0] || "",
        message,
        author: a.name ? String(a.name) : undefined,
        date: a.date ? String(a.date) : undefined,
        parents: Array.isArray(o.parents) ? (o.parents as Array<Record<string, unknown>>).map((p) => String(p.sha || p.id || "")) : undefined,
      } satisfies ForgeCommit;
    });
    return { items, page, pageSize: perPage, hasMore: items.length === perPage };
  }

  async function getCommit(
    cfg: ProviderConfig,
    repo: ForgeRepo,
    q: { sha: string },
    http = httpFor(cfg),
  ): Promise<ForgeCommitDetail> {
    const raw = await http.json<Record<string, unknown>>(dialect.paths.commit(repo.path, q.sha), { query: tokenQuery(cfg) });
    const c = (raw.commit || raw) as Record<string, unknown>;
    const a = (c.author || {}) as Record<string, unknown>;
    const sha = String(raw.sha || c.sha || q.sha);
    const message = String(c.message || raw.message || "");
    const filesRaw = Array.isArray(raw.files) ? (raw.files as Array<Record<string, unknown>>) : [];
    const files = filesRaw.slice(0, 300).map((f) => {
      const patch = String(f.patch || "");
      return {
        path: String(f.filename || f.new_path || f.path || ""),
        oldPath: f.previous_filename ? String(f.previous_filename) : f.old_path ? String(f.old_path) : undefined,
        status: (String(f.status || "modified") as ForgeCommitFile["status"]),
        additions: Number(f.additions) || 0,
        deletions: Number(f.deletions) || 0,
        patch: patch ? (patch.length > 1_000_000 ? patch.slice(0, 1_000_000) + "\n… (truncated)" : patch) : undefined,
      } satisfies ForgeCommitFile;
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

  const pullPath = (repoId: string, id: string): string => `${dialect.paths.pulls(repoId)}/${encodeURIComponent(id)}`;
  const pullCommentsPath = (repoId: string, id: string): string => `${pullPath(repoId, id)}/comments`;

  function mapPullRequest(raw: Record<string, unknown>, scope: ForgeWorkItemScope): ForgeWorkItem {
    const item = mapIssue(raw, scope);
    const stateRaw = String(raw.state || "open").toLowerCase();
    const merged = stateRaw === "merged" || raw.merged === true;
    const head = (raw.head || {}) as Record<string, unknown>;
    const base = (raw.base || {}) as Record<string, unknown>;
    return {
      ...item,
      type: "PR",
      kind: "pr",
      status: merged ? "merged" : item.status,
      state: merged ? "other" : item.state,
      pr: {
        sourceBranch: String(head.ref || ""),
        targetBranch: String(base.ref || ""),
        ...(raw.draft === true ? { draft: true } : {}),
        ...(merged ? { merged: true } : {}),
        mergeable: raw.mergeable === null || raw.mergeable === undefined ? null : raw.mergeable === true,
      },
    };
  }

  async function listPullRequests(
    cfg: ProviderConfig,
    repo: ForgeRepo,
    q: ForgePullRequestListQuery = {},
    http = httpFor(cfg),
  ): Promise<Page<ForgeWorkItem>> {
    const pageNo = q.page || 1;
    const perPage = Math.min(100, q.pageSize || 50);
    const state = q.state === "open" || q.state === "closed" ? q.state : "all";
    const res = await http.req<unknown>(dialect.paths.pulls(repo.path), {
      query: tokenQuery(cfg, {
        page: pageNo,
        per_page: perPage,
        state,
        ...(q.keyword?.trim() ? { q: q.keyword.trim() } : {}),
        ...(q.author ? { author: q.author } : {}),
      }),
    });
    const items = (Array.isArray(res.data) ? res.data : []).map((i) => mapPullRequest(i as Record<string, unknown>, repoScope(repo)));
    return pageOf(items, res.headers, pageNo, perPage);
  }

  async function getPullRequest(cfg: ProviderConfig, repo: ForgeRepo, id: string, http = httpFor(cfg)): Promise<ForgeWorkItem> {
    const raw = await http.json<Record<string, unknown>>(pullPath(repo.path, id), { query: tokenQuery(cfg) });
    return mapPullRequest(raw, repoScope(repo));
  }

  async function pullRequestComments(cfg: ProviderConfig, repo: ForgeRepo, id: string, http = httpFor(cfg)): Promise<ForgeComment[]> {
    /* Pull requests have their own number space (issue #N may not exist) and own comment endpoint. */
    const raw = await http.json<unknown>(pullCommentsPath(repo.path, id), { query: tokenQuery(cfg, { per_page: 100 }) });
    return (Array.isArray(raw) ? raw : []).map(mapV5Comment);
  }

  async function addPullRequestComment(cfg: ProviderConfig, repo: ForgeRepo, id: string, body: string, http = httpFor(cfg)): Promise<ForgeComment> {
    const raw = await http.json<unknown>(pullCommentsPath(repo.path, id), {
      method: "POST",
      query: tokenQuery(cfg),
      body: { body },
    });
    return mapV5Comment(raw);
  }

  async function setPullRequestState(cfg: ProviderConfig, repo: ForgeRepo, id: string, state: "open" | "closed", http = httpFor(cfg)): Promise<ForgeWorkItem> {
    const raw = await http.json<Record<string, unknown>>(pullPath(repo.path, id), {
      method: "PATCH",
      query: tokenQuery(cfg),
      body: { state },
    });
    return mapPullRequest(raw, repoScope(repo));
  }

  async function mergePullRequest(
    cfg: ProviderConfig,
    repo: ForgeRepo,
    id: string,
    input: { mergeMethod?: "merge" | "squash" | "rebase" } = {},
    http = httpFor(cfg),
  ): Promise<ForgeWorkItem> {
    const method = input.mergeMethod === "squash" ? "squash" : input.mergeMethod === "rebase" ? "rebase" : "merge";
    await http.json<unknown>(`${pullPath(repo.path, id)}/merge`, {
      method: "PUT",
      query: tokenQuery(cfg),
      body: { merge_method: method },
    });
    return getPullRequest(cfg, repo, id, http);
  }

  async function createPullRequest(
    cfg: ProviderConfig,
    repo: ForgeRepo,
    input: { sourceBranch: string; targetBranch: string; title: string; description?: string },
    http = httpFor(cfg),
  ): Promise<ForgeWorkItem> {
    const raw = await http.json<Record<string, unknown>>(dialect.paths.pulls(repo.path), {
      method: "POST",
      query: tokenQuery(cfg),
      body: { title: input.title, head: input.sourceBranch, base: input.targetBranch, ...(input.description ? { body: input.description } : {}) },
    });
    return mapPullRequest(raw, repoScope(repo));
  }

  return {
    DEFAULT_BASE_URL,
    ALLOWED_HOSTS: dialect.allowedHosts,
    CLONE_HOSTS: dialect.cloneHosts,
    apiBase,
    httpFor,
    getUser,
    listNamespaces,
    listRepos,
    getRepo,
    listStarred,
    listForks,
    searchRepos,
    listBranches,
    listWorkItems,
    getWorkItem,
    listPullRequests,
    getPullRequest,
    pullRequestComments,
    addPullRequestComment,
    setPullRequestState,
    mergePullRequest,
    createPullRequest,
    createWorkItem,
    updateWorkItem,
    addWorkItemComment,
    deleteWorkItem,
    counts,
    listComments,
    listActivities,
    listTree,
    getFile,
    listCommits,
    getCommit,
    /* exported for tests */
    _internals: { splitRepo, mapRepo, mapIssue, mapPullRequest, ts, encPath, pageOf },
  };
}

/** Ready-made path builders for dialects that follow the vanilla v5 layout. */
export const v5Paths = {
  user: "/user",
  userRepos: "/user/repos",
  repo: (id: string) => `/repos/${id}`,
  branches: (repoPath: string) => `/repos/${repoPath}/branches`,
  issues: (repoPath: string) => `/repos/${repoPath}/issues`,
  issue: (repoPath: string, id: string) => `/repos/${repoPath}/issues/${encodeURIComponent(id)}`,
  issueComments: (repoPath: string, id: string) => `/repos/${repoPath}/issues/${encodeURIComponent(id)}/comments`,
  operateLogs: (repoPath: string, id: string) => `/repos/${repoPath}/issues/${encodeURIComponent(id)}/operate_logs`,
  pulls: (repoPath: string) => `/repos/${repoPath}/pulls`,
  contents: (repoPath: string, path?: string) => {
    const p = encPath(path || "");
    return `/repos/${repoPath}/contents${p ? "/" + p : ""}`;
  },
  commits: (repoPath: string) => `/repos/${repoPath}/commits`,
  commit: (repoPath: string, sha: string) => `/repos/${repoPath}/commits/${encodeURIComponent(sha)}`,
  searchRepos: "/search/repositories",
  starred: "/user/starred",
} as const;
