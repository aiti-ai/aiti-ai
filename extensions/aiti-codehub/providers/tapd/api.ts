/**
 * TAPD adapter (stories / bugs / tasks). TAPD only links commits — it does not
 * host git repositories — so this provider exposes work items only.
 */
import { ForgeHttpError, createHttp } from "../../server/http.ts";
import { htmlToText } from "../../server/format.ts";
import type {
  ForgeAccount, ForgeActivity, ForgeComment, ForgeWorkItem, ForgeWorkItemScope,
  Http, Page, ProviderConfig, WICounts, WorkItemCreateInput, WorkItemFilter, WorkItemPatch,
} from "../../server/contract.ts";

export const DEFAULT_BASE_URL = "https://api.tapd.cn";
export const ALLOWED_HOSTS = ["api.tapd.cn"];

type Obj = Record<string, unknown>;
type Kind = "story" | "bug" | "task";

const PLURALS: Record<Kind, string> = { story: "stories", bug: "bugs", task: "tasks" };
const WRAPPERS: Record<Kind, string> = { story: "Story", bug: "Bug", task: "Task" };
const CHANGES: Record<Kind, string> = { story: "story_changes", bug: "bug_changes", task: "task_changes" };

export function workspaceOf(cfg: ProviderConfig): string {
  return String((cfg as Obj).workspaceId || cfg.orgId || "").trim();
}

