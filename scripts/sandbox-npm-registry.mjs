#!/usr/bin/env node
// sandbox-npm-registry.mjs — run a throwaway npm registry for tests, and stop only that instance.
//
// Why this exists: a release-promote sandbox test used the shared private registry
// (http://127.0.0.1:4873) as its sandbox, then "cleaned up the sandbox" by killing that
// service. The shared registry stayed down for hours and every registry request failed.
// Rules encoded here:
//
//  1. Sandbox instances are their own process on their own port (default 4899) with their own
//     storage under /tmp — never 4873, never the system unit.
//  2. `stop` refuses port 4873, refuses a PID that is not recorded in this instance's pidfile,
//     refuses a PID whose command line does not belong to this instance's storage, and refuses
//     the systemd MainPID of the shared `verdaccio` unit. Cleanup can only kill what it started.
//
// Usage:
//   node scripts/sandbox-npm-registry.mjs start  [--port 4899] [--uplink URL] [--listen ADDR] [--dir PATH]
//   node scripts/sandbox-npm-registry.mjs status [--port 4899]
//   node scripts/sandbox-npm-registry.mjs stop   [--port 4899]
//
// `start` prints the registry URL and an .npmrc snippet. Point test tooling at it, e.g.
//   node scripts/promote-npm-disttags.mjs --tag vX --registry http://127.0.0.1:4899 ...
//
// Exit codes: 0 ok; 1 failure; 2 refused (protected target).
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SHARED_PORT = 4873; // shared private registry — never a sandbox target
const SHARED_UNIT = "verdaccio";

const args = process.argv.slice(2);
const cmd = args.find((a) => !a.startsWith("--"));
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const PORT = Number(opt("--port", "4899"));
/** Upstream the sandbox proxies. Default: the public registry. Point it at a shared
 *  private registry to get a throwaway OVERLAY on top of it — publish test versions into
 *  the sandbox (moving its `latest`) without touching the shared registry's dist-tags. */
const UPLINK = opt("--uplink", "https://registry.npmjs.org/");
/** Bind address. Loopback by default (the sandbox has no auth: $all can publish).
 *  `--listen 0.0.0.0` is for reaching it from a container, which arrives via the docker
 *  gateway address and therefore cannot use the host's 127.0.0.1. */
const LISTEN = opt("--listen", "127.0.0.1");

function die(msg, code = 1) {
  console.error(`[sandbox-registry] ${msg}`);
  process.exit(code);
}

if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65535) die(`invalid --port ${opt("--port")}`);
if (PORT === SHARED_PORT) die(`${SHARED_PORT} is the shared private registry — pick another port`, 2);

// Storage root. /tmp is fine for a throwaway run, but a long-lived test environment must
// not lose its published test versions to a tmp cleaner — pass --dir to place it on a
// persistent path (e.g. ~/.cache/aiti-sandbox-registry-<port>).
const DIR = opt("--dir") || join("/tmp", `aiti-sandbox-registry-${PORT}`);
const PIDFILE = join(DIR, "registry.pid");
const STORAGE = join(DIR, "storage");
const CONFIG = join(DIR, "config.yaml");
const URLBASE = `http://127.0.0.1:${PORT}/`;

function verdaccioBin() {
  if (process.env.VERDACCIO_BIN) return process.env.VERDACCIO_BIN;
  try {
    return execFileSync(process.platform === "win32" ? "where" : "which", ["verdaccio"], { encoding: "utf8" }).trim().split(/\r?\n/)[0];
  } catch {
    die("verdaccio not found in PATH (install it or set VERDACCIO_BIN)");
  }
}

function writeConfig() {
  mkdirSync(STORAGE, { recursive: true });
  writeFileSync(
    CONFIG,
    [
      `storage: ${STORAGE}`,
      `listen: ${LISTEN}:${PORT}`,
      // A published pi-web tarball (built Next.js app) is far larger than verdaccio's
      // 10mb default; a sandbox that cannot accept it fails before any of the logic it
      // is meant to exercise runs.
      `max_body_size: 1024mb`,
      `auth:`,
      `  htpasswd:`,
      `    file: ${join(DIR, "htpasswd")}`,
      `uplinks:`,
      `  npmjs:`,
      `    url: ${UPLINK}`,
      `packages:`,
      `  '@*/*':`,
      `    access: $all`,
      `    publish: $all`,
      `    unpublish: $all`,
      `    proxy: npmjs`,
      `  '**':`,
      `    access: $all`,
      `    publish: $all`,
      `    unpublish: $all`,
      `    proxy: npmjs`,
      `log: { type: stdout, format: pretty, level: warn }`,
      ``,
    ].join("\n"),
  );
}

