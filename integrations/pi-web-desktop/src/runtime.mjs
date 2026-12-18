// JavaScript runtime selection for the local pi-web server.
//
// The desktop launcher never bundles a runtime: it uses what the machine has.
// Bun is preferred (the production instance runs on it and starts faster),
// Node is the fallback. Every lookup is injectable so tests need neither.

import { accessSync, constants, statSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";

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

/** Find an executable on PATH. Windows package-manager shims carry an
 * extension (`.exe`, `.cmd`, `.bat`); the extensionless POSIX script npm also
 * drops next to them is not executable there, so it is never a candidate. */
export function findOnPath(name, { env = process.env, platform = process.platform, exists = defaultExists } = {}) {
  const dirs = String(env[pathKeyOf(env)] || "").split(delimiter).filter(Boolean);
  const names = platform === "win32" ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`] : [name];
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
    if (bun) return { kind: "bun", bin: realBinaryBehindShim(bun, { exists }) };
    if (mode === "bun") throw new Error("--runtime bun but bun is not on PATH");
  }
  const node = find("node", { env: searchEnv, platform });
  if (node) return { kind: "node", bin: realBinaryBehindShim(node, { exists }) };
  throw new Error("no JavaScript runtime found: install bun (https://bun.sh) or Node.js 22.19+ (https://nodejs.org)");
}

/** A Windows `.cmd`/`.bat` shim cannot be spawned directly (and wraps the real
 * process in cmd.exe); the binary behind it is what we want. The `bun` npm package
 * keeps `bun.exe` under `<prefix>/node_modules/bun/bin`; nvm-windows and the
 * official installers only ever produce `.exe`. Returns the input when it is
 * already a plain binary or nothing known sits behind it. */
export function realBinaryBehindShim(bin, { exists = defaultExists } = {}) {
  if (!/\.(cmd|bat)$/i.test(bin)) return bin;
  const base = basename(bin).replace(/\.(cmd|bat)$/i, "");
  const dir = dirname(bin);
  const candidates = [
    join(dir, "node_modules", base, "bin", `${base}.exe`),
    join(dir, "..", "node_modules", base, "bin", `${base}.exe`),
  ];
  return candidates.find((candidate) => exists(candidate)) || bin;
}

/** Spawnable command for a runtime binary. `.cmd`/`.bat` shims (left only when no
 * `.exe` sits behind them) need cmd.exe with a verbatim command line: Node's
 * default argument quoting would escape the quotes cmd needs. */
export function runtimeCommand(bin, args = []) {
  if (!/\.(cmd|bat)$/i.test(bin)) return { cmd: bin, args };
  const quote = (value) => {
    const text = String(value);
    return /[\s"^&|<>()]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  // `cmd /d /s /c "<whole command line>"`: with /s cmd strips the outer quotes
  // and keeps the inner quoting intact.
  const line = [bin, ...args].map(quote).join(" ");
  return { cmd: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], windowsVerbatimArguments: true };
}

/** A bare command name resolved to a binary spawn() can execute. On Windows that
 * means the `.exe` behind a package-manager `.cmd` (never the extensionless
 * script npm drops next to it, which CreateProcess cannot run); paths and
 * anything already carrying an extension are returned as given. */
export function spawnableCommand(cmd, { platform = process.platform, env = process.env, exists = defaultExists } = {}) {
  if (platform !== "win32" || !cmd || /[\\/]/.test(cmd) || /\.[a-z0-9]+$/i.test(cmd)) return cmd;
  const found = findOnPath(cmd, { env, platform, exists });
  return found ? realBinaryBehindShim(found, { exists }) : cmd;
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
  if (runtime.kind === "shim") return runtimeCommand(runtime.bin, tail);
  const head = runtime.kind === "bun" ? ["--bun", cli.cli] : [cli.cli];
  return runtimeCommand(runtime.bin, [...head, ...tail]);
}

/** Argv for stopping through pi-web's own run records (handles an orphaned
 * Next.js server after the launcher was killed). */
export function serverStopArgv(runtime, cli, { port }) {
  const tail = ["stop", "--port", String(port)];
  if (runtime.kind === "shim") return runtimeCommand(runtime.bin, tail);
  const head = runtime.kind === "bun" ? ["--bun", cli.cli] : [cli.cli];
  return runtimeCommand(runtime.bin, [...head, ...tail]);
}
