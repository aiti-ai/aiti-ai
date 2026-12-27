/**
 * wrapCommand: insert a tee stage before the FIRST filtering command of a
 * pipeline so the part of the stream later stages consume and discard is
 * preserved on disk.
 *
 * The rewrite is conservative by design: it either produces a command with
 * identical semantics (tee only copies the stream) or leaves the command
 * untouched. Only one tee is inserted per pipeline: a second filter's input is
 * a subset of the first tee's capture. Skipped forms: process substitution,
 * `|&` pipelines, a pipeline whose head is itself a filter (no upstream stream
 * to capture), filter stages carrying an assignment or redirect prefix (a tee
 * inserted there would steal the prefix), and any insertion that would land
 * inside a heredoc stream (its body or closing delimiter line) -- a heredoc
 * elsewhere in the command no longer blocks a tee outside it. Command
 * substitution / backticks are supported: unbash reports absolute positions
 * for the nested pipeline, so the insertion lands at the right offset.
 *
 * Which commands count as filters is configurable (config.ts): builtin
 * tail/head/grep family/awk/sed/cut/sort/uniq/jq/wc, plus user commands, minus
 * user-disabled ones.
 */
import { parse } from "unbash";
import { captureCommands } from "./config.ts";

export interface TeeCapture {
  /** Log file this capture writes. */
  logPath: string;
  /** The original command text upstream of the tee (what the capture holds). */
  before: string;
  /** The filter stage the tee was inserted before (command name). */
  stage: string;
}

export interface WrapResult {
  /** Rewritten command (always differs from the input). */
  wrapped: string;
  /** Tee log paths in command order. */
  teeLogs: string[];
  /** Per-insertion capture metadata (header annotation, one per tee log). */
  teeCaptures: TeeCapture[];
}

interface Insertion {
  pos: number;
  text: string;
  logPath: string;
  before: string;
  stage: string;
}

/** Node types whose presence anywhere in the command disables the rewrite. */
const UNSAFE_TYPES = new Set(["ProcessSubstitution"]);

function walk(node: unknown, visit: (n: any) => void, seen = new WeakSet<object>()): void {
  if (!node || typeof node !== "object") return;
  const obj = node as object;
  if (seen.has(obj)) return;
  seen.add(obj);
  if (Array.isArray(obj)) {
    for (const item of obj) walk(item, visit, seen);
    return;
  }
  const n = obj as Record<string, any>;
  if (typeof n.type === "string") visit(n);
  // unbash exposes parts of its nodes as prototype getters, so own enumerable
  // keys alone would miss e.g. ProcessSubstitution inside a Word.
  for (let proto = n; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    for (const key of Object.getOwnPropertyNames(proto)) {
      if (key === "constructor" || key === "loc") continue;
      let value: unknown;
      try {
        value = n[key];
      } catch {
        continue;
      }
      if (value && typeof value === "object") walk(value, visit, seen);
    }
  }
}

/**
 * Span of the heredoc stream: from the first here-document body to the end of
 * the last closing delimiter. Text inserted inside it is consumed as heredoc
 * content (or appended to a delimiter line) instead of running as shell code,
 * so an insertion there skips the rewrite. Deliberately one span across every
 * heredoc: with several heredocs in one command a tee between two of them can
 * be lost, which is the conservative side. null when there is no heredoc.
 */
function heredocSpan(ast: any): { start: number; end: number } | null {
  let start = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  walk(ast, (n) => {
    if (n.type !== "HereDoc") return;
    const bodyPos = typeof n.body?.pos === "number" ? n.body.pos : undefined;
    if (bodyPos === undefined) return;
    const bodyEnd = typeof n.body?.end === "number" ? n.body.end : bodyPos;
    const closingEnd = typeof n.closing?.end === "number" ? n.closing.end : bodyEnd;
    start = Math.min(start, bodyPos);
    end = Math.max(end, closingEnd);
  });
  return start === Number.POSITIVE_INFINITY ? null : { start, end };
}

