/**
 * session-manager handoff - write the package and keep it bounded.
 *
 * A package is `<stateDir>/handoff/<pi session id>/` with `summary.md` and
 * `transcript.jsonl`. Packages live in the state tier because the source
 * session may be gone; the byte cap below is the retention policy.
 */
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IndexedMessage, ParsedSessionFile } from "../session-file.ts";
import { buildHandoffJsonl } from "./handoff-jsonl.ts";
import { buildHandoffSummary } from "./handoff-summary.ts";
import { buildHandoffPrompt } from "./handoff-prompt.ts";

/** Package layout version recorded beside an import; bump when paths or files change. */
export const HANDOFF_PACKAGE_VERSION = 1;
export const HANDOFF_MAX_BYTES_DEFAULT = 100 * 1024 * 1024;
export const HANDOFF_TAIL_CHARS_DEFAULT = 36_000;
/** Never sweep a package this fresh: a just-started session may still be reading it. */
const SWEEP_PROTECT_MS = 60 * 60 * 1000;

export interface HandoffPackageOptions {
  stateDir: string;
  sessionId: string;
  parsed: ParsedSessionFile;
  agentId: string;
  sourceSid: string;
  sourcePath?: string;
  /** Packages still referenced by a live import record; never swept. */
  protectDirs?: readonly string[];
  maxBytes?: number;
  tailChars?: number;
  now?: Date;
}

export interface HandoffPackage {
  dir: string;
  summaryPath: string;
  transcriptPath: string;
  summary: string;
  prompt: string;
  transcriptLines: number;
  transcriptBytes: number;
  removedPackages: number;
}

export function handoffRoot(stateDir: string): string {
  return join(stateDir, "handoff");
}

/** The last `maxChars` of the conversation, oldest included line first. */
export function buildHandoffTail(
  messages: readonly IndexedMessage[],
  maxChars: number
): string {
  if (maxChars <= 0) return "";
  const parts: string[] = [];
  for (const message of messages) {
    const tool = message.tool
      ? `[tool ${message.tool.name}]${message.tool.output ? `\n${message.tool.output}` : ""}`
      : "";
    const text = [tool, message.text ?? ""].filter((part) => part.trim()).join("\n");
    if (text.trim()) parts.push(text.trim());
  }
  const joined = parts.join("\n\n");
  return joined.length <= maxChars ? joined : joined.slice(-maxChars);
}

function directorySize(dir: string): number {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of entries) {
    const path = join(dir, entry.name);
    try {
      if (entry.isDirectory()) total += directorySize(path);
      else if (entry.isFile()) total += statSync(path).size;
    } catch {
      // A file removed mid-scan simply contributes nothing.
    }
  }
  return total;
}

export interface SweepHandoffInput {
  root: string;
  maxBytes: number;
  now?: number;
  /** Directories never swept (the package just written and packages still in use). */
  protectDirs?: readonly string[];
}

/** Delete the oldest packages until the tree fits the cap. Returns how many were removed. */
export function sweepHandoffPackages(input: SweepHandoffInput): number {
  let names: string[];
  try {
    names = readdirSync(input.root);
  } catch {
    return 0;
  }
  const now = input.now ?? Date.now();
  const protect = new Set(input.protectDirs ?? []);
  const entries = names.flatMap((name) => {
    const dir = join(input.root, name);
    try {
      const stat = statSync(dir);
      return stat.isDirectory() ? [{ dir, size: directorySize(dir), mtimeMs: stat.mtimeMs }] : [];
    } catch {
      return [];
    }
  });
  let total = entries.reduce((sum, entry) => sum + entry.size, 0);
  if (total <= input.maxBytes) return 0;
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let removed = 0;
  for (const entry of entries) {
    if (total <= input.maxBytes) break;
    if (protect.has(entry.dir) || now - entry.mtimeMs < SWEEP_PROTECT_MS) continue;
    try {
      rmSync(entry.dir, { recursive: true, force: true });
      total -= entry.size;
      removed++;
    } catch {
      // A locked package is retried on the next write.
    }
  }
  return removed;
}

export function writeHandoffPackage(options: HandoffPackageOptions): HandoffPackage {
  const now = options.now ?? new Date();
  const generatedAt = now.toISOString();
  const dir = join(handoffRoot(options.stateDir), options.sessionId);
  mkdirSync(handoffRoot(options.stateDir), { recursive: true, mode: 0o700 });
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const jsonl = buildHandoffJsonl(options.parsed, {
    agentId: options.agentId,
    sourceSid: options.sourceSid,
    ...(options.sourcePath ? { sourcePath: options.sourcePath } : {}),
    generatedAt,
  });
  const transcriptPath = join(dir, "transcript.jsonl");
  writeFileSync(transcriptPath, jsonl.lines.join(""), { mode: 0o600 });

  const summary = buildHandoffSummary({
    parsed: options.parsed,
    agentId: options.agentId,
    counts: jsonl.counts,
    transcriptPath,
    transcriptLines: jsonl.lines.length,
    transcriptBytes: jsonl.bytes,
  });
  const summaryPath = join(dir, "summary.md");
  writeFileSync(summaryPath, summary, { mode: 0o600 });

  const prompt = buildHandoffPrompt({
    summary,
    summaryPath,
    transcriptPath,
    tail: buildHandoffTail(options.parsed.messages, options.tailChars ?? HANDOFF_TAIL_CHARS_DEFAULT),
  });

  const removedPackages = sweepHandoffPackages({
    root: handoffRoot(options.stateDir),
    maxBytes: options.maxBytes ?? HANDOFF_MAX_BYTES_DEFAULT,
    protectDirs: [dir, ...(options.protectDirs ?? [])],
    now: now.getTime(),
  });

  return {
    dir,
    summaryPath,
    transcriptPath,
    summary,
    prompt,
    transcriptLines: jsonl.lines.length,
    transcriptBytes: jsonl.bytes,
    removedPackages,
  };
}
