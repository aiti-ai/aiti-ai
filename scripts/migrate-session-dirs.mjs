#!/usr/bin/env node
/**
 * migrate-session-dirs — consolidate pi session files into the directory the
 * running pi build resolves, and quarantine duplicate "shell" files.
 *
 * Why this exists
 * ---------------
 * pi derives the session directory from the session header `cwd`:
 *   /home/w/workspace/proj → ~/.pi/agent/sessions/--home-w-workspace-proj--
 * Older builds (and the hand-written encoders that mirrored them) stripped the
 * home prefix instead:  .../sessions/-workspace-proj.
 *
 * `pi --session-id <id>` only looks in the directory it computes. A session whose
 * file lives in a legacy directory is therefore "not found", and pi creates a
 * NEW empty session with the same id. The pi-web host keeps listing the legacy
 * file, so opening the chat shows the old history while the live agent runs on
 * an empty context — and any auto-"Continue" makes that empty agent work on the
 * user's repository. Two files for one id make it permanent: the host attaches
 * one, the agent writes the other.
 *
 * This script moves the real history into the computed directory (same file
 * name), quarantines the duplicate shells, and verifies every byte by sha256.
 *
 * Two traps seen in production (2026-11-29) — read before trusting a past run:
 *   1. A full --apply was rolled back 56 minutes later: the manifest recorded 1295
 *      applied moves, yet 1289 files were back in their legacy dirs (legacy dir
 *      mtimes refreshed, journals show no actor — an out-of-process manual/script
 *      revert). "I ran --apply" is not evidence: right after the run, check that
 *      no *.jsonl is left under a single-dash legacy dir, and compare the manifest
 *      entries against where the files actually are.
 *   2. Some session files start with a host-written {"type":"title"} line, pushing
 *      the {"type":"session"} header to line 2. Reading only line 1 reports them as
 *      "no session header" and leaves them in place (pi's discovery misses them too).
 *
 * Usage
 *   node scripts/migrate-session-dirs.mjs                 # dry run (plan only)
 *   node scripts/migrate-session-dirs.mjs --apply         # do it (backup first)
 *   node scripts/migrate-session-dirs.mjs --cwd /home/w/workspace/proj
 *   node scripts/migrate-session-dirs.mjs --id <uuid> --id <uuid> --apply
 *
 *   --agent-dir <dir>  pi agent dir (default ~/.pi/agent)
 *   --backup <dir>     backup root (default <agent-dir>/sessions-backup-<ts>)
 *   --cwd <path>       only sessions whose header cwd matches this path
 *   --apply            move files (default: print the plan and exit)
 *   --allow-in-use     move files that a live process still holds (skipped by default)
 *   --json             machine-readable report on stdout
 *
 * Exit: 0 ok (dry run included), 1 on error or when files had to be skipped.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { agentDir as resolveAgentDir } from "../extensions/_shared/paths.ts";
import { pathToFileURL } from "node:url";

/** A duplicate is only treated as "real history + shell" when the size ratio is decisive. */
const SHELL_RATIO = 4;

/**
 * Encode a project path the way pi does (dist/core/session-manager.js):
 * strip one leading separator, turn `[/\\:]` into `-`, wrap in `--`.
 * Windows: C:\Users\user → --C--Users-user--
 */
