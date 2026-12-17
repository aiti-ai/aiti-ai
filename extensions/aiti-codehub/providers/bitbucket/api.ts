/**
 * Bitbucket Cloud adapter (read-only: workspaces / repos / branches / issues / browsing).
 *
 * API v2 (`https://api.bitbucket.org/2.0`), cursor pagination (`values` + `next`).
 * Auth is HTTP Basic with an Atlassian account email plus an **API token** (app passwords
 * were retired on 2025-09-09):
 *
 *   authorization: Basic base64(username:token)
 *
 * Note: the global `/2.0/repositories` and `/2.0/teams` endpoints were removed, so
 * repositories are always listed through a workspace (`/2.0/repositories/{workspace}`).
 */
import { ForgeHttpError, createHttp } from "../../server/http.ts";
import {
  type ForgeAccount,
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

export const DEFAULT_BASE_URL = "https://api.bitbucket.org/2.0";
export const ALLOWED_HOSTS = ["api.bitbucket.org"];

type Obj = Record<string, unknown>;

export function apiBase(cfg: ProviderConfig): string {
  return (cfg.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

export function httpFor(cfg: ProviderConfig, fetchImpl?: typeof fetch): Http {
  const user = String(cfg.username || "").trim();
  const token = String(cfg.token || "").trim();
  const basic = user && token ? `Basic ${Buffer.from(`${user}:${token}`).toString("base64")}` : "";
  return createHttp(apiBase(cfg), {
    headers: {
      ...(basic ? { authorization: basic } : {}),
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

function splitRepo(path: string): { ws: string; slug: string } {
  const parts = String(path || "").split("/");
  const slug = parts.pop() || "";
  return { ws: parts.join("/"), slug };
}

/** Cursor page: `{values, next}`. `next` is an absolute URL on the same origin. */
function cursorPage<T>(body: { values?: T[]; next?: string } | null, page: number, pageSize: number): Page<T> {
  const items = Array.isArray(body?.values) ? body!.values! : [];
  return { items, page, pageSize, hasMore: !!body?.next };
}

function linkOf(raw: Obj, key: string): string | undefined {
  const links = (raw.links || {}) as Obj;
  const entry = links[key] as Obj | undefined;
  return entry ? str(entry.href) : undefined;
}

export async function getUser(cfg: ProviderConfig, http = httpFor(cfg)): Promise<ForgeAccount> {
  if (!String(cfg.username || "").trim()) {
    throw new ForgeHttpError("Bitbucket needs the Atlassian account email next to the API token", { code: "auth" });
  }
  let u: Obj;
  try {
    u = await http.json<Obj>("/user");
  } catch (e) {
    if ((e as { code?: string })?.code === "auth") {
      throw new ForgeHttpError("Bitbucket rejected the credentials: use an Atlassian API token (app passwords are retired) with the account email", {
        code: "auth",
        status: (e as { status?: number }).status,
      });
    }
    throw e;
  }
  return {
    provider: "bitbucket",
    userId: String(str(u.uuid) ?? ""),
    username: str(u.username) || "",
    displayName: str(u.display_name) || str(u.username) || "",
    avatarUrl: linkOf(u, "avatar"),
  };
}

function mapRepo(raw: Obj): ForgeRepo {
  const full = String(str(raw.full_name) || "");
  const workspace = (raw.workspace || {}) as Obj;
  const mainbranch = (raw.mainbranch || {}) as Obj;
  const clone = Array.isArray(raw.links && (raw.links as Obj).clone)
    ? ((raw.links as Obj).clone as Obj[])
    : [];
  const cloneHttp = clone.find((c) => str(c.name) === "https")?.href;
  const cloneSsh = clone.find((c) => str(c.name) === "ssh")?.href;
  return {
    id: full,
    name: String(str(raw.slug) || full.split("/").pop() || ""),
    path: full,
    displayPath: str(raw.name),
    namespace: str(workspace.slug) || (full.includes("/") ? full.split("/")[0] : undefined),
    description: str(raw.description),
    defaultBranch: str(mainbranch.name),
    webUrl: linkOf(raw, "html"),
    cloneHttp: cloneHttp ? String(cloneHttp) : undefined,
    cloneSsh: cloneSsh ? String(cloneSsh) : undefined,
    updatedAt: ts(raw.updated_on),
  };
}

export async function listNamespaces(
  cfg: ProviderConfig,
  page: { page?: number; pageSize?: number; q?: string } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeNamespace>> {
  const pageSize = Math.min(100, page.pageSize || 50);
  const items: ForgeNamespace[] = [];
  try {
    const me = await http.json<Obj>("/user");
    const username = str(me.username);
    if (username) items.push({ id: username, name: str(me.display_name) || username, path: username, kind: "org" });
  } catch {
    /* token without account read: workspaces still work */
  }
  const res = await http.req<{ values?: Obj[] }>("/user/workspaces", { query: { pagelen: pageSize } });
  for (const entry of Array.isArray(res.data?.values) ? res.data!.values! : []) {
    const ws = (entry.workspace || {}) as Obj;
    const slug = str(ws.slug);
    if (!slug) continue;
    if (items.some((i) => i.id === slug)) continue;
    items.push({ id: slug, name: str(ws.name) || slug, path: slug, kind: "org" });
  }
  const q = page.q?.trim().toLowerCase();
  const filtered = q ? items.filter((n) => `${n.id} ${n.name}`.toLowerCase().includes(q)) : items;
  return { items: filtered, page: 1, pageSize, hasMore: false };
}

export async function listRepos(
  cfg: ProviderConfig,
  namespace: string | undefined,
  page: { page?: number; pageSize?: number; q?: string } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeRepo>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(100, page.pageSize || 50);
  let ws = namespace?.trim();
  if (!ws) {
    const me = await http.json<Obj>("/user");
    ws = str(me.username);
    if (!ws) throw new Error("Bitbucket needs a workspace (or an account that can read /user)");
  }
  const query: Record<string, string | number> = { pagelen: perPage, page: pageNo, sort: "-updated_on" };
  if (page.q?.trim()) query.q = `name~"${page.q.trim().replace(/"/g, "")}"`;
  const res = await http.req<{ values?: Obj[]; next?: string }>(`/repositories/${encodeURIComponent(ws)}`, { query });
  const page0 = cursorPage(res.data || null, pageNo, perPage);
  return { ...page0, items: page0.items.map((raw) => mapRepo(raw as Obj)) };
}

export async function getRepo(cfg: ProviderConfig, id: string, http = httpFor(cfg)): Promise<ForgeRepo> {
  return mapRepo(await http.json<Obj>(`/repositories/${id}`));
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

export async function listBranches(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  page: { page?: number; pageSize?: number; q?: string } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeBranch>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(100, page.pageSize || 50);
  const query: Record<string, string | number> = { pagelen: perPage, page: pageNo };
  if (page.q?.trim()) query.q = `name~"${page.q.trim().replace(/"/g, "")}"`;
  const res = await http.req<{ values?: Obj[]; next?: string }>(`/repositories/${repo.path}/refs/branches`, { query });
  const items = (Array.isArray(res.data?.values) ? res.data!.values! : []).map((b) => {
    const target = (b.target || {}) as Obj;
    const hash = str(target.hash);
    const author = (target.author || {}) as Obj;
    return {
      name: String(str(b.name) || ""),
      default: String(str(b.name) || "") === String(repo.defaultBranch || ""),
      /* Cloud reports branch restrictions through a separate settings endpoint; keep false. */
      protected: false,
      commit: hash
        ? {
            id: hash,
            shortId: hash.slice(0, 7),
            title: str(target.message) ? String(target.message).split("\n")[0] : undefined,
            author: str(author.raw) ? String(author.raw).replace(/\s*<[^>]*>$/, "") : undefined,
            date: str(target.date),
          }
        : undefined,
    } satisfies ForgeBranch;
  });
  return { items, page: pageNo, pageSize: perPage, hasMore: !!res.data?.next };
}

/* ───────────────────────────── browsing ───────────────────────────── */

export async function listTree(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  q: { ref?: string; path?: string },
  http = httpFor(cfg),
): Promise<ForgeTreeEntry[]> {
  const ref = q.ref || repo.defaultBranch || "HEAD";
  const p = encPath(q.path || "");
  const path = `/repositories/${repo.path}/src/${encodeURIComponent(ref)}${p ? "/" + p : ""}`;
  const data = await http.json<unknown>(path, { query: { format: "meta", pagelen: 100 } });
  const rows = Array.isArray(data) ? data : ((data as Obj)?.values as Obj[] | undefined) || [];
  return rows.map((x) => ({
    name: String(str(x.path) || "").split("/").pop() || "",
    path: String(str(x.path) || ""),
    type: String(str(x.type) || "") === "commit_directory" ? "dir" : "file",
    size: x.size !== undefined ? Number(x.size) || undefined : undefined,
  }));
}

export async function getFile(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  q: { ref?: string; path: string },
  http = httpFor(cfg),
): Promise<ForgeFileContent> {
  const ref = q.ref || repo.defaultBranch || "HEAD";
  const path = `/repositories/${repo.path}/src/${encodeURIComponent(ref)}/${encPath(q.path)}`;
  const res = await http.req<Uint8Array | string>(path, { headers: { accept: "*/*" }, binary: true });
  const bytes = res.bytes || (typeof res.data === "string" ? new TextEncoder().encode(res.data) : new Uint8Array(0));
  return {
    content: Buffer.from(bytes).toString("base64"),
    encoding: "base64",
    size: bytes.byteLength,
    contentType: String(res.headers.get("content-type") || "application/octet-stream").split(";")[0],
  };
}

function mapCommit(raw: Obj): ForgeCommit {
  const sha = String(str(raw.hash) || "");
  const message = String(str(raw.message) || "");
  const author = (raw.author || {}) as Obj;
  const rawAuthor = str(author.raw);
  return {
    sha,
    shortSha: sha.slice(0, 7),
    title: message.split("\n")[0] || "",
    message,
    author: rawAuthor ? rawAuthor.replace(/\s*<[^>]*>$/, "") : displayName(author.user),
    date: str(raw.date),
    parents: Array.isArray(raw.parents) ? (raw.parents as Obj[]).map((p) => String(str(p.hash) || "")) : undefined,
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
  const ref = q.ref || repo.defaultBranch || "HEAD";
  const query: Record<string, string | number> = { pagelen: perPage, page: pageNo };
  if (q.path) query.path = q.path;
  const res = await http.req<{ values?: Obj[]; next?: string }>(`/repositories/${repo.path}/commits/${encodeURIComponent(ref)}`, { query });
  const items = (Array.isArray(res.data?.values) ? res.data!.values! : []).map((c) => mapCommit(c as Obj));
  return { items, page: pageNo, pageSize: perPage, hasMore: !!res.data?.next };
}

const BB_STATUS: Record<string, ForgeCommitFile["status"]> = {
  added: "added",
  removed: "deleted",
  deleted: "deleted",
  modified: "modified",
  renamed: "renamed",
};

export async function getCommit(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  q: { sha: string },
  http = httpFor(cfg),
): Promise<ForgeCommitDetail> {
  const raw = await http.json<Obj>(`/repositories/${repo.path}/commit/${encodeURIComponent(q.sha)}`);
  const commit = mapCommit(raw);
  let files: ForgeCommitFile[] = [];
  try {
    const res = await http.req<{ values?: Obj[]; next?: string }>(`/repositories/${repo.path}/diffstat/${encodeURIComponent(commit.sha)}`, {
      query: { pagelen: 100 },
    });
    const rows = Array.isArray(res.data?.values) ? res.data!.values! : [];
    files = rows.slice(0, 300).map((f) => {
      const oldPath = f.old ? str((f.old as Obj).path) : undefined;
      const newPath = f.new ? str((f.new as Obj).path) : undefined;
      return {
        path: newPath || oldPath || "",
        ...(oldPath && oldPath !== newPath ? { oldPath } : {}),
        status: BB_STATUS[String(str(f.status) || "")] || "unknown",
        additions: Number(f.lines_added) || 0,
        deletions: Number(f.lines_removed) || 0,
      } satisfies ForgeCommitFile;
    });
  } catch {
    /* diffstat is best-effort */
  }
  return {
    ...commit,
    stats: files.length
      ? { additions: files.reduce((n, f) => n + (f.additions || 0), 0), deletions: files.reduce((n, f) => n + (f.deletions || 0), 0), total: files.length }
      : undefined,
    files,
  };
}

/* ───────────────────────────── issues ───────────────────────────── */

const CLOSED_STATES = new Set(["resolved", "closed", "invalid", "duplicate", "wontfix"]);

function stateOf(raw: Obj): ForgeWorkItem["state"] {
  const s = String(str(raw.state) || "").toLowerCase();
  if (CLOSED_STATES.has(s)) return "closed";
  if (s === "new" || s === "open" || s === "on hold") return "open";
  return "other";
}

function labelsOf(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((l) => {
      if (typeof l === "string") return l;
      if (l && typeof l === "object") return String((l as Obj).name || "");
      return "";
    })
    .filter(Boolean);
}

function displayName(v: unknown): string | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as Obj;
  return str(o.display_name) || str(o.nickname) || str(o.username);
}

function mapIssue(raw: Obj, scope: ForgeWorkItemScope): ForgeWorkItem {
  const id = str(raw.id) || "";
  const content = (raw.content || {}) as Obj;
  const kind = String(str(raw.kind) || "bug");
  return {
    id,
    key: id,
    number: /^\d+$/.test(id) ? Number(id) : undefined,
    title: String(str(raw.title) || ""),
    type: kind === "enhancement" ? "Enhancement" : kind === "proposal" ? "Proposal" : kind === "task" ? "Task" : "Bug",
    status: String(str(raw.state) || ""),
    state: stateOf(raw),
    assignee: displayName(raw.assignee),
    creator: displayName(raw.reporter),
    tags: labelsOf(raw.labels),
    description: str(content.raw),
    descriptionFormat: "markdown",
    createdAt: ts(raw.created_on),
    updatedAt: ts(raw.updated_on),
    webUrl: linkOf(raw, "html"),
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
  const q: string[] = [];
  if (state === "open") q.push('state="new" OR state="open" OR state="on hold"');
  else if (state === "closed") q.push('state="resolved" OR state="closed" OR state="invalid" OR state="duplicate" OR state="wontfix"');
  if (filter.keyword?.trim()) q.push(`title~"${filter.keyword.trim().replace(/"/g, "")}"`);
  const query: Record<string, string | number> = { pagelen: perPage, page: pageNo };
  if (q.length) query.q = q.map((x) => (x.includes(" OR ") ? `(${x})` : x)).join(" AND ");
  const res = await http.req<{ values?: Obj[]; next?: string }>(`/repositories/${scope.id}/issues`, { query });
  let items = (Array.isArray(res.data?.values) ? res.data!.values! : []).map((i) => mapIssue(i as Obj, scope));
  if (filter.excludeTerminal) items = items.filter((i) => i.state !== "closed");
  if (filter.assignee?.trim()) {
    const want = filter.assignee.trim().toLowerCase();
    items = items.filter((i) => String(i.assignee || "").toLowerCase() === want);
  }
  if (filter.labels?.length) {
    const want = filter.labels.map((l) => l.toLowerCase());
    items = items.filter((i) => want.every((w) => i.tags.some((t) => t.toLowerCase() === w)));
  }
  return { items, page: pageNo, pageSize: perPage, hasMore: !!res.data?.next };
}

export async function getWorkItem(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  id: string,
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  return mapIssue(await http.json<Obj>(`/repositories/${scope.id}/issues/${encodeURIComponent(id)}`), scope);
}

export async function listComments(
  cfg: ProviderConfig,
  item: ForgeWorkItem,
  http = httpFor(cfg),
): Promise<ForgeComment[]> {
  const res = await http.req<{ values?: Obj[]; next?: string }>(`/repositories/${item.scope.id}/issues/${encodeURIComponent(item.key)}/comments`, {
    query: { pagelen: 100 },
  });
  const rows = Array.isArray(res.data?.values) ? res.data!.values! : [];
  return rows.map((c) => {
    const content = (c.content || {}) as Obj;
    return {
      id: String(str(c.id) ?? ""),
      author: displayName(c.user),
      body: String(str(content.raw) || ""),
      bodyFormat: "markdown" as const,
      createdAt: ts(c.created_on),
      updatedAt: ts(c.updated_on),
    } satisfies ForgeComment;
  });
}

/* ───────────────────────────── issue writes ───────────────────────────── */

const BB_STATES = ["new", "open", "resolved", "on hold", "closed", "invalid", "duplicate", "wontfix"];

function issueState(status: string): string {
  const v = status.trim().toLowerCase();
  if (["open", "opened", "reopen", "reopened"].includes(v)) return "open";
  if (["closed", "close", "done", "resolved", "completed"].includes(v)) return "resolved";
  const native = BB_STATES.find((s) => s === v);
  if (native) return native;
  throw new ForgeHttpError(`unsupported status "${status}": Bitbucket accepts ${BB_STATES.join(" / ")}`, { status: 400, code: "bad_request" });
}

function issueWriteBody(patch: { title?: string; description?: string; status?: string; type?: string; priority?: string | null }): Obj {
  const body: Obj = {};
  if (patch.title !== undefined) body.title = patch.title;
  if (patch.description !== undefined) body.content = { raw: patch.description };
  if (patch.status !== undefined) body.state = issueState(patch.status);
  if (patch.type !== undefined) body.kind = patch.type.toLowerCase();
  if (patch.priority !== undefined) body.priority = patch.priority === null ? undefined : patch.priority;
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
    ...(input.type !== undefined ? { type: input.type } : {}),
    ...(input.priority !== undefined ? { priority: input.priority } : {}),
  });
  const raw = await http.json<Obj>(`/repositories/${scope.id}/issues`, { method: "POST", body });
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
    ...(patch.type !== undefined ? { type: patch.type } : {}),
    ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
  });
  if (!Object.keys(body).length) throw new ForgeHttpError("nothing to update", { status: 400, code: "bad_request" });
  const raw = await http.json<Obj>(`/repositories/${item.scope.id}/issues/${encodeURIComponent(item.key)}`, { method: "PUT", body });
  return mapIssue(raw, item.scope);
}

export async function addWorkItemComment(cfg: ProviderConfig, item: ForgeWorkItem, body: string, http = httpFor(cfg)): Promise<ForgeComment> {
  const text = body?.trim();
  if (!text) throw new ForgeHttpError("comment body is required", { status: 400, code: "bad_request" });
  const raw = await http.json<Obj>(`/repositories/${item.scope.id}/issues/${encodeURIComponent(item.key)}/comments`, {
    method: "POST",
    body: { content: { raw: text } },
  });
  const content = (raw.content || {}) as Obj;
  return { id: String(str(raw.id) ?? ""), author: displayName(raw.user), body: String(str(content.raw) || text), bodyFormat: "markdown", createdAt: ts(raw.created_on) };
}

export async function deleteWorkItem(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<void> {
  await http.json<unknown>(`/repositories/${item.scope.id}/issues/${encodeURIComponent(item.key)}`, { method: "DELETE" });
}

export async function counts(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  seenAt: number | undefined,
  http = httpFor(cfg),
): Promise<WICounts> {
  const res = await http.req<{ values?: Obj[]; size?: number; next?: string }>(`/repositories/${scope.id}/issues`, {
    query: { pagelen: 50, q: 'state="new" OR state="open" OR state="on hold"' },
  });
  const rows = Array.isArray(res.data?.values) ? res.data!.values! : [];
  const size = typeof res.data?.size === "number" ? res.data.size : undefined;
  const open = size !== undefined ? Math.min(size, 999) : rows.length;
  let changed = open;
  if (seenAt !== undefined) changed = rows.filter((i) => (ts(i.updated_on) ?? 0) > seenAt).length;
  return { open, changed, openCapped: size !== undefined ? size > 999 : !!res.data?.next };
}

export const _internals = { splitRepo, cursorPage };
