/**
 * CNB (cnb.cool, Tencent Cloud Native Build) adapter.
 *
 * Shape: plain REST with `Authorization: Bearer <token>`; repositories live at
 * `/<group>/<repo>` and resource groups hang off a `/-/` segment
 * (`/<repo>/-/git/branches`, `/<repo>/-/issues`, ...). Paging is `page` / `page_size`
 * with no total header, so `hasMore` falls back to "a full page came back".
 *
 * CNB is Tencent's designated successor for CODING (which stops serving 2028-09-30).
 */
import { createHttp, ForgeHttpError } from "../../server/http.ts";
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
  type WICounts,
  type WorkItemCreateInput,
  type WorkItemFilter,
  type WorkItemPatch,
} from "../../server/contract.ts";

export const DEFAULT_BASE_URL = "https://api.cnb.cool";
export const ALLOWED_HOSTS = ["api.cnb.cool"];
export const WEB_BASE = "https://cnb.cool";

type Obj = Record<string, unknown>;

export function apiBase(cfg: ProviderConfig): string {
  return (cfg.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

export function httpFor(cfg: ProviderConfig, fetchImpl?: typeof fetch): Http {
  return createHttp(apiBase(cfg), {
    headers: {
      ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}),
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

function userOf(v: unknown): string | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as Obj;
  return str(o.username) || str(o.nickname) || str(o.name);
}

function pageOf<T>(items: T[], page: number, pageSize: number): Page<T> {
  return { items, page, pageSize, hasMore: items.length === pageSize };
}

/** Repository path used by every `/…/-/…` endpoint (`group/repo`). */
function repoPathOf(repo: ForgeRepo): string {
  return String(repo.path || repo.id || "").replace(/^\/+|\/+$/g, "");
}

export async function getUser(cfg: ProviderConfig, http = httpFor(cfg)): Promise<ForgeAccount> {
  const u = await http.json<Obj>("/user");
  return {
    provider: "cnb",
    userId: String(str(u.id) ?? ""),
    username: str(u.username) || "",
    displayName: str(u.nickname) || str(u.username) || "",
    avatarUrl: str(u.avatar),
  };
}

/* ───────────────────────────── repositories ───────────────────────────── */

function mapRepo(raw: Obj): ForgeRepo & { fork?: boolean } {
  const path = String(str(raw.path) || "");
  const forkedFrom = raw.forked_from_repo && typeof raw.forked_from_repo === "object" ? (raw.forked_from_repo as Obj) : null;
  const webUrl = str(raw.web_url) || (path ? `${WEB_BASE}/${path}` : undefined);
  return {
    id: path,
    name: String(str(raw.name) || path.split("/").pop() || ""),
    path,
    displayPath: path.split("/").pop(),
    namespace: path.includes("/") ? path.split("/").slice(0, -1).join("/") : undefined,
    description: str(raw.description),
    webUrl,
    cloneHttp: path ? `${WEB_BASE}/${path}.git` : undefined,
    cloneSsh: path ? `git@cnb.cool:${path}.git` : undefined,
    archived: raw.freeze === true,
    updatedAt: ts(raw.updated_at || raw.last_updated_at),
    ...(raw.fork === true || forkedFrom ? { fork: true } : {}),
  } satisfies ForgeRepo & { fork?: boolean };
}

export async function listNamespaces(
  cfg: ProviderConfig,
  page: { page?: number; pageSize?: number; q?: string } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeNamespace>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(100, page.pageSize || 50);
  const items: ForgeNamespace[] = [];
  try {
    const me = await http.json<Obj>("/user");
    const login = str(me.username);
    if (login) items.push({ id: login, name: login, path: login, kind: "org" });
  } catch {
    /* not logged in: no personal namespace */
  }
  const groups = await http.json<Obj[]>("/user/groups", { query: { page: pageNo, page_size: perPage } }).catch(() => []);
  for (const g of Array.isArray(groups) ? groups : []) {
    const path = String(str(g.path) || str(g.name) || "");
    if (!path) continue;
    items.push({ id: path, name: String(str(g.name) || path), path, kind: "org" });
  }
  const q = page.q?.trim().toLowerCase();
  const filtered = q ? items.filter((i) => `${i.name} ${i.path}`.toLowerCase().includes(q)) : items;
  return pageOf(filtered, pageNo, perPage);
}

export async function listRepos(
  cfg: ProviderConfig,
  namespace: string | undefined,
  page: { page?: number; pageSize?: number; q?: string } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeRepo>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(100, page.pageSize || 50);
  const path = namespace ? `/${namespace}/-/repos` : "/user/repos";
  const raw = await http.json<Obj[]>(path, {
    query: {
      page: pageNo,
      page_size: perPage,
      ...(page.q ? { search: page.q } : {}),
    },
  });
  const items = (Array.isArray(raw) ? raw : []).map(mapRepo);
  return pageOf(items, pageNo, perPage);
}

export async function getRepo(cfg: ProviderConfig, id: string, http = httpFor(cfg)): Promise<ForgeRepo> {
  const raw = await http.json<Obj>(`/${String(id || "").replace(/^\/+|\/+$/g, "")}`);
  const repo = mapRepo(raw);
  try {
    const head = await http.json<Obj>(`/${repo.path}/-/git/head`);
    const name = str(head.name);
    if (name) repo.defaultBranch = name;
  } catch {
    /* head is best-effort */
  }
  return repo;
}

export async function listStarred(
  cfg: ProviderConfig,
  page: { page?: number; pageSize?: number; q?: string } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeRepo>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(100, page.pageSize || 50);
  const raw = await http.json<Obj[]>("/user/stared-repos", { query: { page: pageNo, page_size: perPage } });
  const items = (Array.isArray(raw) ? raw : []).map(mapRepo);
  const q = page.q?.trim().toLowerCase();
  const filtered = q ? items.filter((r) => `${r.path} ${r.description || ""}`.toLowerCase().includes(q)) : items;
  return pageOf(filtered, pageNo, perPage);
}

export async function listForks(
  cfg: ProviderConfig,
  page: { page?: number; pageSize?: number; q?: string } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeRepo>> {
  const p = await listRepos(cfg, undefined, page, http);
  return { ...p, items: p.items.filter((r) => (r as ForgeRepo & { fork?: boolean }).fork === true) };
  /* CNB exposes the fork origin as `forked_from_repo` on /user/repos; the list view
   * above keeps the boolean flag so an empty result never hides repositories. */
}

export async function searchRepos(
  cfg: ProviderConfig,
  q: string,
  page: { page?: number; pageSize?: number } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeRepo>> {
  if (!q.trim()) return { items: [], page: 1, pageSize: 30, hasMore: false };
  return listRepos(cfg, undefined, { page: page.page || 1, pageSize: Math.min(50, page.pageSize || 30), q: q.trim() }, http);
}

/* ───────────────────────────── git browsing ───────────────────────────── */

export async function listBranches(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  page: { page?: number; pageSize?: number; q?: string } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeBranch>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(100, page.pageSize || 50);
  let defaultBranch = repo.defaultBranch;
  if (!defaultBranch) {
    try {
      defaultBranch = str((await http.json<Obj>(`/${repoPathOf(repo)}/-/git/head`)).name);
    } catch {
      /* ignore */
    }
  }
  const raw = await http.json<Obj[]>(`/${repoPathOf(repo)}/-/git/branches`, {
    query: { page: pageNo, page_size: perPage, ...(page.q ? { query: page.q } : {}) },
  });
  const items = (Array.isArray(raw) ? raw : []).map((b) => {
    const commit = (b.commit || {}) as Obj;
    const sha = str(commit.sha);
    return {
      name: String(str(b.name) || ""),
      default: String(str(b.name) || "") === String(defaultBranch || ""),
      protected: b.protected === true,
      commit: sha ? { id: sha, shortId: sha.slice(0, 7) } : undefined,
    } satisfies ForgeBranch;
  });
  return pageOf(items, pageNo, perPage);
}

function encPath(path: string): string {
  return String(path || "").split("/").filter(Boolean).map(encodeURIComponent).join("/");
}

export async function listTree(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  q: { ref?: string; path?: string },
  http = httpFor(cfg),
): Promise<ForgeTreeEntry[]> {
  const p = encPath(q.path || "");
  const data = await http.json<Obj>(`/${repoPathOf(repo)}/-/git/contents${p ? "/" + p : ""}`, {
    query: q.ref ? { ref: q.ref } : {},
  });
  if (String(str(data.type) || "") === "tree") {
    const entries = Array.isArray(data.entries) ? (data.entries as Obj[]) : [];
    return entries.map((x) => ({
      name: String(str(x.name) || ""),
      path: String(str(x.path) || ""),
      type: String(str(x.type) || "") === "tree" ? "dir" : String(str(x.type) || "") === "submodule" ? "submodule" : "file",
      sha: str(x.sha),
    }));
  }
  return [{
    name: String(str(data.name) || ""),
    path: String(str(data.path) || ""),
    type: "file",
    size: Number(data.size) || undefined,
    sha: str(data.sha),
  }];
}

export async function getFile(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  q: { ref?: string; path: string },
  http = httpFor(cfg),
): Promise<ForgeFileContent> {
  const data = await http.json<Obj>(`/${repoPathOf(repo)}/-/git/contents/${encPath(q.path)}`, {
    query: q.ref ? { ref: q.ref } : {},
  });
  return {
    content: String(str(data.content) || ""),
    encoding: String(str(data.encoding) || "base64").toLowerCase() === "base64" ? "base64" : "utf8",
    size: Number(data.size) || 0,
    contentType: "text/plain",
  };
}

function mapCommit(raw: Obj): ForgeCommit {
  const info = (raw.commit || {}) as Obj;
  const signature = (info.author || raw.author || {}) as Obj;
  const sha = String(str(raw.sha) || "");
  const message = String(str(info.message) || "");
  return {
    sha,
    shortSha: sha.slice(0, 7),
    title: message.split("\n")[0] || "",
    message,
    author: str(signature.name) || userOf(raw.author),
    date: str(signature.date),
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
  const perPage = Math.min(100, Math.max(1, q.pageSize || 30));
  const raw = await http.json<Obj[]>(`/${repoPathOf(repo)}/-/git/commits`, {
    query: {
      page: pageNo,
      page_size: perPage,
      ...(q.ref ? { sha: q.ref } : {}),
      // CNB's commit list has no path filter; file history falls back to branch history.
    },
  });
  const items = (Array.isArray(raw) ? raw : []).map(mapCommit);
  return pageOf(items, pageNo, perPage);
}

const DIFF_STATUS: Record<string, ForgeCommitFile["status"]> = {
  add: "added",
  added: "added",
  modify: "modified",
  modified: "modified",
  delete: "deleted",
  deleted: "deleted",
  rename: "renamed",
  renamed: "renamed",
  copy: "added",
  copied: "added",
};

export async function getCommit(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  q: { sha: string },
  http = httpFor(cfg),
): Promise<ForgeCommitDetail> {
  const base = `/${repoPathOf(repo)}/-/git`;
  const raw = await http.json<Obj>(`${base}/commits/${encodeURIComponent(q.sha)}`);
  const commit = mapCommit(raw);
  const toFiles = (rawFiles: Obj[]): ForgeCommitFile[] => rawFiles.slice(0, 300).map((f) => {
        const patch = String(str(f.patch) || "");
        return {
          path: String(str(f.path) || str(f.name) || ""),
          oldPath: str(f.previous_filename),
          status: DIFF_STATUS[String(str(f.status) || "").toLowerCase()] || "unknown",
          additions: Number(f.additions) || 0,
          deletions: Number(f.deletions) || 0,
          patch: patch ? (patch.length > 1_000_000 ? patch.slice(0, 1_000_000) + "\n… (truncated)" : patch) : undefined,
        } satisfies ForgeCommitFile;
      });

  /* Newer CNB versions inline `files` + `stats` in the commit payload; older ones do not,
   * so fall back to comparing against the first parent. */
  let files: ForgeCommitFile[] = Array.isArray(raw.files) ? toFiles(raw.files as Obj[]) : [];
  const parent = commit.parents?.[0];
  if (!files.length && parent) {
    try {
      const cmp = await http.json<Obj>(`${base}/compare/${encodeURIComponent(parent)}...${encodeURIComponent(commit.sha)}`);
      files = toFiles(Array.isArray(cmp.files) ? (cmp.files as Obj[]) : []);
    } catch {
      /* diff is best-effort */
    }
  }
  const apiStats = raw.stats && typeof raw.stats === "object" ? (raw.stats as Obj) : null;
  return {
    ...commit,
    stats: apiStats
      ? { additions: Number(apiStats.additions) || 0, deletions: Number(apiStats.deletions) || 0, total: Number(apiStats.total) || files.length }
      : files.length
        ? { additions: files.reduce((n, f) => n + (f.additions || 0), 0), deletions: files.reduce((n, f) => n + (f.deletions || 0), 0), total: files.length }
        : undefined,
    files,
  };
}

/* ───────────────────────────── issues ───────────────────────────── */

function stateOf(raw: Obj): ForgeWorkItem["state"] {
  const s = String(str(raw.state) || "").toLowerCase();
  if (s === "open" || s === "opened" || s === "reopen") return "open";
  if (s === "closed" || s === "completed" || s === "done") return "closed";
  return "other";
}

function labelsOf(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.map((l) => (l && typeof l === "object" ? String((l as Obj).name || "") : String(l || ""))).filter(Boolean);
}

function mapIssue(raw: Obj, scope: ForgeWorkItemScope): ForgeWorkItem {
  const number = raw.number != null ? String(raw.number) : "";
  const assignees = Array.isArray(raw.assignees) ? (raw.assignees as Obj[]) : [];
  const webUrl = scope.id && number ? `${WEB_BASE}/${scope.id}/issues/${number}` : undefined;
  return {
    id: number || String(str(raw.id) || ""),
    key: number,
    number: number && /^\d+$/.test(number) ? Number(number) : undefined,
    title: String(str(raw.title) || ""),
    type: "Issue",
    status: String(str(raw.state) || ""),
    state: stateOf(raw),
    assignee: assignees.length ? userOf(assignees[0]) : userOf(raw.assignee),
    creator: userOf(raw.author),
    priority: str(raw.priority),
    tags: labelsOf(raw.labels),
    description: str(raw.body),
    descriptionFormat: "markdown",
    createdAt: ts(raw.created_at),
    updatedAt: ts(raw.updated_at),
    webUrl,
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
  const state = filter.states?.[0] || (filter.excludeTerminal ? "open" : undefined);
  const raw = await http.json<Obj[]>(`/${scope.id}/-/issues`, {
    query: {
      page: pageNo,
      page_size: perPage,
      ...(state ? { state } : {}),
      ...(filter.keyword?.trim() ? { keyword: filter.keyword.trim() } : {}),
      ...(filter.labels?.length ? { labels: filter.labels.join(",") } : {}),
      ...(filter.assignee ? { assignees: filter.assignee } : {}),
    },
  });
  let items = (Array.isArray(raw) ? raw : []).map((i) => mapIssue(i, scope));
  if (filter.excludeTerminal) items = items.filter((i) => i.state !== "closed");
  return pageOf(items, pageNo, perPage);
}

export async function getWorkItem(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  id: string,
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const raw = await http.json<Obj>(`/${scope.id}/-/issues/${encodeURIComponent(id)}`);
  return mapIssue(raw, scope);
}

export async function listComments(
  cfg: ProviderConfig,
  item: ForgeWorkItem,
  http = httpFor(cfg),
): Promise<ForgeComment[]> {
  const raw = await http.json<Obj[]>(`/${item.scope.id}/-/issues/${encodeURIComponent(item.key)}/comments`, {
    query: { page: 1, page_size: 100 },
  });
  return (Array.isArray(raw) ? raw : []).map((c) => ({
    id: String(str(c.id) ?? ""),
    author: userOf(c.author),
    body: String(str(c.body) || ""),
    bodyFormat: "markdown" as const,
    createdAt: ts(c.created_at),
    updatedAt: ts(c.updated_at),
  }));
}

function payloadOf(value: unknown): Obj {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : {};
}

/* ───────────────────────────── issue writes ───────────────────────────── */

function issueState(status: string): "open" | "closed" {
  const v = status.trim().toLowerCase();
  if (["open", "opened", "reopen", "reopened"].includes(v)) return "open";
  if (["closed", "close", "done", "resolved", "completed"].includes(v)) return "closed";
  throw new ForgeHttpError(`unsupported status "${status}": CNB accepts open / closed`, { status: 400, code: "bad_request" });
}

function issueWriteBody(patch: { title?: string; description?: string; status?: string; labels?: string[]; assignees?: string[] }): Obj {
  const body: Obj = {};
  if (patch.title !== undefined) body.title = patch.title;
  if (patch.description !== undefined) body.body = patch.description;
  if (patch.status !== undefined) body.state = issueState(patch.status);
  if (patch.labels !== undefined) body.labels = patch.labels;
  if (patch.assignees !== undefined) body.assignees = patch.assignees;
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
  const body = issueWriteBody({
    title,
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.labels !== undefined ? { labels: input.labels } : {}),
    ...(input.assignees !== undefined ? { assignees: input.assignees } : {}),
  });
  const raw = await http.json<Obj>(`/${scope.id}/-/issues`, { method: "POST", body });
  return mapIssue(raw, scope);
}

export async function updateWorkItem(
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
  const raw = await http.json<Obj>(`/${item.scope.id}/-/issues/${encodeURIComponent(item.key)}`, { method: "PATCH", body });
  return mapIssue(raw, item.scope);
}

export async function addWorkItemComment(cfg: ProviderConfig, item: ForgeWorkItem, body: string, http = httpFor(cfg)): Promise<ForgeComment> {
  const text = body?.trim();
  if (!text) throw new ForgeHttpError("comment body is required", { status: 400, code: "bad_request" });
  const raw = await http.json<Obj>(`/${item.scope.id}/-/issues/${encodeURIComponent(item.key)}/comments`, {
    method: "POST",
    body: { body: text },
  });
  return { id: String(str(raw.id) ?? ""), author: userOf(raw.author), body: String(str(raw.body) || text), bodyFormat: "markdown", createdAt: ts(raw.created_at) };
}

function activityTime(row: Obj): number | undefined {
  const value = row.submitted_at ?? row.created_at;
  const parsed = ts(value);
  if (parsed === undefined || !Number.isFinite(parsed) || parsed < 1_000_000_000_000) return undefined;
  return parsed;
}

export async function listActivities(
  cfg: ProviderConfig,
  item: ForgeWorkItem,
  http = httpFor(cfg),
): Promise<ForgeActivity[]> {
  const path = `/${item.scope.id}/-/issues/${encodeURIComponent(item.key)}/activities`;
  const rows: Obj[] = [];
  for (let page = 1; page <= 2; page++) {
    const raw = await http.json<Obj[]>(path, { query: { page, page_size: 100 } });
    if (!Array.isArray(raw) || raw.length === 0) break;
    rows.push(...raw);
    if (raw.length < 100) break;
  }
  return rows.map((o) => {
    const type = String(str(o.type) || "");
    const actorObj = payloadOf(o.actor);
    const actor = str(actorObj.nickname) || str(actorObj.username);
    const created = activityTime(o);
    const payload = payloadOf(o.payload);
    if (type === "commented") {
      const commentId = String(str(payload.comment_id) ?? str(o.id) ?? "");
      return {
        id: `comment:${commentId}`,
        kind: "comment",
        action: "commented",
        rawAction: type,
        ...(actor ? { actor } : {}),
        ...(created !== undefined ? { createdAt: created } : {}),
        body: String(str(payload.body) || ""),
        bodyFormat: "markdown",
      } satisfies ForgeActivity;
    }
    const fields: ForgeActivityField[] = [];
    if (type === "title") {
      fields.push({ label: "title", oldValue: str(payload.old_title), newValue: str(payload.new_title) });
    } else if (type === "assign") {
      if (payload.add_assignee) fields.push({ label: "assignee", newValue: String(payload.add_assignee) });
      if (payload.remove_assignee) fields.push({ label: "assignee", oldValue: String(payload.remove_assignee) });
    } else if (payload.resource_title) {
      fields.push({ label: "reference", newValue: String(payload.resource_title) });
    }
    return {
      id: `event:${String(str(o.id) ?? "")}`,
      kind: "event",
      action: type || "other",
      rawAction: type || "unknown",
      ...(actor ? { actor } : {}),
      ...(created !== undefined ? { createdAt: created } : {}),
      ...(fields.length ? { fields } : {}),
    } satisfies ForgeActivity;
  });
}

export async function counts(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  seenAt: number | undefined,
  http = httpFor(cfg),
): Promise<WICounts> {
  const MAX_PAGES = 3;
  let open = 0;
  let changed = 0;
  let capped = false;
  for (let page = 1; page <= MAX_PAGES; page++) {
    /* CNB rejects an unsupported `order_by` with 400 — the endpoint already sorts by
     * last activity, which is what the badge needs. */
    const raw = await http.json<Obj[]>(`/${scope.id}/-/issues`, {
      query: { page, page_size: 100, state: "open" },
    });
    const items = Array.isArray(raw) ? raw : [];
    for (const i of items) {
      open++;
      if (seenAt !== undefined && (ts(i.updated_at) ?? 0) > seenAt) changed++;
    }
    if (items.length < 100) break;
    if (page === MAX_PAGES) capped = true;
  }
  return { open, changed: seenAt !== undefined ? changed : open, openCapped: capped };
}
