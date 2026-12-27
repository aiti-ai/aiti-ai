/**
 * Gitea / Forgejo adapter (read-only: repos / branches / issues / comments / browsing).
 *
 * One API for Gitea, Forgejo (Codeberg), and — best effort — Gogs: `/api/v1`, token in the
 * `Authorization: token <PAT>`; paging uses `page`/`limit` with `X-Total-Count` /
 * `X-HasMore` headers. Instances are self-hosted, so `baseUrl` is mandatory.
 */
import { createHttp, ForgeHttpError, intHeader } from "../../server/http.ts";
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

export const DEFAULT_BASE_URL = "";
export const ALLOWED_HOSTS: string[] = [];

type Obj = Record<string, unknown>;

/** Instance URL with the API prefix (`https://codeberg.org` → `…/api/v1`). */
export function apiBase(cfg: ProviderConfig): string {
  const raw = String(cfg.baseUrl || "").trim().replace(/\/+$/, "");
  if (!raw) throw new Error("Gitea needs an instance address (e.g. https://codeberg.org)");
  if (/\/api\/v1$/i.test(raw)) return raw;
  return `${raw}/api/v1`;
}

export function httpFor(cfg: ProviderConfig, fetchImpl?: typeof fetch): Http {
  return createHttp(apiBase(cfg), {
    headers: {
      ...(cfg.token ? { authorization: `token ${cfg.token}` } : {}),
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

function str(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  const s = String(v);
  return s.trim() === "" ? undefined : s;
}

function encPath(path: string): string {
  return String(path || "").split("/").filter(Boolean).map(encodeURIComponent).join("/");
}

function splitRepo(path: string): { owner: string; repo: string } {
  const parts = String(path || "").split("/");
  const repo = parts.pop() || "";
  return { owner: parts.join("/"), repo };
}

function pageOf<T>(items: T[], headers: Headers, page: number, pageSize: number): Page<T> {
  const total = intHeader(headers, "x-total-count");
  const hasMoreHeader = headers.get("x-hasmore");
  const hasMore = hasMoreHeader !== null ? hasMoreHeader === "true" : items.length === pageSize;
  return { items, page, pageSize, total, hasMore };
}

export async function getUser(cfg: ProviderConfig, http = httpFor(cfg)): Promise<ForgeAccount> {
  const u = await http.json<Obj>("/user");
  return {
    provider: "gitea",
    userId: String(str(u.id) ?? ""),
    username: str(u.login) || "",
    displayName: str(u.full_name) || str(u.login) || "",
    avatarUrl: str(u.avatar_url),
  };
}

function mapRepo(raw: Obj): ForgeRepo {
  const full = String(str(raw.full_name) || str(raw.name) || "");
  const owner = (raw.owner || {}) as Obj;
  return {
    id: full || String(str(raw.id) ?? ""),
    name: String(str(raw.name) || full.split("/").pop() || ""),
    path: full,
    namespace: str(owner.login) || (full.includes("/") ? full.split("/")[0] : undefined),
    description: str(raw.description),
    defaultBranch: str(raw.default_branch),
    webUrl: str(raw.html_url),
    cloneHttp: str(raw.clone_url),
    cloneSsh: str(raw.ssh_url),
    archived: raw.archived === true,
    updatedAt: ts(raw.updated_at),
  };
}

export async function listNamespaces(
  cfg: ProviderConfig,
  page: { page?: number; pageSize?: number; q?: string } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeNamespace>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(50, page.pageSize || 50);
  const items: ForgeNamespace[] = [];
  try {
    const me = await http.json<Obj>("/user");
    const login = str(me.login);
    if (login) items.push({ id: login, name: str(me.full_name) || login, path: login, kind: "org" });
  } catch {
    /* anonymous: no personal namespace */
  }
  const orgs = await http.json<Obj[]>("/user/orgs", { query: { page: pageNo, limit: perPage } }).catch(() => []);
  for (const o of Array.isArray(orgs) ? orgs : []) {
    const login = str(o.username) || str(o.login) || str(o.name);
    if (!login) continue;
    items.push({ id: login, name: str(o.full_name) || login, path: login, kind: "org" });
  }
  const q = page.q?.trim().toLowerCase();
  const filtered = q ? items.filter((n) => `${n.id} ${n.name}`.toLowerCase().includes(q)) : items;
  return { items: filtered, page: pageNo, pageSize: perPage, hasMore: false };
}

export async function listRepos(
  cfg: ProviderConfig,
  namespace: string | undefined,
  page: { page?: number; pageSize?: number; q?: string } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeRepo>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(50, page.pageSize || 50);
  const query: Record<string, string | number> = { page: pageNo, limit: perPage };
  if (!namespace) {
    const res = await http.req<Obj[]>("/user/repos", { query });
    return mapRepoPage(res.data, res.headers, pageNo, perPage, page.q);
  }
  try {
    const res = await http.req<Obj[]>(`/orgs/${encodeURIComponent(namespace)}/repos`, { query });
    return mapRepoPage(res.data, res.headers, pageNo, perPage, page.q);
  } catch (e) {
    if ((e as { code?: string })?.code !== "not_found") throw e;
  }
  const res = await http.req<Obj[]>(`/users/${encodeURIComponent(namespace)}/repos`, { query });
  return mapRepoPage(res.data, res.headers, pageNo, perPage, page.q);
}

function mapRepoPage(data: unknown, headers: Headers, pageNo: number, perPage: number, q?: string): Page<ForgeRepo> {
  let items = (Array.isArray(data) ? data : []).map((r) => mapRepo(r as Obj));
  if (q?.trim()) {
    const needle = q.trim().toLowerCase();
    items = items.filter((r) => `${r.path} ${r.description || ""}`.toLowerCase().includes(needle));
  }
  return pageOf(items, headers, pageNo, perPage);
}

export async function getRepo(cfg: ProviderConfig, id: string, http = httpFor(cfg)): Promise<ForgeRepo> {
  return mapRepo(await http.json<Obj>(`/repos/${id}`));
}

export async function listStarred(
  cfg: ProviderConfig,
  page: { page?: number; pageSize?: number; q?: string } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeRepo>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(50, page.pageSize || 50);
  const res = await http.req<Obj[]>("/user/starred", { query: { page: pageNo, limit: perPage } });
  return mapRepoPage(res.data, res.headers, pageNo, perPage, page.q);
}

export async function listForks(
  cfg: ProviderConfig,
  page: { page?: number; pageSize?: number; q?: string } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeRepo>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(50, page.pageSize || 50);
  const res = await http.req<Obj[]>("/user/repos", { query: { page: pageNo, limit: perPage } });
  const items = (Array.isArray(res.data) ? res.data : [])
    .filter((r) => (r as Obj).fork === true)
    .map((r) => mapRepo(r as Obj));
  return pageOf(items, res.headers, pageNo, perPage);
}

export async function searchRepos(
  cfg: ProviderConfig,
  q: string,
  page: { page?: number; pageSize?: number } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeRepo>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(50, page.pageSize || 30);
  const res = await http.req<{ data?: Obj[] }>("/repos/search", {
    query: { q: q.trim(), page: pageNo, limit: perPage },
  });
  const items = (Array.isArray(res.data?.data) ? res.data.data : []).map((r) => mapRepo(r as Obj));
  return { items, page: pageNo, pageSize: perPage, hasMore: items.length === perPage };
}

export async function listBranches(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  page: { page?: number; pageSize?: number; q?: string } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeBranch>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(50, page.pageSize || 50);
  const query: Record<string, string | number> = { page: pageNo, limit: perPage };
  if (page.q) query.q = page.q;
  const res = await http.req<Obj[]>(`/repos/${repo.path}/branches`, { query });
  const items = (Array.isArray(res.data) ? res.data : []).map((b) => {
    const commit = (b.commit || {}) as Obj;
    const id = str(commit.id);
    const message = str(commit.message);
    return {
      name: String(str(b.name) || ""),
      default: String(str(b.name) || "") === String(repo.defaultBranch || ""),
      protected: b.protected === true,
      commit: id
        ? { id, shortId: id.slice(0, 7), title: message ? message.split("\n")[0] : undefined, author: str(((commit.author as Obj) || {}).name), date: str(commit.timestamp) }
        : undefined,
    } satisfies ForgeBranch;
  });
  return pageOf(items, res.headers, pageNo, perPage);
}

/* ───────────────────────────── browsing ───────────────────────────── */

export async function listTree(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  q: { ref?: string; path?: string },
  http = httpFor(cfg),
): Promise<ForgeTreeEntry[]> {
  const p = encPath(q.path || "");
  const data = await http.json<unknown>(`/repos/${repo.path}/contents${p ? "/" + p : ""}`, {
    query: q.ref ? { ref: q.ref } : {},
  });
  const arr = Array.isArray(data) ? data : [data];
  return (arr as Obj[]).map((x) => ({
    name: String(str(x.name) || ""),
    path: String(str(x.path) || ""),
    type: String(str(x.type) || "") === "dir" ? "dir" : String(str(x.type) || "") === "submodule" ? "submodule" : "file",
    size: x.size !== undefined ? Number(x.size) || undefined : undefined,
    sha: str(x.sha),
  }));
}

export async function getFile(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  q: { ref?: string; path: string },
  http = httpFor(cfg),
): Promise<ForgeFileContent> {
  const data = await http.json<Obj>(`/repos/${repo.path}/contents/${encPath(q.path)}`, {
    query: q.ref ? { ref: q.ref } : {},
  });
  const encoding = String(str(data.encoding) || "base64").toLowerCase();
  return {
    content: String(str(data.content) || "").replace(/\n/g, ""),
    encoding: encoding === "base64" ? "base64" : "utf8",
    size: Number(data.size) || 0,
    contentType: "text/plain",
  };
}

function mapCommit(raw: Obj): ForgeCommit {
  const info = (raw.commit || {}) as Obj;
  const author = (info.author || {}) as Obj;
  const sha = String(str(raw.sha) || "");
  const message = String(str(info.message) || "");
  return {
    sha,
    shortSha: sha.slice(0, 7),
    title: message.split("\n")[0] || "",
    message,
    author: str(author.name) || str(((raw.author as Obj) || {}).login),
    date: str(author.date) || str(raw.created),
    parents: Array.isArray(raw.parents) ? (raw.parents as Obj[]).map((p) => String(str(p.sha) || "")) : undefined,
  };
}

export async function listCommits(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  q: { ref?: string; path?: string; page?: number; pageSize?: number },
  http = httpFor(cfg),
): Promise<Page<ForgeCommit>> {
  const pageNo = Math.max(1, q.page || 1);
  const perPage = Math.min(50, Math.max(1, q.pageSize || 30));
  const query: Record<string, string | number> = { page: pageNo, limit: perPage };
  if (q.ref) query.sha = q.ref;
  if (q.path) query.path = q.path;
  const res = await http.req<Obj[]>(`/repos/${repo.path}/commits`, { query });
  const items = (Array.isArray(res.data) ? res.data : []).map((c) => mapCommit(c as Obj));
  return pageOf(items, res.headers, pageNo, perPage);
}

/** Split a unified diff into per-file patches with add/delete counts. */
function parseUnifiedDiff(text: string): ForgeCommitFile[] {
  const out: ForgeCommitFile[] = [];
  const chunks = String(text || "").split(/^diff --git /m).slice(1);
  for (const chunk of chunks) {
    const head = chunk.split("\n")[0] || "";
    const m = /a\/(.+?) b\/(.+)$/.exec(head);
    const path = m ? m[2] : head.split(" ").pop() || "";
    const oldPath = m && m[1] !== m[2] ? m[1] : undefined;
    const isNew = /^new file mode /m.test(chunk);
    const isDeleted = /^deleted file mode /m.test(chunk);
    const isRename = !!oldPath && /^similarity index|^rename from /m.test(chunk);
    let additions = 0;
    let deletions = 0;
    for (const line of chunk.split("\n")) {
      if (line.startsWith("+++") || line.startsWith("---")) continue;
      if (line.startsWith("+")) additions++;
      else if (line.startsWith("-")) deletions++;
    }
    out.push({
      path,
      ...(oldPath ? { oldPath } : {}),
      status: isNew ? "added" : isDeleted ? "deleted" : isRename ? "renamed" : "modified",
      additions,
      deletions,
      patch: chunk.length > 1_000_000 ? chunk.slice(0, 1_000_000) + "\n… (truncated)" : chunk,
    });
  }
  return out;
}

export async function getCommit(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  q: { sha: string },
  http = httpFor(cfg),
): Promise<ForgeCommitDetail> {
  const raw = await http.json<Obj>(`/repos/${repo.path}/git/commits/${encodeURIComponent(q.sha)}`);
  const commit = mapCommit(raw);
  let files: ForgeCommitFile[] = [];
  try {
    const res = await http.req<string>(`/repos/${repo.path}/git/commits/${encodeURIComponent(q.sha)}.diff`, {
      headers: { accept: "text/plain" },
    });
    files = parseUnifiedDiff(typeof res.data === "string" ? res.data : "").slice(0, 300);
  } catch {
    /* diff is best-effort (some instances disable it) */
  }
  const stats = (raw.stats as Obj | undefined) || undefined;
  return {
    ...commit,
    stats: stats
      ? { additions: Number(stats.additions) || 0, deletions: Number(stats.deletions) || 0, total: Number(stats.total) || files.length }
      : files.length
        ? { additions: files.reduce((n, f) => n + (f.additions || 0), 0), deletions: files.reduce((n, f) => n + (f.deletions || 0), 0), total: files.length }
        : undefined,
    files,
  };
}

/* ───────────────────────────── issues ───────────────────────────── */

function stateOf(raw: Obj): ForgeWorkItem["state"] {
  const s = String(str(raw.state) || "").toLowerCase();
  if (s === "open" || s === "opened") return "open";
  if (s === "closed") return "closed";
  return "other";
}

function labelsOf(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.map((l) => (l && typeof l === "object" ? String((l as Obj).name || "") : String(l || ""))).filter(Boolean);
}

function mapIssue(raw: Obj, scope: ForgeWorkItemScope): ForgeWorkItem {
  const user = (raw.user || raw.original_author || {}) as Obj;
  const assignees = Array.isArray(raw.assignees) ? (raw.assignees as Obj[]) : [];
  const assignee = (raw.assignee || assignees[0] || {}) as Obj;
  const number = str(raw.number) || str(raw.id) || "";
  /* The issues endpoint mixes PRs in; tag them instead of dropping them. */
  const prMeta = raw.pull_request && typeof raw.pull_request === "object" ? (raw.pull_request as Obj) : null;
  return {
    id: number,
    key: number,
    number: /^\d+$/.test(number) ? Number(number) : undefined,
    title: String(str(raw.title) || ""),
    type: prMeta ? "PR" : "Issue",
    ...(prMeta ? { kind: "pr" as const, pr: { sourceBranch: "", targetBranch: "", ...(prMeta.merged_at ? { merged: true } : {}) } } : {}),
    status: String(str(raw.state) || ""),
    state: stateOf(raw),
    assignee: str(assignee.login) || str(assignee.full_name),
    creator: str(user.login) || str(user.full_name),
    tags: labelsOf(raw.labels),
    description: str(raw.body),
    descriptionFormat: "markdown",
    createdAt: ts(raw.created_at),
    updatedAt: ts(raw.updated_at),
    webUrl: str(raw.html_url),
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
  const perPage = Math.min(50, page.pageSize || 50);
  const query: Record<string, string | number> = { page: pageNo, limit: perPage };
  const state = filter.states?.[0] || (filter.excludeTerminal ? "open" : "all");
  query.state = state;
  /* The issues endpoint returns issues and pull requests together; keep both (kind tag). */
  if (filter.keyword?.trim()) query.q = filter.keyword.trim();
  if (filter.assignee?.trim()) query.assignee = filter.assignee.trim();
  if (filter.labels?.length) query.labels = filter.labels.join(",");
  const res = await http.req<Obj[]>(`/repos/${scope.id}/issues`, { query });
  let items = (Array.isArray(res.data) ? res.data : []).map((i) => mapIssue(i as Obj, scope));
  if (filter.excludeTerminal) items = items.filter((i) => i.state !== "closed");
  return pageOf(items, res.headers, pageNo, perPage);
}

export async function getWorkItem(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  id: string,
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  return mapIssue(await http.json<Obj>(`/repos/${scope.id}/issues/${encodeURIComponent(id)}`), scope);
}

export async function listComments(
  cfg: ProviderConfig,
  item: ForgeWorkItem,
  http = httpFor(cfg),
): Promise<ForgeComment[]> {
  const raw = await http.json<Obj[]>(`/repos/${item.scope.id}/issues/${encodeURIComponent(item.key)}/comments`, {
    query: { limit: 100 },
  });
  return (Array.isArray(raw) ? raw : []).map(mapComment);
}

/* ───────────────────────────── issue writes ───────────────────────────── */

function issueState(status: string): "open" | "closed" {
  const v = status.trim().toLowerCase();
  if (["open", "opened", "reopen", "reopened"].includes(v)) return "open";
  if (["closed", "close", "done", "resolved", "completed"].includes(v)) return "closed";
  throw new ForgeHttpError(`unsupported status "${status}": this platform accepts open / closed`, { status: 400, code: "bad_request" });
}

/** Gitea labels and milestones are written as ids; resolve names first. */
async function labelIds(cfg: ProviderConfig, repoId: string, names: string[], http: Http): Promise<number[]> {
  if (!names.length) return [];
  const raw = await http.json<Obj[]>(`/repos/${repoId}/labels`, { query: { limit: 100 } });
  const byName = new Map((Array.isArray(raw) ? raw : []).map((l) => [String(str(l.name) || "").toLowerCase(), Number(l.id)]));
  const ids: number[] = [];
  const missing: string[] = [];
  for (const name of names) {
    const id = byName.get(name.toLowerCase());
    if (id === undefined) missing.push(name);
    else ids.push(id);
  }
  if (missing.length) throw new ForgeHttpError(`unknown label(s): ${missing.join(", ")}`, { status: 400, code: "bad_request" });
  return ids;
}

async function milestoneId(cfg: ProviderConfig, repoId: string, name: string, http: Http): Promise<number> {
  const raw = await http.json<Obj[]>(`/repos/${repoId}/milestones`, { query: { limit: 100 } });
  const hit = (Array.isArray(raw) ? raw : []).find((m) => String(str(m.title) || "").toLowerCase() === name.toLowerCase());
  if (!hit) throw new ForgeHttpError(`unknown milestone: ${name}`, { status: 400, code: "bad_request" });
  return Number(hit.id);
}

async function writeBody(cfg: ProviderConfig, repoId: string, patch: {
  title?: string; description?: string; status?: string; labels?: string[]; assignees?: string[]; milestone?: string | null; dueAt?: number | null;
}, http: Http): Promise<Obj> {
  const body: Obj = {};
  if (patch.title !== undefined) body.title = patch.title;
  if (patch.description !== undefined) body.body = patch.description;
  if (patch.status !== undefined) body.state = issueState(patch.status);
  if (patch.labels !== undefined) body.labels = await labelIds(cfg, repoId, patch.labels, http);
  if (patch.assignees !== undefined) body.assignees = patch.assignees;
  if (patch.milestone !== undefined) body.milestone = patch.milestone === null ? 0 : await milestoneId(cfg, repoId, patch.milestone, http);
  if (patch.dueAt !== undefined) body.due_date = patch.dueAt === null ? null : new Date(patch.dueAt).toISOString();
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
  const body = await writeBody(cfg, scope.id, {
    title,
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.labels !== undefined ? { labels: input.labels } : {}),
    ...(input.assignees !== undefined ? { assignees: input.assignees } : {}),
    ...(input.milestone !== undefined ? { milestone: input.milestone } : {}),
    ...(input.dueAt !== undefined ? { dueAt: input.dueAt } : {}),
  }, http);
  const raw = await http.json<Obj>(`/repos/${scope.id}/issues`, { method: "POST", body });
  return mapIssue(raw, scope);
}

export async function updateWorkItem(
  cfg: ProviderConfig,
  item: ForgeWorkItem,
  patch: WorkItemPatch,
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const body = await writeBody(cfg, item.scope.id, patch, http);
  if (!Object.keys(body).length) throw new ForgeHttpError("nothing to update", { status: 400, code: "bad_request" });
  const raw = await http.json<Obj>(`/repos/${item.scope.id}/issues/${encodeURIComponent(item.key)}`, { method: "PATCH", body });
  return mapIssue(raw, item.scope);
}

export async function addWorkItemComment(cfg: ProviderConfig, item: ForgeWorkItem, body: string, http = httpFor(cfg)): Promise<ForgeComment> {
  const text = body?.trim();
  if (!text) throw new ForgeHttpError("comment body is required", { status: 400, code: "bad_request" });
  const raw = await http.json<Obj>(`/repos/${item.scope.id}/issues/${encodeURIComponent(item.key)}/comments`, { method: "POST", body: { body: text } });
  return mapComment(raw);
}

export async function deleteWorkItem(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<void> {
  await http.json<unknown>(`/repos/${item.scope.id}/issues/${encodeURIComponent(item.key)}`, { method: "DELETE" });
}

function mapComment(c: Obj): ForgeComment {
  const user = (c.user || {}) as Obj;
  return {
    id: String(str(c.id) ?? ""),
    author: str(user.login) || str(user.full_name),
    body: String(str(c.body) || ""),
    bodyFormat: "markdown" as const,
    createdAt: ts(c.created_at),
    updatedAt: ts(c.updated_at),
  } satisfies ForgeComment;
}

function timelineFields(o: Obj): ForgeActivityField[] {
  const fields: ForgeActivityField[] = [];
  for (const [key, value] of Object.entries(o)) {
    const match = /^old_(.+)$/.exec(key);
    if (!match) continue;
    const current = match[1];
    const next = o[current] ?? o[`new_${current}`];
    if (value === undefined && next === undefined) continue;
    fields.push({
      label: current.replace(/_/g, " "),
      ...(value !== undefined ? { oldValue: String(value) } : {}),
      ...(next !== undefined ? { newValue: String(next) } : {}),
    });
  }
  return fields;
}

export async function listActivities(
  cfg: ProviderConfig,
  item: ForgeWorkItem,
  http = httpFor(cfg),
): Promise<ForgeActivity[]> {
  const raw = await http.json<Obj[]>(`/repos/${item.scope.id}/issues/${encodeURIComponent(item.key)}/timeline`, {
    query: { limit: 100 },
  });
  return (Array.isArray(raw) ? raw : []).map((o) => {
    const type = String(str(o.type) || "");
    const user = (o.user || {}) as Obj;
    const actor = str(user.login) || str(user.full_name);
    const created = ts(o.created_at);
    if (type === "comment") {
      return {
        id: `comment:${String(str(o.id) ?? "")}`,
        kind: "comment",
        action: "commented",
        rawAction: type,
        ...(actor ? { actor } : {}),
        ...(created !== undefined ? { createdAt: created } : {}),
        body: String(str(o.body) || ""),
        bodyFormat: "markdown",
        ...(o.html_url ? { webUrl: String(o.html_url) } : {}),
      } satisfies ForgeActivity;
    }
    const fields = timelineFields(o);
    return {
      id: `event:${String(str(o.id) ?? "")}`,
      kind: "event",
      action: type || "other",
      rawAction: type || "unknown",
      ...(actor ? { actor } : {}),
      ...(created !== undefined ? { createdAt: created } : {}),
      ...(fields.length ? { fields } : {}),
      ...(o.html_url ? { webUrl: String(o.html_url) } : {}),
    } satisfies ForgeActivity;
  });
}

export async function counts(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  seenAt: number | undefined,
  http = httpFor(cfg),
): Promise<WICounts> {
  /* One page of 50 open issues is enough for both numbers: the header gives the exact
   * open count, and the page lets us count recent updates locally (issues + PRs). */
  const res = await http.req<Obj[]>(`/repos/${scope.id}/issues`, { query: { state: "open", limit: 50 } });
  const rows = Array.isArray(res.data) ? res.data : [];
  const total = intHeader(res.headers, "x-total-count");
  const open = Math.min(total ?? rows.length, 999);
  const changed = seenAt === undefined
    ? open
    : rows.filter((i) => (ts((i as Obj).updated_at) ?? 0) > seenAt).length;
  return { open, changed, openCapped: total !== undefined ? total > 999 : false };
}

/* ───────────────────────────── pull requests ───────────────────────────── */

function repoScope(repo: ForgeRepo): ForgeWorkItemScope {
  return { kind: "repo", id: repo.path, label: repo.displayPath || repo.path };
}

function mapPullRequest(raw: Obj, scope: ForgeWorkItemScope): ForgeWorkItem {
  const item = mapIssue(raw, scope);
  const merged = raw.merged === true || raw.merged_at != null;
  const head = (raw.head || {}) as Obj;
  const base = (raw.base || {}) as Obj;
  return {
    ...item,
    type: "PR",
    kind: "pr",
    status: merged ? "merged" : item.status,
    state: merged ? "other" : item.state,
    pr: {
      sourceBranch: str(head.ref) || "",
      targetBranch: str(base.ref) || "",
      ...(raw.draft === true ? { draft: true } : {}),
      ...(merged ? { merged: true } : {}),
      mergeable: raw.mergeable === null || raw.mergeable === undefined ? null : raw.mergeable === true,
      ...(typeof raw.additions === "number" ? { additions: raw.additions } : {}),
      ...(typeof raw.deletions === "number" ? { deletions: raw.deletions } : {}),
      ...(typeof raw.changed_files === "number" ? { changedFiles: raw.changed_files } : {}),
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
  const perPage = Math.min(50, q.pageSize || 50);
  const state = q.state === "open" || q.state === "closed" ? q.state : "all";
  const res = await http.req<Obj[]>(`/repos/${repo.path}/pulls`, {
    query: { state, page: pageNo, limit: perPage, ...(q.keyword?.trim() ? { q: q.keyword.trim() } : {}) },
  });
  let items = (Array.isArray(res.data) ? res.data : []).map((i) => mapPullRequest(i, repoScope(repo)));
  if (q.author) items = items.filter((i) => (i.creator || "").toLowerCase() === q.author!.toLowerCase());
  return pageOf(items, res.headers, pageNo, perPage);
}

export async function getPullRequest(cfg: ProviderConfig, repo: ForgeRepo, id: string, http = httpFor(cfg)): Promise<ForgeWorkItem> {
  return mapPullRequest(await http.json<Obj>(`/repos/${repo.path}/pulls/${encodeURIComponent(id)}`), repoScope(repo));
}

export async function pullRequestComments(cfg: ProviderConfig, repo: ForgeRepo, id: string, http = httpFor(cfg)): Promise<ForgeComment[]> {
  const raw = await http.json<Obj[]>(`/repos/${repo.path}/issues/${encodeURIComponent(id)}/comments`, { query: { limit: 100 } });
  return (Array.isArray(raw) ? raw : []).map(mapComment);
}

export async function addPullRequestComment(cfg: ProviderConfig, repo: ForgeRepo, id: string, body: string, http = httpFor(cfg)): Promise<ForgeComment> {
  const raw = await http.json<Obj>(`/repos/${repo.path}/issues/${encodeURIComponent(id)}/comments`, { method: "POST", body: { body } });
  return mapComment(raw);
}

export async function setPullRequestState(cfg: ProviderConfig, repo: ForgeRepo, id: string, state: "open" | "closed", http = httpFor(cfg)): Promise<ForgeWorkItem> {
  const raw = await http.json<Obj>(`/repos/${repo.path}/pulls/${encodeURIComponent(id)}`, { method: "PATCH", body: { state } });
  return mapPullRequest(raw, repoScope(repo));
}

export async function mergePullRequest(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  id: string,
  input: { mergeMethod?: "merge" | "squash" | "rebase" } = {},
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  /* Gitea merge takes a `Do` body (not merge_method). */
  const method = input.mergeMethod === "squash" ? "squash" : input.mergeMethod === "rebase" ? "rebase" : "merge";
  await http.json<Obj>(`/repos/${repo.path}/pulls/${encodeURIComponent(id)}/merge`, { method: "POST", body: { Do: method } });
  return getPullRequest(cfg, repo, id, http);
}

export async function createPullRequest(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  input: { sourceBranch: string; targetBranch: string; title: string; description?: string },
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const raw = await http.json<Obj>(`/repos/${repo.path}/pulls`, {
    method: "POST",
    body: { head: input.sourceBranch, base: input.targetBranch, title: input.title, ...(input.description ? { body: input.description } : {}) },
  });
  return mapPullRequest(raw, repoScope(repo));
}

export const _internals = { parseUnifiedDiff, splitRepo };
