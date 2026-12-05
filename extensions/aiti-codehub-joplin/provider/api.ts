/**
 * Joplin Data API -> aiti-codehub meta-model mapping (read-only).
 *
 * Notebooks (folders) become work-item scopes; notes become work items with
 * todos mapped open/closed via todo_completed. List calls fetch light fields
 * only (no body); the full body is read on get(). Pagination follows the
 * Joplin REST rules: limit <= 100, page starts at 1.
 */
import { ForgeHttpError, createHttp } from "./http.ts";
import type {
  ForgeAccount, ForgeProject, ForgeWorkItem, ForgeWorkItemScope, Http,
  Page, ProviderConfig, WICounts, WorkItemFilter,
} from "./types.ts";

export const DEFAULT_BASE_URL = "http://127.0.0.1:41184";
/** The Web Clipper serves the loopback only; remote Joplin Server speaks a different API. */
export const ALLOWED_HOSTS = ["localhost", "127.0.0.1", "[::1]", "::1"];

/** Virtual scope id for "all notes" (GET /notes instead of a single folder). */
export const ALL_SCOPE_ID = "__all__";

const LIGHT_FIELDS = "id,parent_id,title,is_todo,todo_completed,todo_due,user_created_time,user_updated_time,source_url";
const FULL_FIELDS = `${LIGHT_FIELDS},body,markup_language`;
const COUNTS_MAX_ITEMS = 1000;
const MARKUP_HTML = 2;
const FOLDER_FIELDS = "id,parent_id,title";

type Obj = Record<string, unknown>;

