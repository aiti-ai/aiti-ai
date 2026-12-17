/**
 * Backlog.md provider: maps the Markdown store onto codehub's meta-model and
 * implements its reads and writes.
 *
 * Every write runs under the store's cross-process lock and re-reads the file
 * inside it, so two worktrees (or two pi-web instances) never allocate the same
 * id or overwrite each other.
 */
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  type ForgeActivity,
  type ForgeComment,
  type ForgeProject,
  type ForgeWorkItem,
  type ForgeWorkItemScope,
  type Page,
  type ProviderConfig,
  type WorkItemCreateInput,
  type WorkItemFieldSpec,
  type WorkItemFilter,
  type WorkItemPatch,
} from "../../server/contract.ts";
import { ForgeHttpError } from "../../server/http.ts";
import {
  allocateTaskId,
  atomicWrite,
  ensureStoreDirs,
  listTaskFiles,
  readMilestones,
  resolveStoreForWorkspace,
  taskFileName,
  withStoreLock,
} from "./store.ts";
import { parseTaskFile, renderNewTask, renderTaskFile } from "./task-file.ts";
import { moveToTrash } from "./trash.ts";
import type { BacklogChecklistItem, BacklogStore, BacklogTask } from "./types.ts";

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

function dedupeStores(stores: readonly BacklogStore[]): BacklogStore[] {
  const seen = new Set<string>();
  const out: BacklogStore[] = [];
  for (const store of stores) {
    if (seen.has(store.dir)) continue;
    seen.add(store.dir);
    out.push(store);
  }
  return out;
}

/** The one store this account exposes (empty until a path is configured). */
export function listStores(cfg: ProviderConfig): BacklogStore[] {
  const path = cfg.backlog?.storePath;
  if (!path) return [];
  const store = resolveStoreForWorkspace(expandHome(path));
  return store ? dedupeStores([store]) : [];
}

function storeForScope(cfg: ProviderConfig, scope: ForgeWorkItemScope): BacklogStore {
  const store = resolveStoreForWorkspace(scope.id, { storePath: cfg.backlog?.storePath ? expandHome(cfg.backlog.storePath) : undefined });
  if (!store) {
    throw new ForgeHttpError(`no Backlog.md store at ${scope.id}`, { status: 404, code: "not_found" });
  }
  return store;
}

function requireWritable(cfg: ProviderConfig): void {
  if (cfg.backlog?.readOnly) {
    throw new ForgeHttpError("this Backlog.md store is read-only", { status: 403, code: "forbidden" });
  }
}

function closedStatuses(cfg: ProviderConfig, store: BacklogStore): Set<string> {
  const configured = cfg.backlog?.closedStatuses;
  const list = configured?.length
    ? configured
    : [...store.config.closedStatuses, store.config.statuses[store.config.statuses.length - 1] ?? "Done"];
  return new Set(list.map((status) => status.toLowerCase()));
}

function stateOf(cfg: ProviderConfig, store: BacklogStore, status: string): "open" | "closed" {
  return closedStatuses(cfg, store).has(status.toLowerCase()) ? "closed" : "open";
}

function scopeLabel(store: BacklogStore): string {
  return store.config.projectName || basename(store.root);
}

function toScope(store: BacklogStore): ForgeProject {
  return {
    id: store.root,
    name: scopeLabel(store),
    key: basename(store.root),
    description: store.dir,
  };
}

