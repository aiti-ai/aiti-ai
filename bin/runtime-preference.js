"use strict";

// Which JavaScript runtime runs the pi-web server.
//
// Bun starts the server faster and with a smaller resident set than Node
// (measured on a clean container: ~3.6 s vs ~6.9 s to the first api/ping
// answer, ~460 vs ~560 MB), so `start` uses Bun whenever it is installed.
// The choice is explicit-able: --runtime auto|bun|node on the command line, or
// PI_WEB_RUNTIME in the environment (auto = Bun when it can actually run,
// else Node).
//
// The launcher is a Node script. When Bun is chosen and the launcher is not
// already on Bun, it re-runs itself as `bun --bun <this file> …` and forwards
// signals. The Bun process then owns the server and its run record, so
// `pi-web stop` keeps acting on one pid.

const os = require("os");
const path = require("path");
const fs = require("fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { spawnSync } = require("child_process");

const RUNTIME_CHOICES = ["auto", "bun", "node"];

function normalizeRuntimeChoice(value) {
  const choice = String(value === undefined || value === null || value === "" ? "auto" : value).trim().toLowerCase();
  if (!RUNTIME_CHOICES.includes(choice)) {
    throw new Error(`--runtime expects auto, bun or node (got ${value})`);
  }
  return choice;
}

/** Bun's install root ($BUN_INSTALL, else ~/.bun). */
function bunInstallRoot({ env = process.env, home = os.homedir() } = {}) {
  return env.BUN_INSTALL || path.join(home, ".bun");
}

/** The Bun binary, if installed: PATH first, then the global install dir a
 * desktop or login session may not have on PATH. Windows only trusts an .exe
 * (a .cmd shim cannot be a runtime); when the npm package installed Bun, the
 * .exe behind bun.cmd is used. */
function findBun({ env = process.env, platform = process.platform, exists = fs.existsSync, home = os.homedir() } = {}) {
  const dirs = String(env.PATH || env.Path || "").split(path.delimiter).filter(Boolean);
  dirs.push(path.join(bunInstallRoot({ env, home }), "bin"));
  for (const dir of dirs) {
    if (platform === "win32") {
      if (exists(path.join(dir, "bun.exe"))) return path.join(dir, "bun.exe");
      if (exists(path.join(dir, "bun.cmd")) && exists(path.join(dir, "node_modules", "bun", "bin", "bun.exe"))) {
        return path.join(dir, "node_modules", "bun", "bin", "bun.exe");
      }
      continue;
    }
    const candidate = path.join(dir, "bun");
    if (exists(candidate)) return candidate;
  }
  return null;
}

/** Run a JS file under `bin` with `args` (kind "node" runs the current Node).
 * Bun gets `--bun` so its own shebang handling never hands the file to Node. */
function runtimeArgv(runtime, [script, ...args]) {
  if (runtime.kind === "bun") return { cmd: runtime.bin, args: ["--bun", script, ...args] };
  return { cmd: runtime.bin, args: [script, ...args] };
}

/** Actually runs? A glibc too old for Bun or a broken symlink must fall back. */
function bunUsable(bin, { run = spawnSync } = {}) {
  const result = run(bin, ["--version"], { encoding: "utf8", timeout: 15000, windowsHide: true });
  const version = String(result.stdout || "").trim();
  return result.status === 0 && version ? version : null;
}

/** `{ kind, bin, version, reason? }` for the server. */
function chooseServerRuntime({
  choice = "auto",
  env = process.env,
  platform = process.platform,
  versions = process.versions,
  find = findBun,
  usable = bunUsable,
  execPath = process.execPath,
} = {}) {
  const wanted = normalizeRuntimeChoice(choice);
  const bun = wanted === "node" ? null : find({ env, platform });
  if (wanted === "bun" && !bun) {
    return { kind: "node", bin: execPath, version: versions.node, reason: "--runtime bun was given but Bun is not installed" };
  }
  if (bun) {
    const version = usable(bun);
    if (version) return { kind: "bun", bin: bun, version };
    if (wanted === "bun") {
      return { kind: "node", bin: execPath, version: versions.node, reason: `Bun at ${bun} cannot run on this machine` };
    }
  }
  return { kind: "node", bin: execPath, version: versions.node };
}

/** The `bun --bun <launcher> …` command when the launcher should move itself to
 * Bun, else null (already on Bun, or Node was chosen). */
function reExecPlan(runtime, { scriptPath, argv, versions = process.versions } = {}) {
  if (!runtime || runtime.kind !== "bun" || versions.bun) return null;
  return { cmd: runtime.bin, args: ["--bun", scriptPath, ...argv], version: runtime.version };
}

module.exports = {
  RUNTIME_CHOICES,
  bunInstallRoot,
  chooseServerRuntime,
  findBun,
  normalizeRuntimeChoice,
  reExecPlan,
  runtimeArgv,
};