export function httpFor(cfg: ProviderConfig, fetchImpl?: typeof fetch): Http {
  const base = String(cfg.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
  return createHttp(base, { token: String(cfg.token || ""), fetchImpl }) as unknown as Http;
}

function num(v: unknown): number | undefined {
  const n = Number(v);
  return Number.isFinite(n) && v !== null && v !== undefined && n !== 0 ? n : undefined;
}

function deepLink(id: string): string {
  return `joplin://x-callback-url/openNote?id=${encodeURIComponent(id)}`;
}

function stateOf(raw: Obj): { state: "open" | "closed"; isTodo: boolean; completed: boolean } {
  const isTodo = Number(raw.is_todo) === 1;
  const completed = isTodo && Number(raw.todo_completed || 0) > 0;
  return { state: completed ? "closed" : "open", isTodo, completed };
}

export function mapWorkItem(raw: Obj, scope: ForgeWorkItemScope): ForgeWorkItem {
  const { state, isTodo } = stateOf(raw);
  const id = String(raw.id || "");
  return {
    id,
    key: id.slice(0, 8),
    title: String(raw.title || "").trim() || "(untitled)",
    type: isTodo ? "todo" : "note",
    status: isTodo ? (state === "closed" ? "done" : "todo") : "note",
    state,
    tags: [],
    createdAt: num(raw.user_created_time) ?? num(raw.created_time),
    updatedAt: num(raw.user_updated_time) ?? num(raw.updated_time),
    webUrl: id ? deepLink(id) : undefined,
    scope,
  };
}

async function fetchAllFolders(http: Http, maxPages = 20): Promise<Obj[]> {
  const folders: Obj[] = [];
  for (let p = 1; p <= maxPages; p++) {
    const res = await http.json<{ items?: Obj[]; has_more?: boolean }>("/folders", {
      query: { page: p, limit: 100, fields: FOLDER_FIELDS },
    });
    folders.push(...(res.items || []));
    if (!res.has_more) break;
  }
  return folders;
}

/** Hierarchical notebook labels: "Parent / Child" via parent_id chains. */
export function folderLabels(folders: Obj[]): Map<string, string> {
  const byId = new Map(folders.map((f) => [String(f.id), f]));
  const labels = new Map<string, string>();
  for (const f of folders) {
    const parts: string[] = [String(f.title || "").trim() || "(untitled)"];
    let cur = f;
    for (let d = 0; d < 10; d++) {
      const parent = byId.get(String(cur.parent_id || ""));
      if (!parent) break;
      parts.unshift(String(parent.title || "").trim() || "(untitled)");
      cur = parent;
    }
    labels.set(String(f.id), parts.join(" / "));
  }
  return labels;
}

export async function listScopes(
  cfg: ProviderConfig,
  page: { page?: number; pageSize?: number; q?: string } = {},
  http: Http = httpFor(cfg),
): Promise<Page<ForgeProject>> {
  const folders = await fetchAllFolders(http);
  const labels = folderLabels(folders);
  let items: ForgeProject[] = [
    { id: ALL_SCOPE_ID, name: "All notes" },
    ...folders.map((f) => ({ id: String(f.id), name: labels.get(String(f.id)) || "(untitled)" })),
  ];
  const q = String(page.q || "").trim().toLowerCase();
  if (q) items = items.filter((s) => s.name.toLowerCase().includes(q));
  return { items, page: 1, pageSize: Math.max(100, items.length), total: items.length, hasMore: false };
}

function pageParams(page: { page?: number; pageSize?: number }): { page: number; limit: number } {
  return {
    page: Math.max(1, page.page || 1),
    limit: Math.min(100, Math.max(1, page.pageSize || 50)),
  };
}

/** Page-local filter pass (keyword / states / excludeTerminal). */
function localFilterPass(items: ForgeWorkItem[], filter: WorkItemFilter): ForgeWorkItem[] {
  let rows = items;
  if (filter.keyword) {
    const q = filter.keyword.toLowerCase();
    rows = rows.filter((i) => i.title.toLowerCase().includes(q));
  }
  if (filter.states?.length) rows = rows.filter((i) => filter.states!.includes(i.state));
  if (filter.excludeTerminal) rows = rows.filter((i) => i.state !== "closed");
  return rows;
}

export async function listWorkItems(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  filter: WorkItemFilter,
  page: { page?: number; pageSize?: number } = {},
  http: Http = httpFor(cfg),
): Promise<Page<ForgeWorkItem>> {
  const params = pageParams(page);
  // Keyword search goes through Joplin's search engine for the virtual
  // "all notes" scope; folder scopes filter locally (best-effort, page-local).
  if (filter.keyword && scope.id === ALL_SCOPE_ID) {
    const res = await http.json<{ items?: Obj[]; has_more?: boolean }>("/search", {
      query: { ...params, query: filter.keyword, fields: LIGHT_FIELDS },
    });
    const items = (res.items || []).map((r) => mapWorkItem(r, scope));
    return { items: localFilterPass(items, { ...filter, keyword: "" }), page: params.page, pageSize: params.limit, hasMore: !!res.has_more };
  }
  const path = scope.id === ALL_SCOPE_ID ? "/notes" : `/folders/${encodeURIComponent(scope.id)}/notes`;
  const res = await http.json<{ items?: Obj[]; has_more?: boolean }>(path, {
    query: { ...params, fields: LIGHT_FIELDS, order_by: "updated_time", order_dir: "DESC" },
  });
  const items = (res.items || []).map((r) => mapWorkItem(r, scope));
  return { items: localFilterPass(items, filter), page: params.page, pageSize: params.limit, hasMore: !!res.has_more };
}

export async function getWorkItem(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  id: string,
  http: Http = httpFor(cfg),
): Promise<ForgeWorkItem> {
  const raw = await http.json<Obj>(`/notes/${encodeURIComponent(id)}`, { query: { fields: FULL_FIELDS } });
  if (!raw || !raw.id) throw new ForgeHttpError("Joplin note not found", { status: 404, code: "not_found" });
  const item = mapWorkItem(raw, scope);

  const tags: string[] = [];
  try {
    const tg = await http.json<{ items?: Obj[] }>(`/notes/${encodeURIComponent(id)}/tags`, { query: { fields: "title" } });
    for (const t of tg.items || []) {
      const title = String(t.title || "").trim();
      if (title) tags.push(title);
    }
  } catch { /* tags are cosmetic */ }
  item.tags = tags;

  const body = String(raw.body || "");
  if (Number(raw.markup_language) === MARKUP_HTML) {
    item.descriptionFormat = "richtext";
    item.descriptionHtml = body;
    item.description = body.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  } else {
    item.descriptionFormat = "markdown";
    item.description = body;
  }

  const extra: Array<{ label: string; value: string }> = [];
  if (tags.length) extra.push({ label: "Tags", value: tags.join(", ") });
  const source = String(raw.source_url || "").trim();
  if (source) extra.push({ label: "Source", value: source });
  const due = num(raw.todo_due);
  if (due) extra.push({ label: "Due", value: new Date(due).toISOString().slice(0, 10) });
  if (extra.length) item.extraFields = extra;
  return item;
}

export async function counts(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  seenAt?: number,
  http: Http = httpFor(cfg),
): Promise<WICounts> {
  const path = scope.id === ALL_SCOPE_ID ? "/notes" : `/folders/${encodeURIComponent(scope.id)}/notes`;
  let open = 0;
  let changed = 0;
  let capped = false;
  let fetched = 0;
  for (let p = 1; p <= 10; p++) {
    const res = await http.json<{ items?: Obj[]; has_more?: boolean }>(path, {
      query: { page: p, limit: 100, fields: "id,is_todo,todo_completed,updated_time", order_by: "updated_time", order_dir: "DESC" },
    });
    const rows = res.items || [];
    fetched += rows.length;
    for (const r of rows) {
      if (stateOf(r).state !== "closed") {
        open++;
        const upd = num(r.updated_time);
        if (seenAt !== undefined && upd !== undefined && upd > seenAt) changed++;
      }
    }
    if (!res.has_more) break;
    if (fetched >= COUNTS_MAX_ITEMS) {
      capped = true;
      break;
    }
  }
  const neverSeen = seenAt === undefined;
  const countsOut: WICounts = { open, changed: neverSeen ? open : changed };
  if (capped) {
    countsOut.openCapped = true;
    countsOut.changedCapped = true;
  }
  return countsOut;
}

export async function validate(cfg: ProviderConfig, http: Http = httpFor(cfg)): Promise<ForgeAccount> {
  if (!String(cfg.token || "").trim()) {
    throw new ForgeHttpError("Joplin needs an access token (desktop app: Tools > Options > Web Clipper)", { code: "auth" });
  }
  // Authenticated probe: /folders with a token verifies both reachability and the token.
  await http.json("/folders", { query: { page: 1, limit: 1, fields: "id" } });
  return { provider: "joplin", userId: "local", username: "Joplin", displayName: "Joplin" };
}