export function apiBase(cfg: ProviderConfig): string {
  return String(cfg.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

export function httpFor(cfg: ProviderConfig, fetchImpl?: typeof fetch): Http {
  const user = String(cfg.username || "").trim();
  const pass = String(cfg.token || "").trim();
  return createHttp(apiBase(cfg), {
    headers: {
      authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`,
      "user-agent": "aiti-codehub",
    },
    fetchImpl,
  });
}

export async function getUser(cfg: ProviderConfig, http = httpFor(cfg)): Promise<ForgeAccount> {
  const data = await http.json<Obj>("/workspaces/get_workspace", { query: { workspace_id: workspaceOf(cfg) } });
  const ws = ((data?.data as Obj) || {}) as Obj;
  return {
    provider: "tapd",
    userId: String(cfg.username || ""),
    username: String(cfg.username || ""),
    displayName: String(ws.name || ws.workspace_name || workspaceOf(cfg)),
  };
}

function str(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  const s = String(v).trim();
  return s || undefined;
}

function ts(v: unknown): number | undefined {
  if (!v) return undefined;
  if (typeof v === "number") return v > 1e11 ? v : v * 1000;
  return new Date(String(v).replace(" ", "T") + (String(v).includes("+") ? "" : "Z")).getTime() || undefined;
}

function unwrap<T extends Obj>(rows: unknown, key: string): T[] {
  const out: T[] = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row && typeof row === "object") {
      const o = row as Obj;
      out.push((o[key] || o.WorkitemChange || o) as T);
    }
  }
  return out;
}

function kindOf(id: string, fallback: Kind = "story"): Kind {
  const k = String(id || "").split(":")[0];
  return (k === "bug" || k === "task" || k === "story") ? k : fallback;
}

function localId(id: string): string {
  return String(id || "").includes(":") ? String(id).slice(String(id).indexOf(":") + 1) : String(id);
}

export function mapWorkItem(raw: Obj, scope: ForgeWorkItemScope, kind: Kind): ForgeWorkItem {
  const id = String(raw.id || "");
  const status = String(raw.status || "");
  const closed = /^(resolved|closed|rejected|completed|done|verified)$/i.test(status);
  const desc = htmlToText(String(raw.description || ""));
  const key = `${kind}:${id}`;
  return {
    id: key,
    key: id,
    title: String(raw.name || id),
    type: kind === "story" ? "Story" : kind === "bug" ? "Bug" : "Task",
    status: String(raw.v_status || status),
    state: closed ? "closed" : "open",
    assignee: str(raw.owner),
    creator: str(raw.creator),
    priority: str(raw.priority_label || raw.priority),
    tags: String(raw.label || "").split(/[,;|]/).map((s) => s.trim()).filter(Boolean),
    description: desc.text,
    descriptionFormat: "text",
    ...(desc.images.length ? { images: desc.images } : {}),
    createdAt: ts(raw.created),
    updatedAt: ts(raw.modified),
    webUrl: `https://www.tapd.cn/${encodeURIComponent(scope.id)}/prong/stories/view/${id}`,
    scope,
  };
}

export async function listScopes(cfg: ProviderConfig, _page: { page?: number; pageSize?: number; q?: string } = {}, http = httpFor(cfg)): Promise<Page<{ id: string; name: string }>> {
  const ws = workspaceOf(cfg);
  let name = ws;
  try { name = String((await getUser(cfg, http)).displayName || ws); } catch { /* keep workspace id */ }
  return { items: [{ id: ws, name }], page: 1, pageSize: 1, total: 1, hasMore: false };
}

export async function listWorkItems(cfg: ProviderConfig, scope: ForgeWorkItemScope, filter: WorkItemFilter, page: { page?: number; pageSize?: number } = {}, http = httpFor(cfg)): Promise<Page<ForgeWorkItem>> {
  const kinds: Kind[] = filter.types?.length
    ? filter.types.map((t) => kindOf(t)).filter((k) => !!k)
    : ["story", "bug", "task"];
  const pageSize = Math.min(200, Math.max(1, page.pageSize || 50));
  const query: Record<string, string | number> = {
    workspace_id: scope.id, limit: pageSize, page: page.page || 1,
    order: "modified desc",
  };
  if (filter.keyword) query.name = filter.keyword;
  if (filter.assignee) query.owner = filter.assignee;
  if (filter.statuses?.length) query.status = filter.statuses.join(",");
  if (filter.excludeTerminal) query.status = "open";
  const items: ForgeWorkItem[] = [];
  let total = 0;
  for (const kind of kinds) {
    const data = await http.json<Obj>(`/${PLURALS[kind]}`, { query });
    const rows = unwrap<Obj>(data?.data, WRAPPERS[kind]);
    for (const row of rows) items.push(mapWorkItem(row, scope, kind));
    total += rows.length;
  }
  return { items, page: page.page || 1, pageSize, total, hasMore: total === pageSize * kinds.length };
}

export async function getWorkItem(cfg: ProviderConfig, scope: ForgeWorkItemScope, id: string, http = httpFor(cfg)): Promise<ForgeWorkItem> {
  const kind = kindOf(id);
  const data = await http.json<Obj>(`/${PLURALS[kind]}`, { query: { workspace_id: scope.id, id: localId(id) } });
  const rows = unwrap<Obj>(data?.data, WRAPPERS[kind]);
  if (!rows.length) throw new ForgeHttpError("TAPD work item not found", { code: "not_found" });
  return mapWorkItem(rows[0], scope, kind);
}

export async function listComments(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<ForgeComment[]> {
  const kind = kindOf(item.id);
  const data = await http.json<Obj>("/comments", {
    query: { workspace_id: item.scope.id, entry_type: PLURALS[kind], entry_id: localId(item.id), limit: 200, page: 1 },
  });
  return unwrap<Obj>(data?.data, "Comment").map((c) => {
    const rich = htmlToText(String(c.description || c.content || ""));
    return {
      id: String(c.id || ""),
      author: str(c.author),
      body: rich.text,
      bodyFormat: "text" as const,
      createdAt: ts(c.created),
      updatedAt: ts(c.modified),
    };
  });
}

/* ───────────────────────────── work item writes ───────────────────────────── */

function kindOfCreate(type: string | undefined): Kind {
  const t = String(type || "story").toLowerCase();
  if (t.startsWith("bug")) return "bug";
  if (t.startsWith("task")) return "task";
  return "story";
}

export async function createWorkItem(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  input: WorkItemCreateInput,
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const kind = kindOfCreate(input.type);
  const title = input.title?.trim();
  if (!title) throw new ForgeHttpError("title is required", { status: 400, code: "bad_request" });
  const body: Obj = { workspace_id: scope.id, name: title };
  if (input.description !== undefined) body.description = input.description;
  if (input.status !== undefined) body.status = input.status;
  if (input.assignees?.length) body.owner = input.assignees[0];
  if (input.priority !== undefined) body.priority = input.priority;
  const data = await http.json<Obj>(`/${PLURALS[kind]}`, { method: "POST", body });
  const raw = unwrap<Obj>(data?.data, WRAPPERS[kind])[0];
  if (!raw) throw new ForgeHttpError("TAPD did not return the created work item", { code: "server" });
  return mapWorkItem(raw, scope, kind);
}

export async function updateWorkItem(
  cfg: ProviderConfig,
  item: ForgeWorkItem,
  patch: WorkItemPatch,
  http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const kind = kindOf(item.id);
  const body: Obj = { workspace_id: item.scope.id, id: localId(item.id) };
  if (patch.title !== undefined) body.name = patch.title;
  if (patch.description !== undefined) body.description = patch.description;
  if (patch.status !== undefined) body.status = patch.status;
  if (patch.assignees !== undefined) body.owner = patch.assignees[0] || "";
  if (patch.priority !== undefined && patch.priority !== null) body.priority = patch.priority;
  if (Object.keys(body).length <= 2) throw new ForgeHttpError("nothing to update", { status: 400, code: "bad_request" });
  const data = await http.json<Obj>(`/${PLURALS[kind]}`, { method: "POST", body });
  const raw = unwrap<Obj>(data?.data, WRAPPERS[kind])[0];
  return raw ? mapWorkItem(raw, item.scope, kind) : getWorkItem(cfg, item.scope, item.id, http);
}

export async function addWorkItemComment(cfg: ProviderConfig, item: ForgeWorkItem, body: string, http = httpFor(cfg)): Promise<ForgeComment> {
  const text = body?.trim();
  if (!text) throw new ForgeHttpError("comment body is required", { status: 400, code: "bad_request" });
  const kind = kindOf(item.id);
  const data = await http.json<Obj>("/comments", {
    method: "POST",
    body: { workspace_id: item.scope.id, entry_type: PLURALS[kind], entry_id: localId(item.id), description: text },
  });
  const c = unwrap<Obj>(data?.data, "Comment")[0] || {};
  return { id: String(c.id || ""), author: str(c.author), body: text, bodyFormat: "text", createdAt: ts(c.created) };
}

function parseChanges(v: unknown): Array<{ field?: string; old_value?: string; new_value?: string }> {
  if (Array.isArray(v)) return v as Array<{ field?: string; old_value?: string; new_value?: string }>;
  if (typeof v === "string") {
    try { const parsed = JSON.parse(v); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
  }
  return [];
}

export async function listActivities(cfg: ProviderConfig, item: ForgeWorkItem, http = httpFor(cfg)): Promise<ForgeActivity[]> {
  const kind = kindOf(item.id);
  const key = kind === "story" ? "story_id" : kind === "bug" ? "bug_id" : "task_id";
  const data = await http.json<Obj>(`/${CHANGES[kind]}`, {
    query: { workspace_id: item.scope.id, [key]: localId(item.id), limit: 100, page: 1, need_parse_changes: 1 },
  });
  return unwrap<Obj>(data?.data, "WorkitemChange").map((c) => {
    const fields = parseChanges(c.field_changes).map((f) => ({
      label: String(f.field || ""),
      oldValue: str(f.old_value),
      newValue: str(f.new_value),
    }));
    const comment = str(c.comment);
    return {
      id: `event:${String(c.id || c.created || "")}`,
      kind: "event" as const,
      action: String(c.change_type || "updated").toLowerCase(),
      rawAction: String(c.change_type || ""),
      actor: str(c.creator),
      createdAt: ts(c.created),
      ...(comment ? { body: comment } : {}),
      fields: fields.length ? fields : [{ label: "summary", newValue: str(c.change_summary) }],
    };
  });
}

async function countOne(cfg: ProviderConfig, scope: ForgeWorkItemScope, kind: Kind, extra: Obj, http: Http): Promise<number> {
  const data = await http.json<Obj>(`/${PLURALS[kind]}/count`, { query: { workspace_id: scope.id, ...extra } });
  const d = data?.data;
  if (typeof d === "number") return d;
  if (d && typeof d === "object") {
    const o = d as Obj;
    if (typeof o.count === "number") return o.count;
    if (Array.isArray(o) && typeof (o[0] as Obj)?.count === "number") return Number((o[0] as Obj).count);
  }
  return 0;
}

export async function counts(cfg: ProviderConfig, scope: ForgeWorkItemScope, seenAt?: number, http = httpFor(cfg)): Promise<WICounts> {
  const openExtra: Obj = { status: "open" };
  const changedExtra: Obj = seenAt !== undefined ? { modified: new Date(seenAt).toISOString().slice(0, 10) } : openExtra;
  const open = await countOne(cfg, scope, "story", openExtra, http)
    + await countOne(cfg, scope, "bug", openExtra, http)
    + await countOne(cfg, scope, "task", openExtra, http);
  const changed = seenAt === undefined ? open
    : await countOne(cfg, scope, "story", changedExtra, http)
      + await countOne(cfg, scope, "bug", changedExtra, http)
      + await countOne(cfg, scope, "task", changedExtra, http);
  return { open, changed };
}

export async function validateBase(cfg: ProviderConfig, http = httpFor(cfg)): Promise<void> {
  if (!workspaceOf(cfg)) throw new ForgeHttpError("TAPD needs a workspace id", { code: "bad_request" });
  if (!String(cfg.username || "").trim() || !String(cfg.token || "").trim()) throw new ForgeHttpError("TAPD needs the API user and password", { code: "auth" });
  await getUser(cfg, http);
}
