/**
 * Repository-level worktree provisioning hooks.
 *
 * Reads `aiti.yaml` (committed) and `.worktreeinclude` (committed) from a
 * repository root and validates every path against the primary checkout:
 * entries must exist, be gitignored, and resolve inside the repository.
 *
 * Repository scripts are untrusted input. This module only parses and hashes
 * them; execution requires an explicit approval recorded by content hash in
 * the host data directory.
 */
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { realpath, readFile, rename, writeFile, mkdir, lstat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { parseDocument } from "yaml";
import { dataRoot } from "./ext/data-dir.ts";

export type WorktreeHookShell = "bash" | "powershell" | "cmd";
export type WorktreeSetupStartupPolicy = "wait-for-setup" | "start-immediately";

export interface WorktreeHookScript {
  /** Trimmed script text. The hash covers exactly this text. */
  script: string;
  hash: string;
  shell: WorktreeHookShell;
}

export interface WorktreeHooksConfig {
  setup: WorktreeHookScript | null;
  archive: WorktreeHookScript | null;
  sharedDirectories: string[];
  includePaths: string[];
  startupPolicy: WorktreeSetupStartupPolicy;
  warnings: string[];
}

export const WORKTREE_HOOKS_LIMITS = {
  configBytes: 256 * 1024,
  fieldBytes: 64 * 1024,
  sharedDirectories: 100,
  includeBytes: 256 * 1024,
  includeEntries: 1000,
  maxAliasCount: 100,
  approvalsPerKind: 50,
} as const;

export const WORKTREE_HOOKS_CONFIG_FILE = "aiti.yaml";
export const WORKTREE_INCLUDE_FILE = ".worktreeinclude";

const SHELLS: readonly WorktreeHookShell[] = ["bash", "powershell", "cmd"];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function tooLarge(value: string, limit: number): boolean {
  return Buffer.byteLength(value, "utf8") > limit || value.length > limit;
}

/** Trimmed string within the per-field limit; oversized values are dropped with a warning. */
function asLimitedString(
  value: unknown,
  label: string,
  warnings: string[],
): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (tooLarge(trimmed, WORKTREE_HOOKS_LIMITS.fieldBytes)) {
    warnings.push(`${label} is too large (limit ${WORKTREE_HOOKS_LIMITS.fieldBytes} bytes) and was ignored`);
    return undefined;
  }
  return trimmed;
}

/**
 * Normalize one repo-relative path. Rejects absolute paths, drive prefixes,
 * empty segments, `.`/`..`, and any `.git` segment. Returns null when invalid.
 */
export function normalizeRepoRelativePath(raw: string): string | null {
  const normalized = raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
  if (!normalized) return null;
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) return null;
  const segments = normalized.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === ".." || segment === ".git")) {
    return null;
  }
  return normalized;
}

function normalizePathList(
  value: unknown,
  label: string,
  limit: number,
  warnings: string[],
): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    warnings.push(`${label} must be a list; ignored`);
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value.slice(0, limit)) {
    if (typeof entry !== "string") {
      warnings.push(`${label}: ignored a non-string entry`);
      continue;
    }
    const normalized = normalizeRepoRelativePath(entry);
    if (!normalized) {
      warnings.push(`${label}: ignored invalid path "${entry}"`);
      continue;
    }
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  if (value.length > limit) warnings.push(`${label}: only the first ${limit} entries are used`);
  return out;
}

export interface ParsedWorktreeYaml {
  setup?: { script: string; shell: WorktreeHookShell };
  archive?: { script: string; shell: WorktreeHookShell };
  sharedDirectories: string[];
  startupPolicy: WorktreeSetupStartupPolicy;
  warnings: string[];
}

/**
 * Parse `aiti.yaml`. A syntax error, duplicate key, or alias-expansion overflow
 * rejects the whole file (empty result + warning); a bad field only drops that
 * field. Unknown keys are ignored.
 */
