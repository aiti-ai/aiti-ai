/**
 * Backlog.md project resolution, file scanning, cross-process locking and ID allocation.
 *
 * A store is wherever the codehub provider configuration points: an explicit
 * `storePath`, or each configured root itself. Resolution never consults cwd,
 * git or worktrees - sharing one store across worktrees is done by pointing
 * every worktree at the same configured path.
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import type { BacklogConfig, BacklogStore } from "./types.ts";

const LOCK_NAME = ".codehub.lock";
const LOCK_TIMEOUT_MS = 15_000;
const LOCK_STALE_MS = 5 * 60_000;

export type TaskFileRef = {
  id: string;
  path: string;
  archived: boolean;
  draft: boolean;
};

/** Reads one Backlog.md config file. Unknown keys are ignored, missing ones defaulted. */
export function parseBacklogConfig(raw: unknown): BacklogConfig {
  const data = (raw ?? {}) as Record<string, unknown>;
  const strings = (value: unknown, fallback: string[]): string[] =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : fallback;
  const statuses = strings(data.statuses, ["To Do", "In Progress", "Done"]);
  const zero = data.zeroPaddedIds ?? data.zero_padded_ids;
  return {
    projectName: typeof data.project_name === "string" ? data.project_name : "",
    defaultStatus: typeof data.default_status === "string" ? data.default_status : statuses[0] ?? "To Do",
    statuses,
    taskPrefix: typeof data.task_prefix === "string" && data.task_prefix ? data.task_prefix : "task",
    zeroPaddedIds: typeof zero === "number" && zero > 0 ? zero : undefined,
    priorities: strings(data.priorities, ["High", "Medium", "Low"]),
    types: strings(data.types, ["bug", "feature", "enhancement", "task", "chore", "docs", "spike"]),
    labels: strings(data.labels, []),
    milestones: strings(data.milestones, []),
    definitionOfDone: strings(data.definition_of_done ?? data.definitionOfDone, []),
    closedStatuses: ["Done", "Closed", "Cancelled", "Canceled"],
    backlogDirectory: typeof data.backlog_directory === "string" ? data.backlog_directory : undefined,
  };
}

function readConfigFile(path: string): BacklogConfig {
  return parseBacklogConfig(parseYaml(readFileSync(path, "utf8")));
}

/**
 * Finds a store under `root` without looking outside it. A root config may name
 * its backlog directory, but only a project-relative one (same rule as the CLI).
 */
export function findBacklogStore(root: string): BacklogStore | null {
  const rootConfig = join(root, "backlog.config.yml");
  if (existsSync(rootConfig)) {
    const config = readConfigFile(rootConfig);
    const dir = resolve(root, config.backlogDirectory || "backlog");
    if (!dir.startsWith(resolve(root))) return null;
    if (!existsSync(join(dir, "config.yml"))) return null;
    return buildStore(root, dir, rootConfig, config);
  }
  for (const name of ["backlog", ".backlog"]) {
    const configPath = join(root, name, "config.yml");
    if (existsSync(configPath)) {
      return buildStore(root, join(root, name), configPath, readConfigFile(configPath));
    }
  }
  return null;
}

function buildStore(root: string, dir: string, configPath: string, config: BacklogConfig): BacklogStore {
  return {
    root,
    dir,
    configPath,
    config,
    tasksDir: join(dir, "tasks"),
    draftsDir: join(dir, "drafts"),
    archiveTasksDir: join(dir, "archive", "tasks"),
    milestonesDir: join(dir, "milestones"),
  };
}

export type StoreOptions = {
  /** Absolute or workspace-relative store directory (the project root that contains `backlog/`). */
  storePath?: string;
};

/**
 * Resolves the store for a directory: an explicit path wins, otherwise the
 * directory itself is inspected. Nothing here looks at git or worktrees - where
 * a store lives is configuration (the codehub provider settings), not cwd magic.
 */
export function resolveStoreForWorkspace(workspace: string, opts: StoreOptions = {}): BacklogStore | null {
  const root = opts.storePath
    ? isAbsolute(opts.storePath)
      ? opts.storePath
      : resolve(workspace, opts.storePath)
    : workspace;
  return findBacklogStore(root);
}

/** Every task, draft and archived task file of a store. */
export function listTaskFiles(store: BacklogStore): TaskFileRef[] {
  const refs: TaskFileRef[] = [];
  const add = (dir: string, archived: boolean, draft: boolean): void => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      if (!name.toLowerCase().endsWith(".md")) continue;
      const id = name.split(" - ")[0]?.replace(/\.md$/i, "").toUpperCase() ?? "";
      if (!id) continue;
      refs.push({ id, path: join(dir, name), archived, draft });
    }
  };
  add(store.tasksDir, false, false);
  add(store.archiveTasksDir, true, false);
  add(store.draftsDir, false, true);
  return refs.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
}

