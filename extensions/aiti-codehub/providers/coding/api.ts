/**
 * CODING (Tencent Cloud CODING DevOps) adapter.
 *
 * Shape: every call is `POST <base>` with an `Action` in the JSON body; the payload is
 * wrapped in `{"Response": {...}}` and **errors also arrive with HTTP 200**
 * (`{"Response":{"Error":{"Code","Message"}}}`), so `call()` unwraps and rethrows.
 *
 * Structure: team → project (collaboration work items) → depot (code repositories).
 * repositories live under a project, and every repository call keys on the numeric
 * `DepotId` (depot paths are not used: they differ between personal/organisation repos).
 *
 * ⚠ CODING sunsets on 2028-09-30 (standard plan retired 2025-09-01, sales stopped
 * 2025-09-30); Tencent points users at CNB (see the `cnb` provider) as the successor.
 */
import { ForgeHttpError, createHttp } from "../../server/http.ts";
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
  type ForgeMR,
  type ForgeNamespace,
  type ForgeProject,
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

export const DEFAULT_BASE_URL = "https://e.coding.net/open-api";
export const ALLOWED_HOSTS = ["e.coding.net"];

export function apiBase(cfg: ProviderConfig): string {
  return (cfg.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

export function httpFor(cfg: ProviderConfig, fetchImpl?: typeof fetch): Http {
  return createHttp(apiBase(cfg), {
    headers: {
      ...(cfg.token ? { authorization: `token ${cfg.token}` } : {}),
      "user-agent": "aiti-codehub",
      "content-type": "application/json",
    },
    fetchImpl,
  });
}

type Obj = Record<string, unknown>;

interface CodingError {
  Code?: string;
  Message?: string;
}

function errorCodeOf(code: string): ForgeHttpError["code"] {
  if (/AuthFailure|Unauthorized|InvalidAuthorization/i.test(code)) return "auth";
  if (/Forbidden|AccessDenied|Denied/i.test(code)) return "forbidden";
  if (/NotFound|NotExist/i.test(code)) return "not_found";
  if (/LimitExceeded|RateLimit|TooMany/i.test(code)) return "rate_limited";
  if (/Invalid|Missing|BadRequest/i.test(code)) return "bad_request";
  return "unknown";
}

/** One Action call: unwraps `Response`, turns `Response.Error` into a ForgeHttpError. */
async function call<T = Obj>(http: Http, action: string, body: Obj = {}): Promise<T> {
  const res = await http.req<{ Response?: Obj }>("", { method: "POST", body: { Action: action, ...body } });
  const raw = res.data as Obj | null;
  const payload = (raw && typeof raw === "object" && "Response" in raw ? (raw.Response as Obj) : raw) || {};
  const err = payload.Error as CodingError | undefined;
  if (err) {
    const code = String(err.Code || "");
    const message = (code === "ProjectIssueNotInit" || String(err.Message || "") === "ProjectIssueNotInit")
      ? "This CODING project has no work-items module enabled (ProjectIssueNotInit)"
      : String(err.Message || code || "CODING API error");
    throw new ForgeHttpError(message, {
      code: errorCodeOf(code),
      body: { code, action },
    });
  }
  return payload as T;
}

function ts(v: unknown): number | undefined {
  if (v === null || v === undefined) return undefined;
  const n = typeof v === "number" ? v : Number(v);
  if (Number.isFinite(n) && n > 0) return n;
  const d = new Date(String(v)).getTime();
  return Number.isFinite(d) ? d : undefined;
}

function str(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  const s = String(v);
  return s.trim() === "" ? undefined : s;
}

function nameOf(v: unknown): string | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as Obj;
  return str(o.Name) || str(o.GlobalKey);
}

/* ───────────── team host cache (web URLs need the team sub-domain) ───────────── */

const TEAM_TTL = 30 * 60 * 1000;
const teamCache = new Map<string, { at: number; host?: string; name?: string }>();

function cacheKey(cfg: ProviderConfig): string {
  const token = cfg.token || "";
  // never key on the raw secret: base + a stable short fingerprint is enough
  return `${apiBase(cfg)}|${token.length}|${token.slice(-8)}`;
}

async function teamOf(cfg: ProviderConfig, http: Http): Promise<{ host?: string; name?: string }> {
  const key = cacheKey(cfg);
  const hit = teamCache.get(key);
  if (hit && Date.now() - hit.at < TEAM_TTL) return { host: hit.host, name: hit.name };
  try {
    const d = await call<{ Data?: Obj }>(http, "DescribeTeam");
    const data = (d.Data || {}) as Obj;
    const entry = { at: Date.now(), host: str(data.TeamHost), name: str(data.Name) };
    teamCache.set(key, entry);
    return { host: entry.host, name: entry.name };
  } catch {
    teamCache.set(key, { at: Date.now() });
    return {};
  }
}

const PROJECT_TTL = 10 * 60 * 1000;
const projectIdCache = new Map<string, { at: number; id?: string }>();

async function projectIdOf(cfg: ProviderConfig, projectName: string, http: Http): Promise<string | undefined> {
  const key = `${cacheKey(cfg)}|${projectName}`;
  const hit = projectIdCache.get(key);
  if (hit && Date.now() - hit.at < PROJECT_TTL) return hit.id;
  try {
    const d = await call<{ Project?: Obj }>(http, "DescribeProjectByName", { ProjectName: projectName });
    const id = str((d.Project || {}).Id);
    projectIdCache.set(key, { at: Date.now(), id });
    return id;
  } catch {
    projectIdCache.set(key, { at: Date.now() });
    return undefined;
  }
}

/* ───────────────────────────── account ───────────────────────────── */

export async function getUser(cfg: ProviderConfig, http = httpFor(cfg)): Promise<ForgeAccount> {
  const d = await call<{ User?: Obj }>(http, "DescribeCodingCurrentUser");
  const u = (d.User || {}) as Obj;
  return {
    provider: "coding",
    userId: String(str(u.Id) ?? ""),
    username: str(u.GlobalKey) || str(u.Name) || "",
    displayName: str(u.Name) || str(u.GlobalKey) || "",
    avatarUrl: str(u.Avatar),
  };
}

/* ───────────────────────────── projects / repos ───────────────────────────── */

function mapProject(raw: Obj): ForgeProject {
  const name = String(str(raw.Name) || "");
  return {
    id: name,
    name: str(raw.DisplayName) || name,
    key: name,
    description: str(raw.Description),
  };
}

export async function listProjects(
  cfg: ProviderConfig,
  page: { page?: number; pageSize?: number; q?: string } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeProject>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(500, page.pageSize || 100);
  const d = await call<{ Data?: Obj }>(http, "DescribeCodingProjects", {
    PageNumber: pageNo,
    PageSize: perPage,
    ...(page.q ? { ProjectName: page.q } : {}),
  });
  const data = (d.Data || {}) as Obj;
  const raw = Array.isArray(data.ProjectList) ? (data.ProjectList as Obj[]) : [];
  let items = raw.map(mapProject);
  if (page.q) {
    const q = page.q.toLowerCase();
    items = items.filter((p) => `${p.name} ${p.id}`.toLowerCase().includes(q));
  }
  const total = Number(data.TotalCount) || undefined;
  const totalPages = Number(data.TotalPage) || undefined;
  return {
    items,
    page: pageNo,
    pageSize: perPage,
    total,
    hasMore: totalPages !== undefined ? pageNo < totalPages : items.length === perPage,
  };
}

export async function listNamespaces(
  cfg: ProviderConfig,
  page: { page?: number; pageSize?: number; q?: string } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeNamespace>> {
  const p = await listProjects(cfg, page, http);
  return {
    ...p,
    items: p.items.map((x) => ({ id: x.id, name: x.name, path: x.id, kind: "org" as const })),
  };
}

function mapDepot(raw: Obj, opts: { projectName?: string; teamHost?: string }): ForgeRepo {
  const name = String(str(raw.Name) || "");
  const projectName = str(raw.ProjectName) || opts.projectName || "";
  const webUrl = str(raw.WebUrl) || (opts.teamHost && projectName ? `${opts.teamHost}/p/${projectName}/d/${name}` : undefined);
  return {
    id: String(str(raw.Id) ?? ""),
    name,
    path: projectName ? `${projectName}/${name}` : name,
    displayPath: name,
    namespace: projectName || undefined,
    description: str(raw.Description),
    webUrl,
    cloneHttp: str(raw.HttpsUrl) || str(raw.DepotHttpsUrl),
    cloneSsh: str(raw.SshUrl) || str(raw.DepotSshUrl),
    updatedAt: ts(raw.LastPushAt),
  };
}

export async function listRepos(
  cfg: ProviderConfig,
  namespace: string | undefined,
  page: { page?: number; pageSize?: number; q?: string } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeRepo>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(100, page.pageSize || 50);
  const team = await teamOf(cfg, http);

  if (!namespace) {
    const d = await call<{ Payload?: Obj }>(http, "DescribeMyDepots", { PageNumber: pageNo, PageSize: perPage });
    const raw = Array.isArray((d.Payload || {}).Depots) ? ((d.Payload || {}).Depots as Obj[]) : [];
    let items = raw.map((r) => mapDepot(r, { teamHost: team.host }));
    if (page.q) {
      const q = page.q.toLowerCase();
      items = items.filter((r) => `${r.path} ${r.description || ""}`.toLowerCase().includes(q));
    }
    return { items, page: pageNo, pageSize: perPage, hasMore: items.length === perPage };
  }

  const projectId = await projectIdOf(cfg, namespace, http);
  if (!projectId) {
    throw new ForgeHttpError(`CODING project not found: ${namespace}`, { code: "not_found" });
  }
  const d = await call<{ Data?: Obj }>(http, "DescribeProjectDepots", { ProjectId: Number(projectId) });
  const raw = Array.isArray((d.Data || {}).DepotList) ? ((d.Data || {}).DepotList as Obj[]) : [];
  let items = raw.map((r) => mapDepot(r, { projectName: namespace, teamHost: team.host }));
  if (page.q) {
    const q = page.q.toLowerCase();
    items = items.filter((r) => `${r.path} ${r.description || ""}`.toLowerCase().includes(q));
  }
  // the endpoint returns the full project list: slice locally
  const start = (pageNo - 1) * perPage;
  return { items: items.slice(start, start + perPage), page: pageNo, pageSize: perPage, hasMore: items.length > start + perPage };
}

export async function getRepo(cfg: ProviderConfig, id: string, http = httpFor(cfg)): Promise<ForgeRepo> {
  const depotId = String(id || "");
  const team = await teamOf(cfg, http);
  const d = await call<{ Depot?: Obj }>(http, "DescribeGitDepot", {
    ...(/^\d+$/.test(depotId) ? { DepotId: Number(depotId) } : {}),
    ...(/^\d+$/.test(depotId) ? {} : { DepotPath: depotId }),
  });
  const raw = (d.Depot || {}) as Obj;
  return {
    ...mapDepot(raw, { teamHost: team.host }),
    defaultBranch: str(raw.DefaultBranch),
  };
}

export async function listStarred(): Promise<Page<ForgeRepo>> {
  // CODING has no "starred repositories" concept for the API token.
  return { items: [], page: 1, pageSize: 50, hasMore: false };
}

export async function listForks(): Promise<Page<ForgeRepo>> {
  return { items: [], page: 1, pageSize: 50, hasMore: false };
}

export async function searchRepos(
  cfg: ProviderConfig,
  q: string,
  page: { page?: number; pageSize?: number } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeRepo>> {
  // DescribeMyDepots has no keyword parameter: page through and filter locally.
  const p = await listRepos(cfg, undefined, { page: page.page || 1, pageSize: page.pageSize || 50, q }, http);
  return p;
}

/* ───────────────────────────── branches / browsing ───────────────────────────── */

function depotIdOf(repo: ForgeRepo): number {
  const n = Number(repo.id);
  if (!Number.isFinite(n) || n <= 0) {
    throw new ForgeHttpError(`CODING repository id is missing (got "${repo.id}")`, { code: "bad_request" });
  }
  return n;
}

export async function listBranches(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  page: { page?: number; pageSize?: number; q?: string } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeBranch>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(100, page.pageSize || 50);
  const d = await call<{ Branches?: Obj[] }>(http, "DescribeGitBranches", {
    DepotId: depotIdOf(repo),
    PageNumber: pageNo,
    PageSize: perPage,
    ...(page.q ? { KeyWord: page.q } : {}),
  });
  const raw = Array.isArray(d.Branches) ? d.Branches : [];
  const items = raw.map((b) => {
    const sha = str(b.Sha);
    return {
      name: String(str(b.BranchName) || ""),
      default: b.IsDefaultBranch === true,
      protected: b.IsProtected === true,
      commit: sha
        ? { id: sha, shortId: sha.slice(0, 7), date: ts(b.LastCommitDate) ? new Date(Number(b.LastCommitDate)).toISOString() : undefined }
        : undefined,
    } satisfies ForgeBranch;
  });
  return { items, page: pageNo, pageSize: perPage, hasMore: items.length === perPage };
}

export async function listTree(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  q: { ref?: string; path?: string },
  http = httpFor(cfg),
): Promise<ForgeTreeEntry[]> {
  const d = await call<{ Items?: Obj[] }>(http, "DescribeGitFiles", {
    DepotId: depotIdOf(repo),
    Path: q.path || "",
    ...(q.ref ? { Ref: q.ref } : {}),
  });
  const raw = Array.isArray(d.Items) ? d.Items : [];
  return raw.map((x) => ({
    name: String(str(x.Name) || ""),
    path: String(str(x.Path) || ""),
    type: String(str(x.Mode) || "") === "dir" ? "dir" : "file",
    sha: str(x.Sha),
  }));
}

export async function getFile(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  q: { ref?: string; path: string },
  http = httpFor(cfg),
): Promise<ForgeFileContent> {
  const d = await call<{ GitFile?: Obj }>(http, "DescribeGitFile", {
    DepotId: depotIdOf(repo),
    Path: q.path,
    ...(q.ref ? { Ref: q.ref } : {}),
  });
  const f = (d.GitFile || {}) as Obj;
  const encoding = String(str(f.Encoding) || "base64").toLowerCase();
  return {
    content: String(f.Content || ""),
    encoding: encoding === "base64" ? "base64" : "utf8",
    size: Number(f.Size) || 0,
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
  const d = await call<{ Data?: Obj }>(http, "DescribeGitCommitsInPage", {
    DepotId: depotIdOf(repo),
    PageNumber: pageNo,
    PageSize: perPage,
    ...(q.ref ? { Ref: q.ref } : {}),
    ...(q.path ? { Path: q.path } : {}),
  });
  const raw = Array.isArray((d.Data || {}).Commits) ? ((d.Data || {}).Commits as Obj[]) : [];
  const items = raw.map((c) => {
    const sha = String(str(c.Sha) || "");
    const message = String(str(c.FullMessage) || str(c.ShortMessage) || "");
    return {
      sha,
      shortSha: sha.slice(0, 7),
      title: String(str(c.ShortMessage) || message.split("\n")[0] || ""),
      message,
      author: str(c.AuthorName),
      date: ts(c.CommitDate) ? new Date(Number(c.CommitDate)).toISOString() : undefined,
      parents: Array.isArray(c.Parents) ? (c.Parents as unknown[]).map((p) => String(p)) : undefined,
    } satisfies ForgeCommit;
  });
  return { items, page: pageNo, pageSize: perPage, hasMore: items.length === perPage };
}

function mapDiffStatus(v: string): ForgeCommitFile["status"] {
  const s = v.toLowerCase();
  if (s.includes("add")) return "added";
  if (s.includes("delete") || s.includes("remove")) return "deleted";
  if (s.includes("rename")) return "renamed";
  if (s.includes("modify") || s.includes("modif")) return "modified";
  return "unknown";
}

export async function getCommit(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  q: { sha: string },
  http = httpFor(cfg),
): Promise<ForgeCommitDetail> {
  const depotId = depotIdOf(repo);
  const d = await call<{ GitCommit?: Obj }>(http, "DescribeGitCommitInfo", { DepotId: depotId, Sha: q.sha });
  const c = (d.GitCommit || {}) as Obj;
  const sha = String(str(c.Sha) || q.sha);
  const message = String(str(c.FullMessage) || str(c.ShortMessage) || "");
  let files: ForgeCommitFile[] = [];
  try {
    const diff = await call<{ Diffs?: Obj[] }>(http, "DescribeGitCommitDiff", { DepotId: depotId, Sha: q.sha });
    const raw = Array.isArray(diff.Diffs) ? diff.Diffs : [];
    files = raw.slice(0, 300).map((f) => {
      const patch = String(str(f.Content) || "");
      return {
        path: String(str(f.Path) || ""),
        oldPath: str(f.OldPath),
        status: mapDiffStatus(String(str(f.ChangeType) || "")),
        additions: Number(f.Insertions) || 0,
        deletions: Number(f.Deletions) || 0,
        patch: patch ? (patch.length > 1_000_000 ? patch.slice(0, 1_000_000) + "\n… (truncated)" : patch) : undefined,
      } satisfies ForgeCommitFile;
    });
  } catch {
    /* diff is best-effort: the commit itself already succeeded */
  }
  return {
    sha,
    shortSha: sha.slice(0, 7),
    title: String(str(c.ShortMessage) || message.split("\n")[0] || ""),
    message,
    author: str(c.AuthorName),
    date: ts(c.CommitDate) ? new Date(Number(c.CommitDate)).toISOString() : undefined,
    parents: Array.isArray(c.Parents) ? (c.Parents as unknown[]).map((p) => String(p)) : undefined,
    stats: files.length
      ? { additions: files.reduce((n, f) => n + (f.additions || 0), 0), deletions: files.reduce((n, f) => n + (f.deletions || 0), 0), total: files.length }
      : undefined,
    files,
  };
}

export async function createMR(
  cfg: ProviderConfig,
  repo: ForgeRepo,
  input: { sourceBranch: string; targetBranch: string; title: string; description?: string },
  http = httpFor(cfg),
): Promise<ForgeMR> {
  const d = await call<{ Request?: Obj }>(http, "CreateGitMergeRequest", {
    DepotId: depotIdOf(repo),
    SrcBranch: input.sourceBranch,
    DestBranch: input.targetBranch,
    Title: input.title,
    Content: input.description || "",
  });
  const r = (d.Request || {}) as Obj;
  return {
    id: String(str(r.MergeId) ?? str(r.IId) ?? ""),
    title: input.title,
    sourceBranch: input.sourceBranch,
    targetBranch: input.targetBranch,
    state: "open",
  };
}

/* ───────────────────────────── work-item activity ───────────────────────────── */

const LOG_FIELDS = ["status", "priority", "labels", "assignee", "assignees", "description", "name", "due_date"];

function logAction(actionType: unknown): string {
  const raw = String(actionType || "").toUpperCase();
  if (raw === "CREATE") return "created";
  if (raw === "UPDATE") return "updated";
  if (raw.includes("TRANSITION") || raw.includes("STATUS")) return "transitioned";
  if (raw.includes("DELETE")) return "deleted";
  return "other";
}

function logFields(content: unknown, targetName: string): ForgeActivityField[] {
  let snapshot: Obj = {};
  if (typeof content === "string") {
    try { snapshot = JSON.parse(content) as Obj; } catch { snapshot = {}; }
  } else if (content && typeof content === "object") {
    snapshot = content as Obj;
  }
  const fields: ForgeActivityField[] = targetName ? [{ label: "item", newValue: targetName }] : [];
  for (const key of LOG_FIELDS) {
    const value = snapshot[key];
    if (value === undefined || value === null || value === "") continue;
    const text = typeof value === "object" ? JSON.stringify(value) : String(value);
    fields.push({ label: key.replace(/_/g, " "), newValue: text.slice(0, 500) });
  }
  return fields;
}

export async function listActivities(
  cfg: ProviderConfig,
  item: ForgeWorkItem,
  http = httpFor(cfg),
): Promise<ForgeActivity[]> {
  const d = await call<{ issueLogList?: Obj[] }>(http, "DescribeIssueLogList", {
    ProjectName: item.scope.id,
    IssueCode: Number(item.key) || item.key,
  });
  const raw = Array.isArray(d.issueLogList) ? d.issueLogList : [];
  return raw.slice(0, 200).map((l) => {
    const created = ts(l.CreateAt);
    const creator = str(l.Creator);
    const fields = logFields(l.Content, String(str(l.TargetName) || ""));
    return {
      id: `log:${String(str(l.LogId) ?? "")}`,
      kind: "event",
      action: logAction(l.ActionType),
      rawAction: String(str(l.ActionType) || ""),
      ...(creator ? { actor: `#${creator}` } : {}),
      ...(created !== undefined ? { createdAt: created } : {}),
      ...(fields.length ? { fields } : {}),
    } satisfies ForgeActivity;
  });
}

/* ───────────────────────────── attachments ───────────────────────────── */

/** Hosts CODING serves work-item files from (team domain + its storage CDN). */
export const FILE_HOSTS = ["coding.net", "codehub.cn"];

export function fileAuthHeaders(cfg: ProviderConfig): Record<string, string> {
  return cfg.token ? { authorization: `token ${cfg.token}` } : {};
}

/**
 * Ask CODING for a short-lived download URL for one work-item file.
 * `DescribeIssueFileUrl` keys on the project name + issue code, both of which travel in
 * the proxy request (workitemId = "<project>/<code>").
 */
export async function resolveFileUrl(
  cfg: ProviderConfig,
  http: Http,
  p: { workitemId: string; fileId: string },
): Promise<{ url: string; name?: string; contentType?: string }> {
  /* The client forwards `attachment.id` verbatim, and CODING needs project + issue code
   * to sign a download URL — so the id is "<project>/<issueCode>/<fileId>". A plain
   * file id falls back to the workitemId hint ("<project>/<issueCode>") when present. */
  const parts = String(p.fileId || "").split("/").filter(Boolean);
  const rawWorkitem = String(p.workitemId || "").split("/").filter(Boolean);
  const fileId = parts.pop() || "";
  const issueCode = parts.pop() || rawWorkitem.pop() || "";
  const projectName = parts.length ? parts.join("/") : rawWorkitem.join("/");
  if (!projectName || !issueCode || !fileId) {
    throw new ForgeHttpError("CODING attachment id must be \"<project>/<issueCode>/<fileId>\"", { code: "bad_request" });
  }
  const d = await call<{ Url?: string; File?: Obj }>(http, "DescribeIssueFileUrl", {
    ProjectName: projectName,
    IssueCode: Number(issueCode) || issueCode,
    FileId: Number(fileId) || fileId,
  });
  const file = (d.File || {}) as Obj;
  const url = str(d.Url) || str(file.Url) || str(file.DownloadUrl);
  if (!url) throw new ForgeHttpError("CODING returned no download URL for this file", { code: "not_found" });
  return { url, name: str(file.Name), contentType: str(file.ContentType) };
}

/* ───────────────────────────── work items ───────────────────────────── */

const TYPE_LABEL: Record<string, string> = {
  REQUIREMENT: "Requirement",
  DEFECT: "Defect",
  MISSION: "Task",
  EPIC: "Epic",
  SUB_TASK: "Sub-task",
};

const TYPE_WEB_SEGMENT: Record<string, string> = {
  REQUIREMENT: "requirements",
  DEFECT: "defects",
  MISSION: "tasks",
  EPIC: "epics",
  SUB_TASK: "tasks",
};

function stateOf(statusType: string | undefined): ForgeWorkItem["state"] {
  const s = String(statusType || "").toUpperCase();
  if (!s) return "other";
  if (s === "COMPLETED" || s === "DONE" || s === "CLOSED") return "closed";
  if (s === "TODO" || s === "PROCESSING" || s === "IN_PROGRESS" || s === "STARTED") return "open";
  return "other";
}

function labelsOf(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.map((l) => (l && typeof l === "object" ? String((l as Obj).Name || "") : String(l || ""))).filter(Boolean);
}

function webItemUrl(teamHost: string | undefined, projectName: string | undefined, type: string, code: string): string | undefined {
  const seg = TYPE_WEB_SEGMENT[String(type || "").toUpperCase()];
  if (!teamHost || !projectName || !seg || !code) return undefined;
  return `${teamHost}/p/${projectName}/${seg}/detail/${code}`;
}

function mapIssue(raw: Obj, scope: ForgeWorkItemScope, opts: { teamHost?: string } = {}): ForgeWorkItem {
  const type = String(str(raw.Type) || "");
  const statusType = str(raw.IssueStatusType);
  const code = str(raw.Code) || "";
  const projectName = scope.id;
  const custom = Array.isArray(raw.CustomFields) ? (raw.CustomFields as Obj[]) : [];
  const extraFields = custom
    .map((f) => ({ label: String(str(f.Name) || ""), value: String(str(f.Value) || "") }))
    .filter((f) => f.label && f.value)
    .slice(0, 12);
  return {
    id: code,
    key: code,
    number: /^\d+$/.test(code) ? Number(code) : undefined,
    title: String(str(raw.Name) || ""),
    type: TYPE_LABEL[type] || type || "Work item",
    status: String(str(raw.IssueStatusName) || statusType || ""),
    statusStage: statusType,
    state: stateOf(statusType),
    assignee: nameOf(raw.Assignee) || str(raw.AssigneeId),
    creator: nameOf(raw.Creator) || str(raw.CreatorId),
    priority: str(raw.Priority),
    tags: labelsOf(raw.Labels),
    description: str(raw.Description),
    descriptionFormat: "markdown",
    createdAt: ts(raw.CreatedAt),
    updatedAt: ts(raw.UpdatedAt),
    webUrl: webItemUrl(opts.teamHost, projectName, type, code),
    scope,
    ...(extraFields.length ? { extraFields } : {}),
  };
}

export async function listScopes(
  cfg: ProviderConfig,
  page: { page?: number; pageSize?: number; q?: string } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeProject>> {
  return listProjects(cfg, page, http);
}

export async function listWorkItems(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  filter: WorkItemFilter,
  page: { page?: number; pageSize?: number } = {},
  http = httpFor(cfg),
): Promise<Page<ForgeWorkItem>> {
  const pageNo = page.page || 1;
  const perPage = Math.min(500, page.pageSize || 50);
  const team = await teamOf(cfg, http);
  const issueType = filter.types?.[0] && filter.types[0] !== "ALL" ? filter.types[0] : "ALL";
  const d = await call<{ Data?: Obj }>(http, "DescribeIssueListWithPage", {
    ProjectName: scope.id,
    IssueType: issueType,
    PageNumber: pageNo,
    PageSize: perPage,
    SortKey: "CODE",
    SortValue: "DESC",
  });
  const data = (d.Data || {}) as Obj;
  const raw = Array.isArray(data.List) ? (data.List as Obj[]) : [];
  let items = raw.map((r) => mapIssue(r, scope, { teamHost: team.host }));

  /* The list action has no state/keyword/assignee parameters (they live on the legacy
   * `DescribeIssueList` with Limit/Offset), so the remaining filters apply locally. */
  const stages = (filter.statuses || []).map((s) => s.toUpperCase());
  if (stages.length) items = items.filter((i) => stages.includes(String(i.statusStage || "").toUpperCase()));
  if (filter.states?.length) {
    const want = filter.states.map((s) => s.toLowerCase());
    items = items.filter((i) => want.includes(i.state));
  }
  if (filter.excludeTerminal) items = items.filter((i) => i.state !== "closed");
  if (filter.assignee?.trim()) {
    const a = filter.assignee.trim().toLowerCase();
    items = items.filter((i) => String(i.assignee || "").toLowerCase() === a);
  }
  if (filter.keyword?.trim()) {
    const q = filter.keyword.trim().toLowerCase();
    items = items.filter((i) => `${i.key} ${i.title}`.toLowerCase().includes(q));
  }

  const total = Number(data.TotalCount) || undefined;
  const totalPages = Number(data.TotalPage) || undefined;
  return {
    items,
    page: pageNo,
    pageSize: perPage,
    total,
    hasMore: totalPages !== undefined ? pageNo < totalPages : raw.length === perPage,
  };
}

export async function getWorkItem(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  id: string,
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const team = await teamOf(cfg, http);
  const d = await call<{ Issue?: Obj }>(http, "DescribeIssue", {
    ProjectName: scope.id,
    IssueCode: Number(id) || id,
    ShowImageOutUrl: true,
  });
  const item = mapIssue((d.Issue || {}) as Obj, scope, { teamHost: team.host });
  const files = Array.isArray((d.Issue || {}).Files) ? (((d.Issue || {}).Files) as Obj[]) : [];
  if (files.length) {
    /* workitemId carries "<project>/<code>" so the proxy can call DescribeIssueFileUrl;
     * the client passes it through unchanged (see client/src/detail.tsx). */
    item.attachments = files.slice(0, 50).map((f) => ({
      /* "<project>/<issueCode>/<fileId>": the client passes this back to the proxy. */
      id: `${item.scope.id}/${item.key}/${String(str(f.Id) || "")}`,
      name: String(str(f.Name) || ""),
      size: Number(f.Size) || undefined,
      suffix: str(f.Suffix),
    }));
  }
  return item;
}

const COUNTS_MAX_PAGES = 3;

export async function counts(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  seenAt: number | undefined,
  http = httpFor(cfg),
): Promise<WICounts> {
  let open = 0;
  let changed = 0;
  let capped = false;
  for (let page = 1; page <= COUNTS_MAX_PAGES; page++) {
    const d = await call<{ Data?: Obj }>(http, "DescribeIssueListWithPage", {
      ProjectName: scope.id,
      IssueType: "ALL",
      PageNumber: page,
      PageSize: 100,
      SortKey: "UPDATED_AT",
      SortValue: "DESC",
    });
    const data = (d.Data || {}) as Obj;
    const raw = Array.isArray(data.List) ? (data.List as Obj[]) : [];
    for (const r of raw) {
      if (stateOf(str(r.IssueStatusType)) === "closed") continue;
      open++;
      if (seenAt !== undefined && (ts(r.UpdatedAt) ?? 0) > seenAt) changed++;
    }
    const totalPages = Number(data.TotalPage) || 1;
    if (page >= totalPages) break;
    if (page === COUNTS_MAX_PAGES) capped = true;
  }
  return {
    open,
    changed: seenAt !== undefined ? changed : open,
    openCapped: capped,
  };
}

/* ───────────────────────────── work item writes ───────────────────────────── */

const TYPE_OF_LABEL: Record<string, string> = {
  requirement: "REQUIREMENT", defect: "DEFECT", task: "MISSION", mission: "MISSION", epic: "EPIC", "sub-task": "SUB_TASK", subtask: "SUB_TASK",
};

function codingType(type: string | undefined): string {
  const t = String(type || "").trim().toUpperCase();
  if (["REQUIREMENT", "DEFECT", "MISSION", "EPIC", "SUB_TASK"].includes(t)) return t;
  return TYPE_OF_LABEL[String(type || "").toLowerCase()] || "MISSION";
}

/** The raw CODING issue type for an existing item (the mapped type is a display label). */
function codingIssueType(item: { type?: string }): string {
  return codingType(item.type);
}

/** Status display name (or id) → StatusId from the project's per-type status list. */
async function resolveStatusId(cfg: ProviderConfig, projectName: string, issueType: string, status: string, http: Http): Promise<number> {
  const d = await call<{ ProjectIssueStatusList?: Obj[] }>(http, "DescribeProjectIssueStatusList", { ProjectName: projectName, IssueType: issueType });
  const rows = Array.isArray(d.ProjectIssueStatusList) ? d.ProjectIssueStatusList : [];
  const want = status.trim().toLowerCase();
  for (const r of rows) {
    const st = (r.IssueStatus || {}) as Obj;
    const id = Number(r.IssueStatusId ?? st.Id);
    if ([st.Name, r.IssueStatusName, String(id)].some((v) => String(v || "").toLowerCase() === want)) return id;
  }
  const available = rows.map((r) => String(((r.IssueStatus || {}) as Obj).Name || "")).filter(Boolean).join(", ");
  throw new ForgeHttpError(`unknown status "${status}"${available ? `; available: ${available}` : ""}`, { status: 400, code: "bad_request" });
}

/** Team member name / email / global key → AssigneeId (one page of 100 is enough in practice). */
async function resolveAssigneeId(cfg: ProviderConfig, name: string, http: Http): Promise<number> {
  const d = await call<{ Data?: Obj }>(http, "DescribeTeamMembers", { PageNumber: 1, PageSize: 100 });
  const data = (d.Data || {}) as Obj;
  const rows = Array.isArray(data.TeamMembers) ? (data.TeamMembers as Obj[]) : [];
  const want = name.trim().toLowerCase();
  const hit = rows.find((m) => [m.Name, m.Email, m.GlobalKey].some((v) => String(v || "").toLowerCase() === want));
  if (!hit) throw new ForgeHttpError(`unknown team member "${name}"`, { status: 400, code: "bad_request" });
  return Number(hit.Id);
}

export async function createWorkItem(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  input: WorkItemCreateInput,
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const title = input.title?.trim();
  if (!title) throw new ForgeHttpError("title is required", { status: 400, code: "bad_request" });
  const d = await call<{ Issue?: Obj }>(http, "CreateIssue", {
    ProjectName: scope.id,
    Type: codingType(input.type),
    Name: title,
    ...(input.description !== undefined ? { Description: input.description } : {}),
    ...(input.priority !== undefined ? { Priority: Number(input.priority) || input.priority } : {}),
    ...(input.status !== undefined ? { StatusId: await resolveStatusId(cfg, scope.id, codingType(input.type), input.status, http) } : {}),
    ...(input.assignees?.length ? { AssigneeId: await resolveAssigneeId(cfg, input.assignees[0], http) } : {}),
  });
  const code = str((d.Issue || {}).Code);
  if (!code) throw new ForgeHttpError("CODING did not return the created work item code", { code: "server" });
  return getWorkItem(cfg, scope, code, http);
}

export async function updateWorkItem(
  cfg: ProviderConfig,
  item: ForgeWorkItem,
  patch: WorkItemPatch,
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const body: Obj = { ProjectName: item.scope.id, IssueCode: Number(item.key) || item.key };
  if (patch.title !== undefined) body.Name = patch.title;
  if (patch.description !== undefined) body.Description = patch.description;
  if (patch.priority !== undefined && patch.priority !== null) body.Priority = Number(patch.priority) || patch.priority;
  if (patch.status !== undefined) body.StatusId = await resolveStatusId(cfg, item.scope.id, codingIssueType(item), patch.status, http);
  if (patch.assignees !== undefined) {
    if (!patch.assignees.length) throw new ForgeHttpError("CODING cannot clear the assignee; pass one member name", { status: 400, code: "bad_request" });
    body.AssigneeId = await resolveAssigneeId(cfg, patch.assignees[0], http);
  }
  if (Object.keys(body).length <= 2) {
    throw new ForgeHttpError("nothing to update", { status: 400, code: "bad_request" });
  }
  await call<Obj>(http, "ModifyIssue", body);
  return getWorkItem(cfg, item.scope, item.id, http);
}

export async function addWorkItemComment(cfg: ProviderConfig, item: ForgeWorkItem, body: string, http = httpFor(cfg)): Promise<ForgeComment> {
  const text = body?.trim();
  if (!text) throw new ForgeHttpError("comment body is required", { status: 400, code: "bad_request" });
  const d = await call<{ Comment?: Obj }>(http, "CreateIssueComment", {
    ProjectName: item.scope.id,
    IssueCode: Number(item.key) || item.key,
    Content: text,
  });
  const c = (d.Comment || {}) as Obj;
  return { id: String(str(c.CommentId) ?? ""), author: nameOf(c.Creator) || str(c.CreatorName), body: text, bodyFormat: "markdown", createdAt: ts(c.CreatedAt) };
}

export async function deleteWorkItem(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<void> {
  await call<Obj>(http, "DeleteIssue", { ProjectName: item.scope.id, IssueCode: Number(item.key) || item.key });
}

export async function listComments(
  cfg: ProviderConfig,
  item: ForgeWorkItem,
  http = httpFor(cfg),
): Promise<ForgeComment[]> {
  const d = await call<{ CommentList?: Obj[] }>(http, "DescribeIssueCommentList", {
    ProjectName: item.scope.id,
    IssueCode: Number(item.key) || item.key,
    ShowFileId: true,
  });
  const raw = Array.isArray(d.CommentList) ? d.CommentList : [];
  return raw.map((c) => {
    const html = str(c.Content);
    const plain = str(c.RawContent) ?? html?.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    return {
      id: String(str(c.CommentId) ?? ""),
      author: nameOf(c.Creator) || str(c.CreatorName),
      body: String(plain || ""),
      bodyFormat: "markdown" as const,
      ...(html ? { bodyHtml: html } : {}),
      createdAt: ts(c.CreatedAt),
      updatedAt: ts(c.UpdatedAt),
    } satisfies ForgeComment;
  });
}
