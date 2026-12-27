/**
 * session-manager — convert an external agent session into a native pi session.
 *
 * Conversion = creating a NEW pi .jsonl file (the external artifact is never
 * touched). The imported session lands in the ORIGINAL project cwd so it shows
 * up in that project's sidebar naturally; the name gets an "[agent]" prefix;
 * a session_info line records provenance for idempotency (§4.5 of the plan).
 *
 * Since the handoff-package change the new session does NOT replay the whole
 * conversation: the full record is written to <stateDir>/handoff/<sessionId>/
 * as JSONL, and the first user message is a summary + path prompt the agent
 * reads on demand. Tool rows stay in the JSONL instead of being flattened into
 * text.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ParsedExtSession } from "./types.ts";
import { HANDOFF_PACKAGE_VERSION, writeHandoffPackage } from "../handoff/handoff-package.ts";

export interface ImportHandoff {
  dir: string;
  summaryPath: string;
  transcriptPath: string;
  v: number;
}

export interface ImportResult {
  sessionId: string;
  path: string;
  handoff: ImportHandoff;
}

export interface WritePiSessionOptions {
  homeDir: string;
  agentId: string;
  sourceSid: string;
  sourcePath?: string;
  /** Used when the source records no project path (e.g. Zed global threads). */
  fallbackCwd?: string;
  /** Handoff packages live under `<stateDir>/handoff` (state tier, not cache). */
  stateDir: string;
  /** Handoff packages of imports whose pi session still exists; never swept. */
  protectDirs?: readonly string[];
  maxHandoffBytes?: number;
  tailChars?: number;
  now?: Date;
}

/**
 * Encode cwd the way pi does: /home/w/x → --home-wind-x (leading + trailing dash).
 * 清洗正则对齐宿主 SDK（pi-coding-agent dist/core/session-manager.js:245，lessons §0.3）：
 * 剥一个前导 / 或 \，[/\: → -（盘符冒号一并清洗）——C:\Users\user → --C--Users-user--
 * （155 实证宿主即该形态；旧实现只 replace /，win 下产出含 :\ 的非法 slug）。
 */
export function encodeCwd(cwd: string): string {
  return "--" + cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--";
}

/** pi filename timestamp: 2026-08-17T00-27-14-727Z (dashes inside the time part). */
function fileNameTs(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return new Date().toISOString().replace(/:/g, "-").replace(/\./g, "-");
  return d.toISOString().replace(/^(\d{4}-\d{2}-\d{2}T)(\d{2}):(\d{2}):(\d{2})\.(\d{3})Z$/, "$1$2-$3-$4-$5Z");
}

function line(obj: unknown): string {
  return JSON.stringify(obj) + "\n";
}

/**
 * Write the converted session file. Returns null when the target is unwritable
 * or cwd is missing; the handoff package is removed again on that path.
 */
export function writePiSession(parsed: ParsedExtSession, opts: WritePiSessionOptions): ImportResult | null {
  const cwd = parsed.meta.cwd || opts.fallbackCwd || "";
  if (!cwd) return null;

  const dir = join(opts.homeDir, ".pi", "agent", "sessions", encodeCwd(cwd));
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

  const sessionId = randomUUID();
  const createdIso = parsed.meta.created || new Date().toISOString();
  const path = join(dir, `${fileNameTs(createdIso)}_${sessionId}.jsonl`);

  const handoff = writeHandoffPackage({
    stateDir: opts.stateDir,
    sessionId,
    parsed,
    agentId: opts.agentId,
    sourceSid: opts.sourceSid,
    sourcePath: opts.sourcePath ?? parsed.meta.path,
    ...(opts.protectDirs ? { protectDirs: opts.protectDirs } : {}),
    ...(opts.maxHandoffBytes !== undefined ? { maxBytes: opts.maxHandoffBytes } : {}),
    ...(opts.tailChars !== undefined ? { tailChars: opts.tailChars } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });

  const namePrefix = `[${opts.agentId}] `;
  const baseName = parsed.meta.name ?? parsed.meta.firstMessage.slice(0, 60) ?? "";
  const lines = [
    line({ type: "session", version: 3, id: sessionId, timestamp: createdIso, cwd }),
    line({
      type: "session_info",
      name: namePrefix + baseName.trim(),
      importedFrom: `${opts.agentId}:${opts.sourceSid}`,
      sourcePath: opts.sourcePath ?? parsed.meta.path,
      importedAt: new Date().toISOString(),
      handoff: {
        v: HANDOFF_PACKAGE_VERSION,
        dir: handoff.dir,
        summaryPath: handoff.summaryPath,
        transcriptPath: handoff.transcriptPath,
      },
    }),
    line({
      type: "message",
      id: randomUUID(),
      timestamp: createdIso,
      message: { role: "user", content: [{ type: "text", text: handoff.prompt }] },
    }),
  ];

  try {
    writeFileSync(path, lines.join(""), { flag: "wx" });
  } catch {
    // Never leave a package without a session that points at it.
    rmSync(handoff.dir, { recursive: true, force: true });
    return null;
  }

  return {
    sessionId,
    path,
    handoff: {
      v: HANDOFF_PACKAGE_VERSION,
      dir: handoff.dir,
      summaryPath: handoff.summaryPath,
      transcriptPath: handoff.transcriptPath,
    },
  };
}