function probe() {
  try {
    execFileSync("curl", ["-sS", "-m", "3", "-o", "/dev/null", `${URLBASE}-/ping`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function readPid() {
  if (!existsSync(PIDFILE)) return null;
  const pid = Number(readFileSync(PIDFILE, "utf8").trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Ownership check: the sandbox process runs with cwd = its own state dir and carries the
// instance's config/storage on its command line. verdaccio rewrites its process title to
// bare "verdaccio", so the command line alone is not enough — cwd is the reliable marker.
function ownedBySandbox(pid) {
  try {
    const cwd = execFileSync("readlink", ["-f", `/proc/${pid}/cwd`], { encoding: "utf8" }).trim();
    if (cwd === DIR) return true;
  } catch {
    /* fall through to command-line matching */
  }
  const line = cmdline(pid);
  return line.includes(STORAGE) || line.includes(CONFIG);
}

// Command line of a PID (containers/sandboxes only; keeps cleanup from touching strangers).
function cmdline(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim();
  } catch {
    try {
      return execFileSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" }).trim();
    } catch {
      return "";
    }
  }
}

function sharedMainPid() {
  try {
    const out = execFileSync("systemctl", ["show", SHARED_UNIT, "-p", "MainPID", "--value"], { encoding: "utf8" }).trim();
    const pid = Number(out);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

if (cmd === "start") {
  const pid = readPid();
  if (pid && alive(pid)) {
    console.log(`[sandbox-registry] already running (pid ${pid})`);
    console.log(`  registry: ${URLBASE}`);
    process.exit(0);
  }
  writeConfig();
  const bin = verdaccioBin();
  // -l wins over the config file, so it has to carry the requested bind address too.
  const child = spawn(bin, ["-c", CONFIG, "-l", `${LISTEN}:${PORT}`], {
    windowsHide: true,
    cwd: DIR,
    detached: true,
    stdio: ["ignore", "ignore", "ignore"],
  });
  child.unref();
  writeFileSync(PIDFILE, `${child.pid}\n`);
  console.log(`[sandbox-registry] started pid ${child.pid} (${bin})`);
  console.log(`  registry: ${URLBASE}`);
  console.log(`  storage:  ${STORAGE}`, `  uplink:   ${UPLINK}`);
  console.log(`  npmrc:    NPM_CONFIG_USERCONFIG=${join(DIR, ".npmrc")}  (registry=${URLBASE})`);
  writeFileSync(join(DIR, ".npmrc"), `registry=${URLBASE}\n//127.0.0.1:${PORT}/:_authToken=sandbox\n`);
  console.log(`  stop:     node scripts/sandbox-npm-registry.mjs stop --port ${PORT}`);
  process.exit(0);
}

if (cmd === "status") {
  const pid = readPid();
  const up = pid ? alive(pid) : false;
  console.log(`[sandbox-registry] port ${PORT} pid ${pid ?? "-"} ${up ? "up" : "down"} probe=${probe() ? "ok" : "fail"}`);
  process.exit(up && probe() ? 0 : 1);
}

if (cmd === "stop") {
  const pid = readPid();
  if (!pid) {
    console.log(`[sandbox-registry] no pidfile at ${PIDFILE} — nothing to stop`);
    process.exit(0);
  }
  if (pid === sharedMainPid()) die(`refusing to stop pid ${pid}: it is the MainPID of the shared '${SHARED_UNIT}' unit`, 2);
  if (!ownedBySandbox(pid)) {
    die(`refusing to stop pid ${pid}: not this sandbox's process (${cmdline(pid).slice(0, 120)})`, 2);
  }
  if (!alive(pid)) {
    rmSync(PIDFILE, { force: true });
    console.log(`[sandbox-registry] pid ${pid} already gone; pidfile removed`);
    process.exit(0);
  }
  process.kill(pid, "SIGTERM");
  rmSync(PIDFILE, { force: true });
  console.log(`[sandbox-registry] stopped pid ${pid} (${URLBASE})`);
  process.exit(0);
}

die(`usage: node scripts/sandbox-npm-registry.mjs <start|status|stop> [--port 4899]`);
