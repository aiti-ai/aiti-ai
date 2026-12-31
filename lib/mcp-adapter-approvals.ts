import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { McpAdapterApprovalState } from "./api-types.ts";
import { isRecord } from "./is-record.ts";

/**
 * Read-only view of pi-mcp-adapter's project-server approval store
 * (`<agentDir>/mcp-project-approvals.json`). Approvals are written only by a
 * trusted interactive Pi session (or `settings.projectServers: "allow"`); Pi Web
 * never writes them.
 */

export interface McpAdapterApprovalRecord {
  projectRoot: string;
  serverName: string;
  definitionHash: string;
  approvedAt: string;
  kind?: "scriptTool";
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => [key, canonicalize(entry)]));
}

export function hashMcpAdapterDefinition(definition: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonicalize(definition))).digest("hex");
}

/** Read the adapter approval store; a missing/invalid file reads as no approvals. */
export function readMcpAdapterApprovals(agentDir: string): McpAdapterApprovalRecord[] {
  const path = join(agentDir, "mcp-project-approvals.json");
  if (!existsSync(path)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.approvals)) return [];
    return parsed.approvals.filter((entry): entry is McpAdapterApprovalRecord =>
      isRecord(entry)
      && typeof entry.projectRoot === "string"
      && typeof entry.serverName === "string"
      && typeof entry.definitionHash === "string"
      && typeof entry.approvedAt === "string"
      && (entry.kind === undefined || entry.kind === "scriptTool"));
  } catch {
    return [];
  }
}

/**
 * pi-mcp-adapter's approval scope for a project folder: the canonical folder,
 * except a linked git worktree shares approvals with its repository (matching
 * the adapter's own worktree-aware key).
 */
export function mcpAdapterApprovalScope(cwd: string): string {
  let root: string;
  try {
    root = realpathSync.native(cwd);
  } catch {
    root = resolve(cwd);
  }
  for (let dir = root; ; dir = dirname(dir)) {
    const dotGit = join(dir, ".git");
    if (existsSync(dotGit)) {
      const repoScope = linkedWorktreeRepoScope(dotGit);
      return repoScope ? join(repoScope, relative(dir, root)) : root;
    }
    if (dirname(dir) === dir) return root;
  }
}

function linkedWorktreeRepoScope(dotGit: string): string | undefined {
  try {
    if (!lstatSync(dotGit).isFile()) return undefined;
    const pointer = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
    if (!pointer) return undefined;
    const adminDir = realpathSync.native(resolve(dirname(dotGit), pointer));
    const backLink = readFileSync(join(adminDir, "gitdir"), "utf8").trim();
    if (realpathSync.native(resolve(adminDir, backLink)) !== realpathSync.native(dotGit)) return undefined;
    const commonDir = dirname(dirname(adminDir));
    const bare = /^\s*bare\s*=\s*(true|yes|on|1)\s*$/im.test(readFileSync(join(commonDir, "config"), "utf8"));
    return basename(commonDir) === ".git" && !bare ? dirname(commonDir) : `git-dir:${commonDir}`;
  } catch {
    return undefined;
  }
}

export function mcpAdapterApprovalState(options: {
  trusted: boolean;
  serverPolicy?: "ask" | "allow";
  records: readonly McpAdapterApprovalRecord[];
  scope: string;
  name: string;
  definitionHash?: string;
}): McpAdapterApprovalState {
  if (!options.trusted) return "untrusted";
  if (options.serverPolicy === "allow") return "approved";
  if (!options.definitionHash) return "required";
  const approved = options.records.some((entry) =>
    entry.kind === undefined
    && entry.serverName === options.name
    && entry.definitionHash === options.definitionHash
    && entry.projectRoot === options.scope);
  return approved ? "approved" : "required";
}