function commandName(cmd: any): string | undefined {
  const name = cmd?.name;
  if (!name) return undefined;
  return typeof name.value === "string" ? name.value : typeof name.text === "string" ? name.text : undefined;
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Rewrite `command` for logging. `logPathFactory(seq)` returns the tee log path
 * for the seq-th insertion (0-based); `teeCommandFactory` turns one log path
 * into the tee stage to insert (defaults to a plain `tee <log>`). Returns null
 * when nothing was rewritten (no tail/head, unparsable, or a skipped construct).
 */
export function wrapCommand(
  command: string,
  logPathFactory: (seq: number) => string,
  teeCommandFactory: (logPath: string) => string = (logPath) => `tee ${shellQuote(logPath)}`,
): WrapResult | null {
  // Fast path: no capture command name appears, so skip parsing entirely.
  const capture = captureCommands();
  if (![...capture].some((name) => command.includes(name))) return null;

  let ast: any;
  try {
    ast = parse(command);
  } catch {
    return null;
  }
  if (!ast) return null;
  // unbash is tolerant: a partial tree with errors means we do not fully
  // understand the command, so leave it exactly as written.
  if (Array.isArray(ast.errors) && ast.errors.length) return null;

  // Unsafe constructs anywhere in the command: leave it exactly as written.
  let unsafe = false;
  walk(ast, (n) => {
    if (UNSAFE_TYPES.has(n.type)) unsafe = true;
  });
  if (unsafe) return null;

  const pipelines: any[] = [];
  walk(ast, (n) => {
    if (n.type === "Pipeline") pipelines.push(n);
  });

  const insertions: Insertion[] = [];
  for (const pipeline of pipelines) {
    const commands: any[] = Array.isArray(pipeline.commands) ? pipeline.commands : [];
    const operators: string[] = Array.isArray(pipeline.operators) ? pipeline.operators : [];
    if (operators.includes("|&")) return null;
    // The head is itself a filter (e.g. `head -1 file | grep x`): it consumes
    // files/args, not an upstream stream, so there is nothing full to capture.
    const headName = commandName(commands[0]);
    if (headName && capture.has(headName)) continue;

    for (let i = 1; i < commands.length; i++) {
      const name = commandName(commands[i]);
      if (!name || !capture.has(name)) continue;
      // Assignment/redirect prefix would attach to the inserted tee instead.
      if (Array.isArray(commands[i].prefix) && commands[i].prefix.length > 0) continue;
      // An existing tee upstream already captures the stream.
      let hasTee = false;
      for (let j = 0; j < i; j++) {
        if (commandName(commands[j]) === "tee") {
          hasTee = true;
          break;
        }
      }
      if (hasTee) break;
      const pos = typeof commands[i].pos === "number" ? commands[i].pos : -1;
      if (pos < 0) continue;
      const logPath = logPathFactory(insertions.length);
      insertions.push({ pos, text: `${teeCommandFactory(logPath)} | `, logPath, before: command.slice(0, pos).trimEnd(), stage: name });
      break; // one tee per pipeline: later filters see a subset of this capture
    }
  }
  if (!insertions.length) return null;
  // An insertion inside the heredoc stream would become heredoc content: skip.
  const heredoc = heredocSpan(ast);
  if (heredoc && insertions.some((ins) => ins.pos >= heredoc.start && ins.pos <= heredoc.end)) return null;

  insertions.sort((a, b) => b.pos - a.pos);
  let wrapped = command;
  for (const ins of insertions) {
    wrapped = wrapped.slice(0, ins.pos) + ins.text + wrapped.slice(ins.pos);
  }
  const teeLogs = [...insertions].sort((a, b) => a.pos - b.pos).map((ins) => ins.logPath);
  const teeCaptures = [...insertions].sort((a, b) => a.pos - b.pos).map((ins) => ({ logPath: ins.logPath, before: ins.before, stage: ins.stage }));
  return { wrapped, teeLogs, teeCaptures };
}
