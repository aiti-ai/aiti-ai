/**
 * redirectTargets: output-redirect files a command writes itself
 * (`cmd > log`, `2>> err.log`, `&> all.log`), so the logger keeps their
 * content even when nothing reaches the tool's stdout.
 *
 * Only file targets are returned: fd duplications (`2>&1`), input redirects
 * (`< file`, heredocs) and device sinks (/dev/null, /dev/stdout, ...) are not
 * logs. Paths resolve the way the shell would for the common cases: `~` and a
 * leading $HOME expand, relative paths join the call's cwd, quotes are already
 * stripped by the parser. A target still carrying an expansion (`$OUT`,
 * backticks) is skipped - it cannot be resolved reliably from here.
 */
import { homedir } from "node:os";
import { isAbsolute, normalize, resolve } from "node:path";
import { parse } from "unbash";

/** Operators that write to a file (fd forms included: `2>`, `2>>`, `&>`). */
const OUTPUT_OPS = new Set([">", ">>", ">|", "&>", "&>>"]);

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
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (visited.has(node as object)) return;
    visited.add(node as object);
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const n = node as Record<string, any>;
    if (n.type === "Redirect" && OUTPUT_OPS.has(String(n.operator ?? ""))) {
      const target = n.target;
      const raw = typeof target?.value === "string" ? target.value : typeof target?.text === "string" ? target.text : "";
      const path = resolveTarget(raw, cwd);
      if (path && !seen.has(path)) {
        seen.add(path);
        out.push(path);
      }
    }
    // unbash exposes parts of its nodes as prototype getters (same walk as wrap.ts).
    for (let proto = n; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
      for (const key of Object.getOwnPropertyNames(proto)) {
        if (key === "constructor" || key === "loc") continue;
        let value: unknown;
        try {
          value = n[key];
        } catch {
          continue;
        }
        if (value && typeof value === "object") visit(value);
      }
    }
  };
  visit(ast);
  return out;
}

function resolveTarget(raw: string, cwd: string): string | null {
  let v = raw.trim();
  if (!v) return null;
  v = v.replace(/^\$\{?HOME\}?(?=\/|$)/, homedir());
  if (v === "~") v = homedir();
  else if (v.startsWith("~/")) v = homedir() + v.slice(1);
  if (!v || /[$`]/.test(v)) return null; // unresolved expansion
  if (v.startsWith("/dev/") || v.startsWith("/proc/")) return null;
  return isAbsolute(v) ? normalize(v) : resolve(cwd || ".", v);
}
