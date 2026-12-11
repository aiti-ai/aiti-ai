#!/usr/bin/env node
/**
 * aiti-ui-env wrapper — give one child process (an MCP server, a test runner, …)
 * its own Xvfb display and VNC view channel, then release the lease on exit.
 *
 * Usage:
 *   ui-env-wrap --display auto [--label chrome-devtools] [--keep] -- npx -y chrome-devtools-mcp --isolated
 *   ui-env-wrap --display 200 -- xterm
 *
 * `--display auto` acquires a pool display for this process only; other displays
 * stay available to other tests. Without `--keep`, an auto-created display and its
 * VNC instance stop on exit. A fixed display is never stopped by the wrapper.
 *
 * This process must never write to stdout: MCP servers own it. All diagnostics go
 * to stderr (and can be silenced with --quiet).
 */
import { spawn } from "node:child_process";

const DISPLAY_KEYS = [
  "DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "XDG_SESSION_TYPE",
  "GTK_MODULES", "QT_ACCESSIBILITY", "NO_AT_BRIDGE", "UI_ENV_VNC_PORT", "UI_ENV_VNC_WEB_PORT",
  "GDK_BACKEND", "WAYLAND_DISPLAY", "UI_ENV_DISPLAY_NUM",
];

function usage(message) {
  if (message) console.error(`[ui-env-wrap] ${message}`);
  console.error("usage: ui-env-wrap --display auto|<number> [--label NAME] [--keep] [--quiet] -- <command> [args...]");
  process.exit(78);
}

function parseArgs(argv) {
  const opts = { display: "auto", keep: false, quiet: false, label: undefined, cmd: [] };
  let i = 0;
  for (; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") { i++; break; }
    if (arg === "--display") { opts.display = argv[++i] ?? ""; continue; }
    if (arg === "--label") { opts.label = argv[++i] ?? ""; continue; }
    if (arg === "--keep") { opts.keep = true; continue; }
    if (arg === "--quiet") { opts.quiet = true; continue; }
    if (arg === "--help" || arg === "-h") usage();
    if (arg.startsWith("-")) usage(`unknown option ${arg}`);
    break; // first non-option starts the command even without "--"
  }
  opts.cmd = argv.slice(i);
  if (opts.cmd.length === 0) usage("missing command after --");
  if (opts.display !== "auto" && !/^\d{1,5}$/.test(opts.display)) usage(`invalid display: ${opts.display}`);
  return opts;
}

function log(opts, message) {
  if (!opts.quiet) console.error(`[ui-env-wrap] ${message}`);
}

async function discoverBase() {
  const candidates = [
    process.env.AITI_UI_ENV_API,
    "http://127.0.0.1:30142/dev",
    "http://127.0.0.1:20341",
  ].filter(Boolean);
  for (const base of candidates) {
    const root = base.replace(/\/+$/, "");
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 5000);
      const res = await fetch(`${root}/api/extensions/aiti-ui-env/display-config`, { signal: ac.signal, cache: "no-store" });
      clearTimeout(timer);
      if (res.ok) return root;
    } catch { /* next candidate */ }
  }
  return null;
}

async function call(base, path, body) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 60_000);
  try {
    const res = await fetch(base + path, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ac.signal,
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { throw new Error(`non-JSON response (${res.status})`); }
    if (!res.ok || json.ok === false) throw new Error(json.error || json.hint || `HTTP ${res.status}`);
    return json;
  } finally {
    clearTimeout(timer);
  }
}

function pickEnv(env) {
  const out = {};
  for (const key of DISPLAY_KEYS) {
    if (typeof env?.[key] === "string") out[key] = env[key];
  }
  return out;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const base = await discoverBase();
  if (!base) {
    console.error("[ui-env-wrap] aiti-ui-env API is unreachable (tried AITI_UI_ENV_API, 30142/dev, 20341)");
    process.exit(78);
  }

  let num;
  let token;
  let created = false;
  if (opts.display === "auto") {
    const acquired = await call(base, "/api/extensions/aiti-ui-env/headless", {
      action: "acquire",
      ...(opts.label ? { label: opts.label } : {}),
      pid: process.pid,
    });
    num = acquired.num;
    token = acquired.token;
    created = acquired.created === true;
  } else {
    num = Number(opts.display);
    await call(base, "/api/extensions/aiti-ui-env/headless", { action: "start", num });
  }

  // The view channel is not required for the child to run; a VNC failure must not
  // take down an MCP server.
  try {
    await call(base, "/api/extensions/aiti-ui-env/vnc", { action: "start", displayNum: num });
  } catch (error) {
    log(opts, `VNC start failed for :${num}: ${error instanceof Error ? error.message : String(error)}`);
  }

  let resolved;
  try {
    resolved = await call(base, "/api/extensions/aiti-ui-env/resolve", { prefer: "headless", display: num });
  } catch (error) {
    if (token) {
      await call(base, "/api/extensions/aiti-ui-env/headless", { action: "release", num, token, stop: created && !opts.keep }).catch(() => {});
    }
    throw error;
  }
  const childEnv = { ...process.env, ...pickEnv(resolved.env) };
  log(opts, `display :${num}${created ? " (new)" : ""}${token ? ` lease ${token.slice(0, 6)}…` : ""} → ${opts.cmd[0]}`);

  let child;
  try {
    child = spawn(opts.cmd[0], opts.cmd.slice(1), { stdio: "inherit", env: childEnv, cwd: process.cwd() });
  } catch (error) {
    console.error(`[ui-env-wrap] cannot spawn ${opts.cmd[0]}: ${error instanceof Error ? error.message : String(error)}`);
    if (token) await call(base, "/api/extensions/aiti-ui-env/headless", { action: "release", num, token, stop: created && !opts.keep }).catch(() => {});
    process.exit(78);
  }

  const forward = (signal) => { try { child.kill(signal); } catch { /* already gone */ } };
  const handlers = { SIGINT: () => forward("SIGINT"), SIGTERM: () => forward("SIGTERM"), SIGHUP: () => forward("SIGHUP") };
  for (const [signal, handler] of Object.entries(handlers)) process.on(signal, handler);

  const finish = async (code, signal) => {
    for (const [sig, handler] of Object.entries(handlers)) process.off(sig, handler);
    if (token) {
      try {
        await call(base, "/api/extensions/aiti-ui-env/headless", { action: "release", num, token, stop: created && !opts.keep });
      } catch (error) {
        log(opts, `release failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 0);
  };

  child.on("error", (error) => {
    console.error(`[ui-env-wrap] child error: ${error.message}`);
    void finish(78, null);
  });
  child.on("exit", (code, signal) => { void finish(code, signal); });
}

main().catch((error) => {
  console.error(`[ui-env-wrap] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(78);
});