export function parseWorktreeYaml(
  text: string,
  platform: NodeJS.Platform = process.platform,
): ParsedWorktreeYaml {
  const warnings: string[] = [];
  const empty: ParsedWorktreeYaml = {
    sharedDirectories: [],
    startupPolicy: "start-immediately",
    warnings,
  };
  if (tooLarge(text, WORKTREE_HOOKS_LIMITS.configBytes)) {
    warnings.push(
      `${WORKTREE_HOOKS_CONFIG_FILE} is too large (limit ${WORKTREE_HOOKS_LIMITS.configBytes} bytes); ignored`,
    );
    return empty;
  }
  let doc;
  try {
    doc = parseDocument(text, { uniqueKeys: true });
  } catch (error) {
    warnings.push(`${WORKTREE_HOOKS_CONFIG_FILE}: ${error instanceof Error ? error.message : String(error)}`);
    return empty;
  }
  if (doc.errors.length > 0) {
    warnings.push(`${WORKTREE_HOOKS_CONFIG_FILE}: ${doc.errors[0].message.split("\n")[0]}`);
    return empty;
  }
  let root: unknown;
  try {
    root = doc.toJS({ maxAliasCount: WORKTREE_HOOKS_LIMITS.maxAliasCount });
  } catch (error) {
    warnings.push(
      `${WORKTREE_HOOKS_CONFIG_FILE}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return empty;
  }
  if (root === null || root === undefined) return empty;
  if (!isPlainRecord(root)) {
    warnings.push(`${WORKTREE_HOOKS_CONFIG_FILE}: root must be a mapping; ignored`);
    return empty;
  }

  const scripts = isPlainRecord(root.scripts) ? root.scripts : undefined;
  if (root.scripts !== undefined && !scripts) {
    warnings.push(`${WORKTREE_HOOKS_CONFIG_FILE}: scripts must be a mapping; ignored`);
  }
  const worktree = isPlainRecord(root.worktree) ? root.worktree : undefined;
  if (root.worktree !== undefined && !worktree) {
    warnings.push(`${WORKTREE_HOOKS_CONFIG_FILE}: worktree must be a mapping; ignored`);
  }

  let shell: WorktreeHookShell = platform === "win32" ? "powershell" : "bash";
  if (scripts?.shell !== undefined) {
    const requested = typeof scripts.shell === "string" ? scripts.shell.trim() : "";
    if ((SHELLS as readonly string[]).includes(requested)) {
      shell = requested as WorktreeHookShell;
    } else {
      warnings.push(`scripts.shell must be one of ${SHELLS.join(", ")}; using ${shell}`);
    }
  }

  const setupScript = asLimitedString(scripts?.setup, "scripts.setup", warnings);
  const archiveScript = asLimitedString(scripts?.archive, "scripts.archive", warnings);

  let startupPolicy: WorktreeSetupStartupPolicy = setupScript
    ? "wait-for-setup"
    : "start-immediately";
  if (worktree?.setupAgentStartupPolicy !== undefined) {
    const requested = worktree.setupAgentStartupPolicy;
    if (requested === "wait-for-setup" || requested === "start-immediately") {
      startupPolicy = requested;
    } else {
      warnings.push(
        "worktree.setupAgentStartupPolicy must be wait-for-setup or start-immediately; using the default",
      );
    }
  }

  return {
    ...(setupScript ? { setup: { script: setupScript, shell } } : {}),
    ...(archiveScript ? { archive: { script: archiveScript, shell } } : {}),
    sharedDirectories: normalizePathList(
      worktree?.sharedDirectories,
      "worktree.sharedDirectories",
      WORKTREE_HOOKS_LIMITS.sharedDirectories,
      warnings,
    ),
    startupPolicy,
    warnings,
  };
}

export interface ParsedWorktreeInclude {
  paths: string[];
  warnings: string[];
}

/** Parse `.worktreeinclude`: one literal path per line; globs and negation are skipped. */
export function parseWorktreeInclude(text: string): ParsedWorktreeInclude {
  const warnings: string[] = [];
  if (tooLarge(text, WORKTREE_HOOKS_LIMITS.includeBytes)) {
    return {
      paths: [],
      warnings: [
        `${WORKTREE_INCLUDE_FILE} is too large (limit ${WORKTREE_HOOKS_LIMITS.includeBytes} bytes); ignored`,
      ],
    };
  }
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("!")) {
      warnings.push(`${WORKTREE_INCLUDE_FILE}: negation is not supported; skipped "${line}"`);
      continue;
    }
    if (/[*?]/.test(line)) {
      warnings.push(`${WORKTREE_INCLUDE_FILE}: globs are not supported; skipped "${line}"`);
      continue;
    }
    const normalized = normalizeRepoRelativePath(line);
    if (!normalized) {
      warnings.push(`${WORKTREE_INCLUDE_FILE}: invalid path "${line}"`);
      continue;
    }
    if (seen.has(normalized)) continue;
    if (paths.length >= WORKTREE_HOOKS_LIMITS.includeEntries) {
      warnings.push(
        `${WORKTREE_INCLUDE_FILE}: only the first ${WORKTREE_HOOKS_LIMITS.includeEntries} entries are used`,
      );
      break;
    }
    seen.add(normalized);
    paths.push(normalized);
  }
  return { paths, warnings };
}

export function hashWorktreeHookScript(script: string): string {
  return createHash("sha256").update(script.trim()).digest("hex");
}

/** True when `child` resolves inside `parent` (both absolute, already realpathed). */
export function isContainedPath(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !isAbsolute(rel));
}

/**
 * Batch `git check-ignore` over stdin (NUL-separated), so long lists and
 * non-ASCII paths never depend on command-line limits or quoting.
 */
export async function gitCheckIgnored(
  repoRoot: string,
  paths: readonly string[],
  spawnFn: typeof spawn = spawn,
): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  return new Promise((resolve) => {
    const child = spawnFn("git", ["-C", repoRoot, "check-ignore", "-z", "--stdin"], {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    let stdout = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    // Exit code 1 just means "nothing ignored".
    child.on("error", () => resolve(new Set()));
    child.on("close", () => {
      resolve(new Set(stdout.split("\0").filter(Boolean)));
    });
    child.stdin?.end(paths.join("\0") + "\0");
  });
}

type PathEntryKind = "directory" | "file-or-directory";

async function validatePaths(
  repoRoot: string,
  paths: readonly string[],
  label: string,
  kind: PathEntryKind,
  warnings: string[],
): Promise<string[]> {
  if (paths.length === 0) return [];
  const realRoot = await realpath(repoRoot);
  const ignored = await gitCheckIgnored(repoRoot, paths);
  const valid: string[] = [];
  for (const rel of paths) {
    // Reject anything that cannot be relative before it reaches fs paths:
    // absolute paths, Windows drive letters, backslash separators and `..`
    // segments never resolve below the repo root.
    if (!rel || rel.startsWith("/") || /^[A-Za-z]:/.test(rel) || rel.split("/").includes("..") || rel.includes("\\")) {
      warnings.push(`${label}: skipped "${rel}" (outside the repository)`);
      continue;
    }
    const absolute = join(repoRoot, rel);
    let stats;
    try {
      stats = await lstat(absolute);
    } catch {
      warnings.push(`${label}: skipped "${rel}" (missing)`);
      continue;
    }
    if (kind === "directory" && !stats.isDirectory()) {
      warnings.push(`${label}: skipped "${rel}" (not a directory)`);
      continue;
    }
    if (!ignored.has(rel)) {
      warnings.push(`${label}: skipped "${rel}" (not gitignored)`);
      continue;
    }
    let realTarget: string;
    try {
      realTarget = await realpath(absolute);
    } catch {
      warnings.push(`${label}: skipped "${rel}" (unreadable)`);
      continue;
    }
    if (!isContainedPath(realRoot, realTarget)) {
      warnings.push(`${label}: skipped "${rel}" (resolves outside the repository)`);
      continue;
    }
    valid.push(rel);
  }
  return valid;
}

async function readTextIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Parse and validate a repository's provisioning configuration.
 * `repoRoot` must be the primary checkout: shared paths and includes materialize from it.
 */
export async function readWorktreeHooks(repoRoot: string): Promise<WorktreeHooksConfig> {
  const warnings: string[] = [];
  const configText = await readTextIfExists(join(repoRoot, WORKTREE_HOOKS_CONFIG_FILE));
  const parsed = configText === null
    ? { sharedDirectories: [], startupPolicy: "start-immediately" as const, warnings }
    : parseWorktreeYaml(configText);
  warnings.push(...parsed.warnings);

  const includeText = await readTextIfExists(join(repoRoot, WORKTREE_INCLUDE_FILE));
  const includeParsed = includeText === null ? { paths: [], warnings: [] } : parseWorktreeInclude(includeText);
  warnings.push(...includeParsed.warnings);

  const sharedDirectories = await validatePaths(
    repoRoot,
    parsed.sharedDirectories,
    "worktree.sharedDirectories",
    "directory",
    warnings,
  );
  const includePaths = await validatePaths(
    repoRoot,
    includeParsed.paths,
    WORKTREE_INCLUDE_FILE,
    "file-or-directory",
    warnings,
  );

  return {
    setup: parsed.setup
      ? { ...parsed.setup, hash: hashWorktreeHookScript(parsed.setup.script) }
      : null,
    archive: parsed.archive
      ? { ...parsed.archive, hash: hashWorktreeHookScript(parsed.archive.script) }
      : null,
    sharedDirectories,
    includePaths,
    startupPolicy: parsed.startupPolicy,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Approval store
// ---------------------------------------------------------------------------

export type WorktreeHookKind = "setup" | "archive";

interface ApprovalEntry {
  setup: string[];
  archive: string[];
}

interface ApprovalFile {
  version: 1;
  repos: Record<string, ApprovalEntry>;
}

export function worktreeHookApprovalsPath(): string {
  return join(dataRoot(), "worktree-hooks-approvals.json");
}

let approvalsQueue: Promise<unknown> = Promise.resolve();

/** Serialize read-modify-write inside this process (cross-process races stay unhandled). */
function withApprovalsLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = approvalsQueue.then(fn, fn);
  approvalsQueue = next.catch(() => undefined);
  return next;
}

async function readApprovalFile(path: string): Promise<ApprovalFile> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<ApprovalFile>;
    // Null prototype: a crafted `"__proto__"` key in the stored JSON must not
    // reach Object.prototype through the assignments below.
    const repos = Object.create(null) as Record<string, ApprovalEntry>;
    for (const [key, value] of Object.entries(parsed.repos ?? {})) {
      if (!isPlainRecord(value)) continue;
      const setup = Array.isArray(value.setup) ? value.setup.filter((v): v is string => typeof v === "string") : [];
      const archive = Array.isArray(value.archive) ? value.archive.filter((v): v is string => typeof v === "string") : [];
      repos[key] = { setup, archive };
    }
    return { version: 1, repos };
  } catch {
    return { version: 1, repos: {} };
  }
}

/** Write the new file first, then replace: a failed write never destroys the old file. */
async function writeApprovalFile(path: string, file: ApprovalFile): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(temp, JSON.stringify(file, null, 2) + "\n", { mode: 0o600 });
  await rename(temp, path);
}

async function repoApprovalKey(repoRoot: string): Promise<string> {
  try {
    return await realpath(repoRoot);
  } catch {
    return repoRoot;
  }
}

export async function isWorktreeHookApproved(
  repoRoot: string,
  kind: WorktreeHookKind,
  hash: string,
): Promise<boolean> {
  const key = await repoApprovalKey(repoRoot);
  const file = await readApprovalFile(worktreeHookApprovalsPath());
  return (file.repos[key]?.[kind] ?? []).includes(hash);
}

export async function rememberWorktreeHookApproval(
  repoRoot: string,
  kind: WorktreeHookKind,
  hash: string,
): Promise<void> {
  const key = await repoApprovalKey(repoRoot);
  await withApprovalsLock(async () => {
    const path = worktreeHookApprovalsPath();
    const file = await readApprovalFile(path);
    const entry = file.repos[key] ?? { setup: [], archive: [] };
    const list = entry[kind].filter((value) => value !== hash);
    list.push(hash);
    entry[kind] = list.slice(-WORKTREE_HOOKS_LIMITS.approvalsPerKind);
    file.repos[key] = entry;
    await writeApprovalFile(path, file);
  });
}

export async function revokeWorktreeHookApprovals(
  repoRoot: string,
  kind: WorktreeHookKind | "all" = "all",
): Promise<void> {
  const key = await repoApprovalKey(repoRoot);
  await withApprovalsLock(async () => {
    const path = worktreeHookApprovalsPath();
    const file = await readApprovalFile(path);
    if (kind === "all") delete file.repos[key];
    else if (file.repos[key]) file.repos[key][kind] = [];
    await writeApprovalFile(path, file);
  });
}

/** Test helper: drop the in-process approval queue. */
export function resetWorktreeHookApprovalQueueForTests(): void {
  approvalsQueue = Promise.resolve();
}
