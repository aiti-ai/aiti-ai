// Environment handed to a desktop-started pi-web server.
//
// The launcher itself may run from a developer shell that exports the dev
// instance's shape (PI_WEB_BASE_PATH, PI_WEB_DEV_DIST, PI_WEB_DIST_DIR, TURBOPACK)
// or from a desktop/autostart session whose PATH lacks ~/.bun/bin, nvm and the
// npm global prefix. The server must serve exactly what the launcher promised —
// the bare root of a production build on its port — and must still find the
// toolchain the launcher resolved, so the inherited environment is filtered
// instead of passed through.

import { delimiter } from "node:path";

/** Variables that change what or where the server serves. The launcher states
 * the serving shape itself: `-p`, `-H`, `--no-open`, root path, production. */
export const SCRUBBED_VARS = [
  "PI_WEB_BASE_PATH",
  "PI_WEB_BUILD_BASEPATH",
  "PI_WEB_DEV_DIST",
  "PI_WEB_DIST_DIR",
  "TURBOPACK",
  "PORT",
  "PI_WEB_HOSTNAME",
];

/** Windows spells it `Path`; match case-insensitively, keep the original key. */
function pathKeyOf(env) {
  return Object.keys(env).find((key) => key.toUpperCase() === "PATH") || "PATH";
}

export function serverEnvironment(base = process.env, { runtime = null, nodeBin = null, pathDirs = [], desktop = null } = {}) {
  const env = { ...base };
  for (const name of SCRUBBED_VARS) delete env[name];
  const pathKey = pathKeyOf(env);
  const dirs = [...pathDirs, ...String(env[pathKey] || "").split(delimiter)]
    .filter((dir, index, all) => dir && all.indexOf(dir) === index);
  env[pathKey] = dirs.join(delimiter);
  env.NODE_ENV = "production";
  env.PI_WEB_NO_OPEN = "1";
  // The launcher already decided the runtime; pi-web must not re-decide
  // (its own auto would move a deliberately-Node server onto Bun).
  if (runtime?.kind === "bun" || runtime?.kind === "node") env.PI_WEB_RUNTIME = runtime.kind;
  // Under Bun, pi-web still needs a real Node for its npm/npx lookups and the
  // pty host; name the one the launcher can see.
  if (runtime?.kind === "bun" && nodeBin && !env.PI_WEB_NODE_BIN) env.PI_WEB_NODE_BIN = nodeBin;
  // Identity for the update center's "Desktop app" section and its compat gates.
  if (desktop) {
    env.PI_WEB_DESKTOP_VERSION = desktop.version;
    if (desktop.shellVersion) env.PI_WEB_DESKTOP_SHELL = desktop.shellVersion;
    env.PI_WEB_DESKTOP_INSTALL = desktop.installMode;
    env.PI_WEB_DESKTOP_CHANNEL = desktop.channel;
    if (desktop.minPiWeb) env.PI_WEB_DESKTOP_MIN_PIWEB = desktop.minPiWeb;
    // Fixed-verb update control: the host runs this launcher for stage/apply
    // and reads the staged record from the state dir; never a free-form command.
    if (desktop.launcherPath) env.PI_WEB_DESKTOP_LAUNCHER = desktop.launcherPath;
    if (desktop.stateDir) env.PI_WEB_DESKTOP_STATE_DIR = desktop.stateDir;
  }
  return env;
}
