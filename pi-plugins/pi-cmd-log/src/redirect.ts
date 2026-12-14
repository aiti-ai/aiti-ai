/**
 * redirectTargets: output-redirect files a command writes itself
 * (`cmd > log`, `2>> err.log`, `&> all.log`), so the logger keeps their
 * content even when nothing reaches the tool's stdout.
 *
 * Only file targets are returned: fd duplications (`2>&1`), input redirects
 * (`< file`, heredocs) and device sinks (/dev/null, /dev/stdout, ...) are not
 * logs. Paths resolve the way the shell would for the common cases: `~` and a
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