export function encodeSessionDir(cwd) {
  return "--" + String(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--";
}

function parseArgs(argv) {
  const out = { apply: false, json: false, allowInUse: false, ids: [], agentDir: resolveAgentDir(), backup: null, cwd: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} requires a value`);
      return v;
    };
    if (a === "--apply") out.apply = true;
    else if (a === "--json") out.json = true;
    else if (a === "--allow-in-use") out.allowInUse = true;
    else if (a === "--agent-dir") out.agentDir = resolve(val());
    else if (a === "--backup") out.backup = resolve(val());
    else if (a === "--cwd") out.cwd = resolve(val());
    else if (a === "--id") out.ids.push(val());
    else if (a === "--help" || a === "-h") {
      console.log("usage: node scripts/migrate-session-dirs.mjs [--apply] [--agent-dir <dir>] [--cwd <path>] [--id <uuid>]... [--backup <dir>] [--allow-in-use] [--json]");
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  return out;
}

/** First line of a session file: { type: "session", id, cwd, ... }. */
function readSessionHeader(file) {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(8192);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const first = buf.subarray(0, n).toString("utf8").split("\n")[0];
    if (!first) return null;
    const rec = JSON.parse(first);
    if (rec?.type !== "session" || typeof rec.id !== "string") return null;
    return { id: rec.id, cwd: typeof rec.cwd === "string" ? rec.cwd : null };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function sha256(file) {
  const h = createHash("sha256");
  const fd = openSync(file, "r");
  const buf = Buffer.alloc(1024 * 1024);
  try {
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return h.digest("hex");
}

/** True when a live process still holds the file open (lsof may be absent). */
function inUse(file) {
  try {
    const out = execFileSync("lsof", ["-t", file], { encoding: "utf8" }).trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

/**
 * Session files pi can open: `<sessions>/<encoded-dir>/*.jsonl` (plus files directly under
 * the root, defensively). Subagent artifacts live in nested directories
 * (`<session>/<run>/run-0/session.jsonl`) and are NOT sessions — recursing into them used
 * to move/rename them into project buckets (2026-11-29), so this walk is depth-limited.
 */
function listSessionFiles(root) {
  const out = [];
  const pushFiles = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) if (e.isFile() && e.name.endsWith(".jsonl")) out.push(join(dir, e.name));
  };
  pushFiles(root);
  let dirs = [];
  try {
    dirs = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of dirs) if (e.isDirectory()) pushFiles(join(root, e.name));
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const sessionsRoot = join(args.agentDir, "sessions");
  if (!existsSync(sessionsRoot)) throw new Error(`sessions dir not found: ${sessionsRoot}`);
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
  const backupRoot = args.backup ?? join(args.agentDir, `sessions-backup-${stamp}`);

  const files = listSessionFiles(sessionsRoot);
  const skipped = [];
  const byId = new Map();
  for (const file of files) {
    const header = readSessionHeader(file);
    if (!header) {
      skipped.push({ file, reason: "no session header" });
      continue;
    }
    if (args.ids.length && !args.ids.includes(header.id)) continue;
    if (args.cwd && header.cwd !== args.cwd) continue;
    if (!header.cwd) {
      skipped.push({ file, reason: "header has no cwd" });
      continue;
    }
    const canonicalDir = join(sessionsRoot, encodeSessionDir(header.cwd));
    const size = statSync(file).size;
    const rec = { id: header.id, cwd: header.cwd, file, size, canonicalDir, canonical: dirname(file) === canonicalDir };
    // Duplicates are per (id, cwd): pi's lookup is scoped to the project it computes from
    // the header cwd, so the same id in two DIFFERENT projects is a fork artifact, not a
    // split — each copy just moves to its own bucket.
    const key = `${header.id}\u0000${header.cwd}`;
    const list = byId.get(key) ?? [];
    list.push(rec);
    byId.set(key, list);
  }

  /** Planned operations: { kind: "move"|"quarantine", from, to, id, size } */
  const plan = [];
  const warnings = [];
  for (const [key, list] of byId) {
    const id = list[0].id;
    if (list.length === 1) {
      const only = list[0];
      if (!only.canonical) {
        plan.push({ kind: "move", id, from: only.file, to: join(only.canonicalDir, basename(only.file)), size: only.size });
      }
      continue;
    }
    // Duplicate id: keep the largest file (real history), quarantine the rest.
    const sorted = [...list].sort((a, b) => b.size - a.size);
    const [keep, ...rest] = sorted;
    const decisive = rest.every((r) => keep.size >= r.size * SHELL_RATIO);
    if (!decisive) {
      warnings.push(`duplicate id ${id}: sizes too close (${list.map((r) => r.size).join(" / ")}) — left untouched, resolve manually`);
      continue;
    }
    plan.push({ kind: "move", id, from: keep.file, to: join(keep.canonicalDir, basename(keep.file)), size: keep.size, replacedBy: "largest" });
    for (const r of rest) plan.push({ kind: "quarantine", id, from: r.file, to: join(backupRoot, "quarantine", basename(r.file)), size: r.size });
  }

  const report = {
    apply: args.apply,
    sessionsRoot,
    backupRoot,
    scanned: files.length,
    matched: [...byId.values()].reduce((n, l) => n + l.length, 0),
    plan,
    warnings,
    skipped,
    applied: [],
  };

  if (!args.apply) {
    if (args.json) console.log(JSON.stringify(report, null, 2));
    else printPlan(report);
    process.exit(0);
  }

  const manifest = [];
  let failures = 0;
  for (const op of plan) {
    if (!args.allowInUse && inUse(op.from)) {
      skipped.push({ file: op.from, reason: "held open by a live process" });
      failures++;
      continue;
    }
    try {
      mkdirSync(dirname(op.to), { recursive: true });
      mkdirSync(join(backupRoot, op.kind === "quarantine" ? "quarantine" : "originals"), { recursive: true });
      const before = sha256(op.from);
      const backupTo = op.kind === "quarantine"
        ? op.to
        : join(backupRoot, "originals", basename(op.from));
      copyFileSync(op.from, backupTo);
      if (sha256(backupTo) !== before) throw new Error("backup sha256 mismatch");
      if (existsSync(op.to) && op.kind === "move") throw new Error(`target already exists: ${op.to}`);
      renameSync(op.from, op.to);
      const after = sha256(op.to);
      if (after !== before) throw new Error(`post-move sha256 mismatch (${after} != ${before})`);
      manifest.push({ ...op, sha256: before, backup: backupTo });
      report.applied.push({ id: op.id, kind: op.kind, to: op.to });
    } catch (error) {
      failures++;
      skipped.push({ file: op.from, reason: String(error?.message ?? error) });
    }
  }
  // An empty plan still writes a manifest: create the root so --apply on a clean tree
  // (nothing to move) exits 0 instead of failing on a missing directory.
  mkdirSync(backupRoot, { recursive: true });
  writeFileSync(join(backupRoot, "MANIFEST.json"), JSON.stringify({ at: new Date().toISOString(), sessionsRoot, manifest }, null, 2));

  if (args.json) console.log(JSON.stringify(report, null, 2));
  else {
    printPlan(report, true);
    console.log(`\nbackup: ${backupRoot}\nmanifest: ${join(backupRoot, "MANIFEST.json")}`);
  }
  process.exit(failures ? 1 : 0);
}

