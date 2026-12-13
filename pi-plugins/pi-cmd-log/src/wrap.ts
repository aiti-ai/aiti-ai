/**
 * wrapCommand: insert a tee stage before pipe-fed tail/head stages so the part
 * of the stream they consume and discard is preserved on disk.
 *
 * The rewrite is conservative by design: it either produces a command with
 * identical semantics (tee only copies the stream) or leaves the command
 * untouched. Skipped forms: heredocs, process substitution, `|&` pipelines,
 * and tail/head stages carrying an assignment or redirect prefix (a tee
 * inserted there would steal the prefix). Command substitution / backticks
 * are supported: unbash reports absolute positions for the nested pipeline,
 * so the insertion lands at the right offset in the original command.
 */
import { parse } from "unbash";

export interface WrapResult {
  /** Rewritten command (always differs from the input). */
  wrapped: string;
  /** Tee log paths in command order. */
  teeLogs: string[];
}

interface Insertion {
  pos: number;
  text: string;
  logPath: string;
}

/** Node types whose presence anywhere in the command disables the rewrite. */
const UNSAFE_TYPES = new Set(["HereDoc", "ProcessSubstitution"]);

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
  // Fast path: most commands never mention tail/head, so skip parsing entirely.
  if (!command.includes("tail") && !command.includes("head")) return null;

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

    for (let i = 1; i < commands.length; i++) {
      const name = commandName(commands[i]);
      if (name !== "tail" && name !== "head") continue;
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
      if (hasTee) continue;
      const pos = typeof commands[i].pos === "number" ? commands[i].pos : -1;
      if (pos < 0) continue;
      const logPath = logPathFactory(insertions.length);
      insertions.push({ pos, text: `${teeCommandFactory(logPath)} | `, logPath });
    }
  }
  if (!insertions.length) return null;

  insertions.sort((a, b) => b.pos - a.pos);
  let wrapped = command;
  for (const ins of insertions) {
    wrapped = wrapped.slice(0, ins.pos) + ins.text + wrapped.slice(ins.pos);
  }
  const teeLogs = [...insertions].sort((a, b) => a.pos - b.pos).map((ins) => ins.logPath);
  return { wrapped, teeLogs };
}
