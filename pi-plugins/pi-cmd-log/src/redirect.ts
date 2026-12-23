/**
 * redirectTargets: output-redirect files a command writes itself
 * (`cmd > log`, `2>> err.log`, `&> all.log`), so the logger keeps their
 * content even when nothing reaches the tool's stdout.
 *
 * Only file targets are returned: fd duplications (`2>&1`), input redirects
 * (`< file`, heredocs) and device sinks (`/dev/null`, `/dev/stdout`, ...) are
 * not logs. (`/dev/null` OUTPUT redirects are captured separately by
 * rewriteDevNullRedirects below, which points them at a managed log.)
 * Paths resolve the way the shell would for the common cases: `~` and a
 * leading $HOME expand, relative paths join the current directory, quotes are
 * already stripped by the parser. The current directory tracks a literal `cd`
 * in the same command (`cd build && make > out.log` writes build/out.log), is
 * isolated inside subshells and `$(...)`, and goes unknown after a `cd` this
 * parser cannot resolve (`cd $DIR`) - a relative target is then skipped rather
 * than guessed. A target still carrying an expansion is skipped too.
 */
import { homedir } from "node:os";
import { isAbsolute, normalize, resolve } from "node:path";
import { parse } from "unbash";

/** Operators that write to a file (fd forms included: `2>`, `2>>`, `&>`). */
const OUTPUT_OPS = new Set([">", ">>", ">|", "&>", "&>>"]);

interface WalkState {
  /** Directory the next command runs in; null = not resolvable. */
  cwd: string | null;
}

export function redirectTargets(command: string, cwd: string): string[] {
  if (!command.includes(">")) return [];
  let ast: any;
  try {
    ast = parse(command);
  } catch {
    return [];
  }
  if (!ast) return [];
  // unbash is tolerant: a partial tree with errors means we do not fully
  // understand the command, so do not guess at its redirect targets.
  if (Array.isArray(ast.errors) && ast.errors.length) return [];

  const out: string[] = [];
  const seen = new Set<string>();
  const visited = new WeakSet<object>();

  const addTarget = (redirect: any, st: WalkState): void => {
    if (!OUTPUT_OPS.has(String(redirect?.operator ?? ""))) return;
    const target = redirect.target;
    const raw = typeof target?.value === "string" ? target.value : typeof target?.text === "string" ? target.text : "";
    const path = resolveTarget(raw, st.cwd);
    if (path && !seen.has(path)) {
      seen.add(path);
      out.push(path);
    }
  };

  // A literal `cd` moves the following commands of this shell; an unresolvable
  // argument (variable, `-`, glob, …) makes the directory unknown.
  const applyCd = (node: any, st: WalkState): void => {
    const arg = (node.suffix ?? []).find((part: any) => part?.type === "Word");
    if (!arg) {
      st.cwd = homedir();
      return;
    }
    const raw = String(arg.value ?? arg.text ?? "");
    st.cwd = raw ? resolveTarget(raw, st.cwd) : homedir();
  };

  const commandName = (cmd: any): string | undefined => {
    const name = cmd?.name;
    if (!name) return undefined;
    return typeof name.value === "string" ? name.value : typeof name.text === "string" ? name.text : undefined;
  };

  const visit = (node: any, st: WalkState): void => {
    if (!node || typeof node !== "object" || visited.has(node)) return;
    visited.add(node);
    if (Array.isArray(node)) {
      for (const item of node) visit(item, st);
      return;
    }
    switch (node.type) {
      case "Script":
        for (const statement of node.commands ?? []) visit(statement, st);
        return;
      case "Statement":
        visit(node.command, st);
        return;
      case "AndOr":
        for (const cmd of node.commands ?? []) visit(cmd, st);
        return;
      case "Pipeline": {
        const cmds = node.commands ?? [];
        // Every stage of a multi-command pipeline runs in its own subshell:
        // a cd there never moves the shell that runs the next statement.
        if (cmds.length > 1) for (const cmd of cmds) visit(cmd, { cwd: st.cwd });
        else for (const cmd of cmds) visit(cmd, st);
        return;
      }
      case "Command": {
        for (const part of [...(node.prefix ?? []), ...(node.suffix ?? [])]) {
          if (part?.type === "Redirect") {
            visited.add(part);
            addTarget(part, st);
          } else {
            visit(part, st);
          }
        }
        visit(node.name, st);
        if (commandName(node) === "cd") applyCd(node, st);
        return;
      }
      case "Subshell": {
        // `cd` inside a subshell does not leak out.
        visit(node.body, { cwd: st.cwd });
        return;
      }
      case "CommandExpansion": {
        // $(...) / `...` run in their own subshell: same isolation rule.
        const inner: WalkState = { cwd: st.cwd };
        for (const child of childObjects(node)) visit(child, inner);
        return;
      }
      case "Redirect":
        addTarget(node, st);
        return;
      default:
        break;
    }
    // Any other construct (if/for/while/brace group/word…): visit its children
    // in source order with the current directory, sequentially (an `if` branch
    // that cds is assumed to have run - the common `cd x if needed` shape).
    for (const child of childObjects(node)) visit(child, st);
  };

  visit(ast, { cwd: cwd || process.cwd() });
  return out;
}

export interface DevNullRewriteOptions {
  /** Managed log file the bounded tee writes (reserved by the caller). */
  logPath: string;
  /** Bounded tee stage, e.g. `<node> tee-capped.mjs <log> <max>`. */
  teeCommand: string;
}

export interface DevNullRewrite {
  /** Command with its /dev/null output redirects sharing one drained fd. */
  command: string;
  /** Managed log paths (the tee target, one per bash call). */
  logPaths: string[];
}