/** Milestone id → title, read from `backlog/milestones/*.md`. */
export function readMilestones(store: BacklogStore): Map<string, string> {
  const map = new Map<string, string>();
  if (!existsSync(store.milestonesDir)) return map;
  for (const name of readdirSync(store.milestonesDir)) {
    if (!name.endsWith(".md")) continue;
    const path = join(store.milestonesDir, name);
    const id = name.split(" - ")[0]?.trim() ?? "";
    if (id && !map.has(id)) {
      try {
        const text = readFileSync(path, "utf8");
        const match = /^title:\s*(.+)$/m.exec(text);
        map.set(id, match ? match[1].replace(/^['"]|['"]$/g, "").trim() : id);
      } catch {
        map.set(id, id);
      }
    }
  }
  return map;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function lockIsStale(path: string): boolean {
  try {
    const stat = statSync(path);
    if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) return true;
    const info = JSON.parse(readFileSync(path, "utf8")) as { pid?: number; host?: string };
    return info.host === hostname() && typeof info.pid === "number" ? !processAlive(info.pid) : false;
  } catch {
    return true;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/**
 * Runs `fn` while holding the store's write lock.
 *
 * The bounded retry is the lock's wait, not a feature poll: every writer either
 * gets the lock or fails after LOCK_TIMEOUT_MS, and a dead owner's lock is taken
 * over instead of blocking forever.
 */
export async function withStoreLock<T>(dir: string, fn: () => Promise<T> | T, op = "write"): Promise<T> {
  mkdirSync(dir, { recursive: true });
  const lockPath = join(dir, LOCK_NAME);
  const started = Date.now();
  let held = false;
  while (!held) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, host: hostname(), startedAt: new Date().toISOString(), op }));
      } finally {
        closeSync(fd);
      }
      held = true;
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error;
      if (lockIsStale(lockPath)) {
        try {
          unlinkSync(lockPath);
        } catch {
          /* another waiter took it */
        }
        continue;
      }
      if (Date.now() - started > LOCK_TIMEOUT_MS) {
        throw new Error(`backlog store is locked by another writer (${op}); remove ${lockPath} if it is stale`);
      }
      await sleep(50);
    }
  }
  try {
    return await fn();
  } finally {
    // Only release our own lock: a stale-takeover may have replaced it meanwhile.
    try {
      const current = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: number; host?: string };
      if (current.pid === process.pid && current.host === hostname()) unlinkSync(lockPath);
    } catch {
      /* already gone */
    }
  }
}

/** Writes through a same-directory temp file + rename, keeping the original mode. */
export function atomicWrite(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  let mode = 0o600;
  try {
    mode = statSync(path).mode & 0o777;
  } catch {
    /* new file */
  }
  const tmp = join(dirname(path), `.${basename(path)}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  writeFileSync(tmp, text, { mode });
  renameSync(tmp, path);
}

/** Next id for a root task, or the next child of `parentId` (`TASK-1.2`). */
export function allocateTaskId(store: BacklogStore, refs: readonly TaskFileRef[], parentId?: string): string {
  const prefix = store.config.taskPrefix.toUpperCase();
  const pad = (value: string): string => {
    const digits = store.config.zeroPaddedIds;
    return digits && /^\d+$/.test(value) ? value.padStart(digits, "0") : value;
  };
  if (parentId) {
    const escaped = parentId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`^${escaped}\\.(\\d+)$`);
    let max = 0;
    for (const ref of refs) {
      const match = re.exec(ref.id);
      if (match) max = Math.max(max, Number(match[1]));
    }
    return `${parentId}.${max + 1}`;
  }
  const re = new RegExp(`^${prefix}-(\\d+)$`);
  let max = 0;
  for (const ref of refs) {
    const match = re.exec(ref.id);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return `${prefix}-${pad(String(max + 1))}`;
}

/** The CLI's file name shape: `<id lowercase> - <title>.md`. */
export function taskFileName(id: string, title: string): string {
  const slug = title
    .trim()
    .replace(/[\s/\\:*?"<>|]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);
  return `${id.toLowerCase()} - ${slug || "untitled"}.md`;
}

/** Makes sure the directories a write needs exist. */
export function ensureStoreDirs(store: BacklogStore): void {
  for (const dir of [store.tasksDir, store.draftsDir, store.milestonesDir, join(store.dir, "archive", "tasks")]) {
    mkdirSync(dir, { recursive: true });
  }
}