function parseEpoch(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function dateOnly(epoch: number): string {
  return new Date(epoch).toISOString().slice(0, 10);
}

function toWorkItem(cfg: ProviderConfig, store: BacklogStore, task: BacklogTask, milestones: Map<string, string>): ForgeWorkItem {
  const number = /(\d+)/.exec(task.id)?.[1];
  return {
    id: task.id,
    key: task.id,
    ...(number ? { number: Number(number) } : {}),
    title: task.title,
    type: task.type ?? "task",
    status: task.status,
    state: stateOf(cfg, store, task.status),
    kind: "issue",
    assignee: task.assignees[0],
    ...(task.assignees.length ? { assignees: task.assignees } : {}),
    ...(task.priority ? { priority: task.priority } : {}),
    tags: task.labels,
    ...(task.milestone ? { milestone: milestones.get(task.milestone) ?? task.milestone } : {}),
    ...(task.dependencies.length ? { dependencies: task.dependencies } : {}),
    ...(task.parentTaskId ? { parentId: task.parentTaskId } : {}),
    ...(task.dueDate ? { dueAt: parseEpoch(`${task.dueDate}T00:00:00Z`) } : {}),
    ...(task.acceptanceCriteria.length ? { acceptanceCriteria: task.acceptanceCriteria } : {}),
    ...(task.description ? { description: task.description } : {}),
    descriptionFormat: "markdown",
    ...(task.createdDate ? { createdAt: parseEpoch(task.createdDate) } : {}),
    ...(task.updatedDate ? { updatedAt: parseEpoch(task.updatedDate) } : {}),
    scope: { kind: "project", id: store.root, label: scopeLabel(store) },
    extraFields: [
      { label: "Store", value: store.dir },
      { label: "Archived", value: task.archived ? "yes" : "no" },
      ...(task.ordinal !== undefined ? [{ label: "Ordinal", value: String(task.ordinal) }] : []),
      ...(task.project ? [{ label: "Project", value: task.project }] : []),
    ],
  };
}

function matches(item: ForgeWorkItem, filter: WorkItemFilter): boolean {
  if (filter.keyword) {
    const needle = filter.keyword.toLowerCase();
    const haystack = `${item.key} ${item.title} ${item.description ?? ""}`.toLowerCase();
    if (!haystack.includes(needle)) return false;
  }
  if (filter.types?.length && !filter.types.some((type) => type.toLowerCase() === item.type.toLowerCase())) return false;
  if (filter.statuses?.length && !filter.statuses.some((status) => status.toLowerCase() === item.status.toLowerCase())) return false;
  if (filter.states?.length && !filter.states.some((state) => state.toLowerCase() === item.state)) return false;
  if (filter.assignee && !(item.assignees ?? [item.assignee ?? ""]).some((who) => who.toLowerCase().includes(filter.assignee!.toLowerCase()))) return false;
  if (filter.labels?.length && !filter.labels.every((label) => item.tags.some((tag) => tag.toLowerCase() === label.toLowerCase()))) return false;
  if (filter.excludeTerminal && item.state === "closed") return false;
  return true;
}

function sortTasks(tasks: BacklogTask[], statuses: readonly string[]): BacklogTask[] {
  const order = new Map(statuses.map((status, index) => [status.toLowerCase(), index]));
  return [...tasks].sort((a, b) => {
    const sa = order.get(a.status.toLowerCase()) ?? statuses.length;
    const sb = order.get(b.status.toLowerCase()) ?? statuses.length;
    if (sa !== sb) return sa - sb;
    const oa = a.ordinal ?? Number.MAX_SAFE_INTEGER;
    const ob = b.ordinal ?? Number.MAX_SAFE_INTEGER;
    if (oa !== ob) return oa - ob;
    return a.id.localeCompare(b.id, undefined, { numeric: true });
  });
}

function paginate<T>(items: T[], page: { page?: number; pageSize?: number }): Page<T> {
  const pageNumber = Math.max(1, page.page ?? 1);
  const pageSize = Math.max(1, Math.min(200, page.pageSize ?? 50));
  const start = (pageNumber - 1) * pageSize;
  const slice = items.slice(start, start + pageSize);
  return { items: slice, page: pageNumber, pageSize, total: items.length, hasMore: start + slice.length < items.length };
}

/** All non-archived tasks of a store, parsed. */
function readTasks(store: BacklogStore): BacklogTask[] {
  const out: BacklogTask[] = [];
  for (const ref of listTaskFiles(store)) {
    if (ref.archived || ref.draft) continue;
    try {
      out.push(parseTaskFile(ref.path, { archived: ref.archived, draft: ref.draft }).task);
    } catch (error) {
      console.warn(`[aiti-codehub] backlog: skipping ${ref.path}: ${(error as Error).message}`);
    }
  }
  return out;
}

export function listScopes(cfg: ProviderConfig, page: { page?: number; pageSize?: number; q?: string } = {}): Page<ForgeProject> {
  const query = (page.q ?? "").toLowerCase();
  const projects = listStores(cfg)
    .map(toScope)
    .filter((project) => !query || `${project.name} ${project.id}`.toLowerCase().includes(query));
  return paginate(projects, page);
}

export function listWorkItems(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  filter: WorkItemFilter = {},
  page: { page?: number; pageSize?: number } = {}
): Page<ForgeWorkItem> {
  const store = storeForScope(cfg, scope);
  const milestones = readMilestones(store);
  const tasks = sortTasks(readTasks(store), store.config.statuses);
  const items = tasks
    .map((task) => toWorkItem(cfg, store, task, milestones))
    .filter((item) => matches(item, filter));
  return paginate(items, page);
}

function findTaskRef(store: BacklogStore, id: string): { path: string; archived: boolean; draft: boolean } | null {
  const wanted = id.toUpperCase();
  const refs = listTaskFiles(store);
  const exact = refs.find((ref) => ref.id === wanted);
  if (exact) return exact;
  // Accept a bare number for the default prefix ("12" → TASK-12).
  const prefixed = `${store.config.taskPrefix.toUpperCase()}-${wanted}`;
  return refs.find((ref) => ref.id === prefixed) ?? null;
}

export function getWorkItem(cfg: ProviderConfig, scope: ForgeWorkItemScope, id: string): ForgeWorkItem {
  const store = storeForScope(cfg, scope);
  const ref = findTaskRef(store, id);
  if (!ref) throw new ForgeHttpError(`work item ${id} not found`, { status: 404, code: "not_found" });
  const { task } = parseTaskFile(ref.path, { archived: ref.archived, draft: ref.draft });
  return toWorkItem(cfg, store, task, readMilestones(store));
}

export function listComments(cfg: ProviderConfig, item: ForgeWorkItem): ForgeComment[] {
  const store = storeForScope(cfg, item.scope);
  const ref = findTaskRef(store, item.id);
  if (!ref) return [];
  const { task } = parseTaskFile(ref.path, { archived: ref.archived, draft: ref.draft });
  return task.comments.map((comment, index) => ({
    id: `comment:${index + 1}`,
    body: comment.body,
    bodyFormat: "markdown",
    ...(comment.createdAt ? { createdAt: parseEpoch(comment.createdAt) } : {}),
  }));
}

export function listActivities(cfg: ProviderConfig, item: ForgeWorkItem): ForgeActivity[] {
  const store = storeForScope(cfg, item.scope);
  const ref = findTaskRef(store, item.id);
  if (!ref) return [];
  const { task } = parseTaskFile(ref.path, { archived: ref.archived, draft: ref.draft });
  const rows: ForgeActivity[] = [];
  if (task.createdDate) {
    rows.push({ id: "created", kind: "event", action: "created", createdAt: parseEpoch(task.createdDate) });
  }
  if (task.updatedDate) {
    rows.push({ id: "updated", kind: "event", action: "updated", createdAt: parseEpoch(task.updatedDate) });
  }
  task.comments.forEach((comment, index) => {
    rows.push({
      id: `comment:${index + 1}`,
      kind: "comment",
      action: "commented",
      body: comment.body,
      bodyFormat: "markdown",
      ...(comment.createdAt ? { createdAt: parseEpoch(comment.createdAt) } : {}),
    });
  });
  return rows.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
}

export function counts(cfg: ProviderConfig, scope: ForgeWorkItemScope, seenAt?: number): { open: number; changed: number } {
  const store = storeForScope(cfg, scope);
  const tasks = readTasks(store);
  const open = tasks.filter((task) => stateOf(cfg, store, task.status) === "open").length;
  const changed = tasks.filter((task) => {
    const at = parseEpoch(task.updatedDate ?? task.createdDate) ?? 0;
    return stateOf(cfg, store, task.status) === "open" && (seenAt ? at > seenAt : true);
  }).length;
  return { open, changed };
}

function isoNow(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function maxOrdinal(store: BacklogStore): number {
  let max = 0;
  for (const ref of listTaskFiles(store)) {
    try {
      const text = readFileSync(ref.path, "utf8");
      const match = /^ordinal:\s*(\d+)\s*$/m.exec(text);
      if (match) max = Math.max(max, Number(match[1]));
    } catch {
      /* unreadable file: ignore */
    }
  }
  return max;
}

function resolveMilestone(store: BacklogStore, value: string): string {
  const milestones = readMilestones(store);
  if (milestones.has(value)) return value;
  for (const [id, title] of milestones) {
    if (title.toLowerCase() === value.toLowerCase()) return id;
  }
  throw new ForgeHttpError(`unknown milestone: ${value}`, { status: 400, code: "bad_request" });
}

function checklist(values: readonly string[] | undefined): BacklogChecklistItem[] | undefined {
  return values?.map((text) => ({ text, done: false }));
}

function mergedChecklist(existing: readonly BacklogChecklistItem[], values: readonly string[]): BacklogChecklistItem[] {
  return values.map((text) => {
    const prior = existing.find((item) => item.text === text);
    return { text, done: prior?.done ?? false };
  });
}

/** The store's own create form: statuses, types, priorities and milestones are its config. */
export function createFields(cfg: ProviderConfig, scope: ForgeWorkItemScope): WorkItemFieldSpec[] {
  const store = storeForScope(cfg, scope);
  const milestones = [...readMilestones(store)].map(([id, title]) => ({ value: id, label: title }));
  return [
    { key: "title", label: "Title", kind: "text", required: true },
    { key: "description", label: "Description", kind: "textarea" },
    { key: "status", label: "Status", kind: "select", options: store.config.statuses.map((value) => ({ value, label: value })), default: store.config.defaultStatus },
    { key: "type", label: "Type", kind: "select", options: store.config.types.map((value) => ({ value, label: value })) },
    { key: "priority", label: "Priority", kind: "select", options: store.config.priorities.map((value) => ({ value: value.toLowerCase(), label: value })) },
    ...(milestones.length ? [{ key: "milestone", label: "Milestone", kind: "select" as const, options: milestones }] : []),
    { key: "assignees", label: "Assignees", kind: "text", placeholder: "comma separated" },
    { key: "labels", label: "Labels", kind: "text", placeholder: "comma separated" },
    { key: "acceptanceCriteria", label: "Acceptance criteria", kind: "textarea", placeholder: "one per line" },
    { key: "parentId", label: "Parent task", kind: "text" },
    { key: "dependencies", label: "Depends on", kind: "text", placeholder: "comma separated task ids" },
  ];
}

export async function createWorkItem(
  cfg: ProviderConfig,
  scope: ForgeWorkItemScope,
  input: WorkItemCreateInput
): Promise<ForgeWorkItem> {
  requireWritable(cfg);
  const store = storeForScope(cfg, scope);
  const title = input.title?.trim();
  if (!title) throw new ForgeHttpError("title is required", { status: 400, code: "bad_request" });
  return withStoreLock(store.dir, async () => {
    ensureStoreDirs(store);
    const refs = listTaskFiles(store);
    if (input.parentId && !refs.some((ref) => ref.id === input.parentId!.toUpperCase())) {
      throw new ForgeHttpError(`unknown parent task: ${input.parentId}`, { status: 400, code: "bad_request" });
    }
    const id = allocateTaskId(store, refs, input.parentId);
    const status = input.status?.trim() || store.config.defaultStatus;
    const text = renderNewTask({
      id,
      title,
      status,
      createdDate: isoNow(),
      ordinal: maxOrdinal(store) + 1000,
      ...(input.assignees?.length ? { assignees: input.assignees } : {}),
      ...(input.labels?.length ? { labels: input.labels } : {}),
      ...(input.dependencies?.length ? { dependencies: input.dependencies } : {}),
      ...(input.parentId ? { parentTaskId: input.parentId } : {}),
      ...(input.milestone ? { milestone: resolveMilestone(store, input.milestone) } : {}),
      ...(input.priority ? { priority: input.priority } : {}),
      ...(input.type ? { type: input.type } : {}),
      ...(input.dueAt ? { dueDate: dateOnly(input.dueAt) } : {}),
      ...(input.description ? { description: input.description } : {}),
      ...(input.acceptanceCriteria?.length ? { acceptanceCriteria: checklist(input.acceptanceCriteria) } : {}),
    });
    const path = join(store.tasksDir, taskFileName(id, title));
    if (existsSync(path)) throw new ForgeHttpError(`task file already exists: ${path}`, { status: 409, code: "bad_request" });
    atomicWrite(path, text);
    const { task } = parseTaskFile(path, { archived: false, draft: false });
    return toWorkItem(cfg, store, task, readMilestones(store));
  }, `create ${title}`);
}

export async function updateWorkItem(
  cfg: ProviderConfig,
  item: ForgeWorkItem,
  patch: WorkItemPatch
): Promise<ForgeWorkItem> {
  requireWritable(cfg);
  const store = storeForScope(cfg, item.scope);
  const ref = findTaskRef(store, item.id);
  if (!ref) throw new ForgeHttpError(`work item ${item.id} not found`, { status: 404, code: "not_found" });
  if (ref.archived) throw new ForgeHttpError("archived tasks are read-only", { status: 400, code: "bad_request" });
  return withStoreLock(store.dir, async () => {
    const parsed = parseTaskFile(ref.path, { archived: ref.archived, draft: ref.draft });
    const status = patch.status === undefined
      ? undefined
      : store.config.statuses.find((value) => value.toLowerCase() === patch.status!.toLowerCase()) ?? patch.status;
    const text = renderTaskFile(parsed, {
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
      ...(patch.type !== undefined ? { type: patch.type } : {}),
      ...(patch.milestone !== undefined ? { milestone: patch.milestone === null ? null : resolveMilestone(store, patch.milestone) } : {}),
      ...(patch.dueAt !== undefined ? { dueDate: patch.dueAt === null ? null : dateOnly(patch.dueAt) } : {}),
      ...(patch.assignees !== undefined ? { assignees: patch.assignees } : {}),
      ...(patch.labels !== undefined ? { labels: patch.labels } : {}),
      ...(patch.dependencies !== undefined ? { dependencies: patch.dependencies } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.acceptanceCriteria !== undefined
        ? { acceptanceCriteria: mergedChecklist(parsed.task.acceptanceCriteria, patch.acceptanceCriteria) }
        : {}),
    });
    atomicWrite(ref.path, text);
    const { task } = parseTaskFile(ref.path, { archived: false, draft: false });
    return toWorkItem(cfg, store, task, readMilestones(store));
  }, `update ${item.id}`);
}

export async function addComment(
  cfg: ProviderConfig,
  item: ForgeWorkItem,
  body: string
): Promise<ForgeComment> {
  requireWritable(cfg);
  const text = body?.trim();
  if (!text) throw new ForgeHttpError("comment body is required", { status: 400, code: "bad_request" });
  const store = storeForScope(cfg, item.scope);
  const ref = findTaskRef(store, item.id);
  if (!ref) throw new ForgeHttpError(`work item ${item.id} not found`, { status: 404, code: "not_found" });
  if (ref.archived) throw new ForgeHttpError("archived tasks are read-only", { status: 400, code: "bad_request" });
  return withStoreLock(store.dir, async () => {
    const parsed = parseTaskFile(ref.path, { archived: ref.archived, draft: ref.draft });
    const now = isoNow();
    atomicWrite(ref.path, renderTaskFile(parsed, { addComment: text }, { now }));
    return { id: `comment:${parsed.task.comments.length + 1}`, body: text, bodyFormat: "markdown", createdAt: parseEpoch(now) };
  }, `comment ${item.id}`);
}

/** Moves one task into `backlog/archive/tasks/`: the id and its record stay. */
export async function archiveWorkItem(cfg: ProviderConfig, item: ForgeWorkItem): Promise<void> {
  requireWritable(cfg);
  const store = storeForScope(cfg, item.scope);
  const ref = findTaskRef(store, item.id);
  if (!ref) throw new ForgeHttpError(`work item ${item.id} not found`, { status: 404, code: "not_found" });
  if (ref.archived) return;
  await withStoreLock(store.dir, async () => {
    mkdirSync(store.archiveTasksDir, { recursive: true });
    const name = basename(ref.path);
    let target = join(store.archiveTasksDir, name);
    // A name already in the archive (an older copy) must not be overwritten.
    if (existsSync(target)) target = join(store.archiveTasksDir, name.replace(/\.md$/i, `.${Date.now()}.md`));
    renameSync(ref.path, target);
  }, `archive ${item.id}`);
}

/** Takes one task off the store, keeping a copy under `<store>/.codehub-trash/<time>/`. */
export async function deleteWorkItem(cfg: ProviderConfig, item: ForgeWorkItem): Promise<void> {
  requireWritable(cfg);
  const store = storeForScope(cfg, item.scope);
  const ref = findTaskRef(store, item.id);
  if (!ref) throw new ForgeHttpError(`work item ${item.id} not found`, { status: 404, code: "not_found" });
  await withStoreLock(store.dir, async () => {
    moveToTrash(ref.path);
  }, `delete ${item.id}`);
}