function printPlan(report, afterApply = false) {
  console.log(`[migrate-session-dirs] sessions: ${report.sessionsRoot}`);
  console.log(`[migrate-session-dirs] scanned ${report.scanned} file(s), matched ${report.matched}`);
  console.log(`[migrate-session-dirs] mode: ${report.apply ? (afterApply ? "applied" : "apply") : "dry-run (pass --apply to move)"}`);
  if (!report.plan.length) console.log("[migrate-session-dirs] nothing to do");
  for (const op of report.plan) {
    const rel = (p) => p.replace(report.sessionsRoot, "~");
    console.log(`  ${op.kind.padEnd(10)} ${op.id.slice(0, 8)}  ${rel(op.from)}  ->  ${op.kind === "quarantine" ? rel(op.to) : basename(op.to)}  (${op.size} bytes)`);
  }
  for (const w of report.warnings) console.log(`  ⚠ ${w}`);
  for (const s of report.skipped) console.log(`  ✗ skipped ${s.file}: ${s.reason}`);
  if (report.applied?.length) console.log(`[migrate-session-dirs] applied ${report.applied.length} operation(s)`);
}

// pathToFileURL: the naive `file://${argv[1]}` spelling never matches on Windows
// (import.meta.url is "file:///D:/a.mjs" with forward slashes, argv[1] "D:\a.mjs"),
// so main() silently never ran there.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(`[migrate-session-dirs] ${error?.message ?? error}`);
    process.exit(1);
  }
}
