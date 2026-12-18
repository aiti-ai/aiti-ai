// JavaScript runtime selection for the local pi-web server.
//
// The desktop launcher never bundles a runtime: it uses what the machine has.
// Bun is preferred (the production instance runs on it and starts faster),
// Node is the fallback. Every lookup is injectable so tests need neither.

import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";

export const RUNTIME_KINDS = ["auto", "bun", "node"];

function defaultExists(path) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The PATH key as spelled in `env` (Windows: `Path`); a plain object copied
 * from process.env loses Node's case-insensitive lookup, so never assume `PATH`. */
export function pathKeyOf(env) {
  return Object.keys(env).find((name) => name.toUpperCase() === "PATH") || "PATH";
}

/** Find an executable on PATH. Windows shims carry an extension, so try the
 * common ones in order instead of assuming `name` is directly executable. */
export function findOnPath(name, { env = process.env, platform = process.platform, exists = defaultExists } = {}) {
  const dirs = String(env[pathKeyOf(env)] || "").split(delimiter).filter(Boolean);
  const names = platform === "win32" ? [name, `${name}.exe`, `${name}.cmd`, `${name}.bat`] : [name];
  for (const dir of dirs) {
    for (const candidate of names) {
      const full = join(dir, candidate);
      if (exists(full)) return full;
    }
  }
  return null;
}

/** Resolve `--runtime auto|bun|node` — or an absolute binary path, as the
 * autostart entry pins it — to `{ kind, bin }`. auto = bun when present,
 * otherwise node. An explicit kind that is missing is an error (never silently
 * falls back to the other runtime). `pathDirs` are searched before PATH: a
 * desktop or login session often lacks ~/.bun/bin, ~/.local/bin and the npm
 * global prefix on PATH, and bun being installed must not depend on that. The
 * kind of a pinned path comes from its file name (bun*, else node). */
export function resolveRuntime({
  explicit = "auto",
  env = process.env,
  platform = process.platform,
  find = findOnPath,
  exists = defaultExists,
  stat = (path) => statSync(path),
  pathDirs = [],
} = {}) {
  const searchEnv = withPathDirs(env, pathDirs);
  const mode = String(explicit || "auto").toLowerCase();
  if (!RUNTIME_KINDS.includes(mode)) {
    if (!/[\\/]/.test(mode)) throw new Error(`unknown runtime ${explicit} (expected auto, bun, node or a binary path)`);
    const bin = String(explicit).replace(/[\\/]+$/, "");
    let isFile = false;
    try {
      isFile = exists(bin) && stat(bin).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) throw new Error(`runtime binary not found or not executable: ${explicit}`);
    const name = bin.split(/[\\/]/).pop();
    return { kind: /^bun/i.test(name) ? "bun" : "node", bin };
  }
  if (mode === "bun" || mode === "auto") {
    const bun = find("bun", { env: searchEnv, platform });
    if (bun) return { kind: "bun", bin: bun };
    if (mode === "bun") throw new Error("--runtime bun but bun is not on PATH");
  }
  const node = find("node", { env: searchEnv, platform });
  if (node) return { kind: "node", bin: node };
  throw new Error("no JavaScript runtime found: install bun (https://bun.sh) or Node.js 22.19+ (https://nodejs.org)");
}

/** PATH with `dirs` prepended (Windows spells the key `Path`; keep it). */
export function withPathDirs(env, dirs = []) {
  const key = pathKeyOf(env);
  const current = String(env[key] || "").split(delimiter).filter(Boolean);
  const merged = [...dirs, ...current].filter((dir, index, all) => dir && all.indexOf(dir) === index);
  return { ...env, [key]: merged.join(delimiter) };
}

/** A shim (npm/bun launcher script) is executed directly; a JS entry runs under
 * the selected runtime. Keeps Windows `.cmd` shims out of `bun --bun`. */
export function effectiveRuntime(runtime, cli) {
  return cli.kind === "shim" ? { kind: "shim", bin: cli.cli } : runtime;
}

/** Fixed argv for a background pi-web server. `bun --bun` forces the Bun
 * runtime for the launcher (its shebang is node). */
export function serverStartArgv(runtime, cli, { port, host = "127.0.0.1" }) {
  const tail = ["start", "-p", String(port), "-H", host, "--no-open"];
  if (runtime.kind === "shim") return { cmd: runtime.bin, args: tail };
  const head = runtime.kind === "bun" ? ["--bun", cli.cli] : [cli.cli];
  return { cmd: runtime.bin, args: [...head, ...tail] };
}

/** Argv for stopping through pi-web's own run records (handles an orphaned
 * Next.js server after the launcher was killed). */
export function serverStopArgv(runtime, cli, { port }) {
  const tail = ["stop", "--port", String(port)];
  if (runtime.kind === "shim") return { cmd: runtime.bin, args: tail };
  const head = runtime.kind === "bun" ? ["--bun", cli.cli] : [cli.cli];
  return { cmd: runtime.bin, args: [...head, ...tail] };
}