/**
 * Shared fd the rewritten redirects duplicate. High enough to miss the fds
 * shell scripts normally use (0-9), low enough to exist on every platform
 * (git-bash included).
 */
const DEV_NULL_FD = 199;

/** Comparison form of the device sink (path module semantics per platform). */
const DEV_NULL = normalize("/dev/null");

function isDevNull(value: string): boolean {
  return value !== "" && normalize(value) === DEV_NULL;
}

/**
 * rewriteDevNullRedirects: keep output a command throws away.
 *
 * Output redirects whose target is exactly /dev/null (`> /dev/null`,
 * `2>>/dev/null`, `&> /dev/null`, `>| /dev/null`) are turned into duplications
 * of one fd that a bounded tee drains into a managed log:
 *
 *   { exec 199> >(<capped tee> > /dev/null); } 2>/dev/null || exec 199>/dev/null;
 *   cmd 2>&1 >&199
 *
 * The fd is opened ONCE per bash call, so a redirect inside a loop body pays
 * only a dup per iteration, and the capped tee keeps draining after its cap
 * (its stdout is /dev/null), so the command never sees SIGPIPE. The wrapper
 * leaves the command's exit status alone (no epilogue). Only output redirects
 * are touched: input redirects (`< /dev/null`), fd duplications (`2>&1`) and
 * other device sinks (`/dev/stdout`, ...) stay exactly as written. Returns
 * null when nothing matched, the command does not parse cleanly, or no
 * redirect had a prefix this rewrite understands.
 */
export function rewriteDevNullRedirects(command: string, opts: DevNullRewriteOptions): DevNullRewrite | null {
  if (!command.includes("/dev/null")) return null;
  let ast: any;
  try {
    ast = parse(command);
  } catch {
    return null;
  }
  if (!ast) return null;
  // unbash is tolerant: a partial tree with errors means positions cannot be trusted.
  if (Array.isArray(ast.errors) && ast.errors.length) return null;

  const hits: { start: number; targetStart: number; end: number }[] = [];
  const visited = new WeakSet<object>();
  const visit = (node: any): void => {
    if (!node || typeof node !== "object" || visited.has(node)) return;
    visited.add(node);
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (node.type === "Redirect") {
      const target = node.target;
      const value = typeof target?.value === "string" ? target.value : typeof target?.text === "string" ? target.text : "";
      const start = typeof node.pos === "number" ? node.pos : -1;
      const targetStart = typeof target?.pos === "number" ? target.pos : -1;
      const raw = typeof target?.text === "string" ? target.text : value;
      if (OUTPUT_OPS.has(String(node.operator ?? "")) && isDevNull(value) && start >= 0 && targetStart >= start) {
        hits.push({ start, targetStart, end: targetStart + raw.length });
      }
    }
    for (let proto = node; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
      for (const key of Object.getOwnPropertyNames(proto)) {
        if (key === "constructor" || key === "loc") continue;
        let child: unknown;
        try {
          child = node[key];
        } catch {
          continue;
        }
        if (child && typeof child === "object") visit(child);
      }
    }
  };
  visit(ast);
  if (!hits.length) return null;

  hits.sort((a, b) => a.start - b.start);
  const planned: { start: number; end: number; replacement: string }[] = [];
  for (const hit of hits) {
    const prefix = command.slice(hit.start, hit.targetStart);
    const m = /^(\d*)(&>>?|>>|>\||>)\s*$/.exec(prefix);
    if (!m) continue; // fd form this rewrite does not understand: leave it
    const [, fd, op] = m;
    // `&>` already means both streams; otherwise duplicate the original fd.
    const replacement = op.startsWith("&") ? `>&${DEV_NULL_FD} 2>&1` : `${fd}>&${DEV_NULL_FD}`;
    planned.push({ start: hit.start, end: hit.end, replacement });
  }
  if (!planned.length) return null;

  let out = command;
  for (const item of [...planned].reverse()) {
    out = out.slice(0, item.start) + item.replacement + out.slice(item.end);
  }
  // The fd is opened once; a loop body only duplicates it. If the tee cannot
  // be set up, fall back to the original sink (output discarded, as before).
  // The brace group scopes the stderr silencing: `exec ... 2>/dev/null` alone
  // would persist that redirect for the whole command.
  const prologue = `{ exec ${DEV_NULL_FD}> >(${opts.teeCommand} > /dev/null); } 2>/dev/null || exec ${DEV_NULL_FD}>/dev/null; `;
  return { command: prologue + out, logPaths: [opts.logPath] };
}

/** Child AST values of one node, own keys and unbash's prototype getters alike. */
function childObjects(node: any): unknown[] {
  const out: unknown[] = [];
  for (let proto = node; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    for (const key of Object.getOwnPropertyNames(proto)) {
      if (key === "constructor" || key === "loc") continue;
      let value: unknown;
      try {
        value = node[key];
      } catch {
        continue;
      }
      if (value && typeof value === "object") out.push(value);
    }
  }
  return out;
}

function resolveTarget(raw: string, cwd: string | null): string | null {
  let v = raw.trim();
  if (!v) return null;
  v = v.replace(/^\$\{?HOME\}?(?=\/|$)/, homedir());
  if (v === "~") v = homedir();
  else if (v.startsWith("~/")) v = homedir() + v.slice(1);
  if (!v || /[$`]/.test(v)) return null; // unresolved expansion
  if (v.startsWith("/dev/") || v.startsWith("/proc/")) return null;
  if (isAbsolute(v)) return normalize(v);
  if (!cwd) return null; // relative to a directory we lost track of
  return resolve(cwd, v);
}
