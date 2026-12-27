#!/usr/bin/env node
"use strict";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getUnsupportedNodeVersionMessage, isNodeVersionSupported } = require("./node-version");

// Under Bun, process.versions.node is Bun's Node compatibility level, not the
// machine's Node: the check only applies to a real Node runtime.
if (!process.versions.bun && !isNodeVersionSupported(process.versions.node)) {
  console.error(getUnsupportedNodeVersionMessage(process.versions.node));
  process.exit(1);
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { spawn } = require("child_process");
const { ensureExternalShims } = require("./external-shims");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const os = require("os");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("path");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getHelpText, parseCommandLine } = require("./pi-web-options");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getNextNodeArgs } = require("./pi-web-node-args");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ignoreClosedOutput, wireChildProcessLifecycle } = require("./process-lifecycle");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { preparePreviewSecrets } = require("./rotate-preview-secrets");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { openWhenServing } = require("./browser-opener");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createRunRecordTracker, getOpenUrl, getRunDir } = require("./run-records");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { chooseServerRuntime, reExecPlan } = require("./runtime-preference");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { provisionPiPlugins } = require("./pi-plugins-provision.js");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { checkStartPort, getPackageVersion, runCommand } = require("./pi-web-commands");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { findActiveUpdateLock } = require("./pi-web-update");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { formatReachableAddresses } = require("./network-addresses");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const webPaths = require("./web-paths");

// `pi-web pi [args…]`: run the pi CLI shipped with this installation (TUI).
// Deliberately before any server module: the TUI owns the terminal, and nothing
// of the web app (run records, Next, env edits) may load on this path.
if (process.argv[2] === "pi") {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { runPiTui } = require("./pi-runtime-cli");
  runPiTui(process.argv.slice(3)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error && error.stack ? error.stack : error);
      process.exit(1);
    },
  );
} else if (process.argv[2] === "wrapper") {
  // `pi-web wrapper --config <launch.json>`: run the detachable agent host.
  //
  // The wrapper is a subcommand of this installation's own CLI, so dev, prod and
  // every npm/archive install run the version shipped WITH their build. It used to
  // be materialized into `~/.pi/agent/agent-starter/wrapper.mjs`, which two builds
  // sharing $HOME overwrote with their own embedded copy — one build could silently
  // downgrade the other's wrapper. Server/Next modules must not load on this path.
  import("./agent-wrapper.mjs").catch((error) => {
    console.error(error && error.stack ? error.stack : error);
    process.exitCode = 1;
  });
} else {
  // Extension-provided commands (`pi-web <namespace> ...`): discovered from the
  // installed extensions' package.json piWeb.cli declarations; built-in command
  // names are reserved. Falls through to the launcher when nothing matches.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { runNamespace } = require("./pi-web-ext-cli");
  runNamespace(process.argv[2], process.argv.slice(3)).then(
    (handled) => {
      if (!handled) main();
    },
    (error) => {
      console.error(error && error.stack ? error.stack : error);
      process.exitCode = 1;
    },
  );
}

/** `pi-web start`, on Bun when it is installed and chosen (see
 * bin/runtime-preference.js). Moving the launcher itself to Bun makes the Next
 * server inherit it (it is spawned with process.execPath) and keeps one process
 * owning the run record. Signals are forwarded; a Bun that cannot start falls
 * back to Node in this process. */
function runStart(launchOptions) {
  const runtime = chooseServerRuntime({ choice: launchOptions.runtime });
  if (runtime.reason) console.warn(`[pi-web] ${runtime.reason}; using Node ${process.versions.node}`);
  const plan = reExecPlan(runtime, { scriptPath: __filename, argv: process.argv.slice(2) });
  if (plan) {
    console.log(`[pi-web] Bun ${plan.version} found: starting the server with bun --bun (pass --runtime node to keep Node)`);
    const child = spawn(plan.cmd, plan.args, { stdio: "inherit" });
    let moved = false;
    child.on("error", (error) => {
      moved = true;
      console.warn(`[pi-web] cannot start Bun (${error.message}); continuing with Node ${process.versions.node}`);
      startServer(launchOptions).catch((error2) => {
        console.error(error2 && error2.stack ? error2.stack : error2);
        process.exitCode = 1;
      });
    });
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      process.on(signal, () => {
        if (!moved) return;
        try {
          child.kill(signal);
        } catch {
          /* already gone */
        }
      });
    }
    child.on("exit", (code, signal) => {
      if (!moved) process.exit(code === null ? (signal ? 1 : 0) : code);
    });
    return;
  }
  startServer(launchOptions).catch((error) => {
    console.error(error && error.stack ? error.stack : error);
    process.exitCode = 1;
  });
}

async function main() {
  let launchOptions;
  try {
    launchOptions = parseCommandLine();
  } catch (error) {
    fs.writeSync(
      process.stderr.fd,
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }

  if (launchOptions.help) {
    fs.writeSync(process.stdout.fd, getHelpText());
    // Extension-provided commands are discovered from disk, so the help block
    // is appended at print time instead of living in the static option table.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { namespacesHelp } = require("./pi-web-ext-cli");
    const extensionHelp = await namespacesHelp();
    if (extensionHelp) fs.writeSync(process.stdout.fd, extensionHelp);
    process.exit(0);
  }

  if (launchOptions.command === "start") {
    ignoreClosedOutput();
    // A check that fails leaves the port to Next.js, as before it existed.
    checkStartPort(launchOptions).catch(() => null).then((code) => {
      if (code === null) runStart(launchOptions);
      else exitWhenIdle(code);
    });
  } else {
    runCommand(launchOptions).then(
      exitWhenIdle,
      (error) => {
        console.error(error instanceof Error ? error.message : String(error));
        exitWhenIdle(1);
      },
    );
  }
}

// Leave once the event loop drains instead of calling process.exit() right
// after a fetch(): on Windows, Node.js 23 up to 24.19 / 26.6 can then abort
// with a libuv assertion (UV_HANDLE_CLOSING, win/async.c) while background
// work from the fetch is still winding down (#1174, nodejs/node#56645). The
// unref'd timer only fires if something still holds the loop open.
function exitWhenIdle(code) {
  process.exitCode = code;
  setTimeout(() => process.exit(code), 2_000).unref();
}

// Windows: servers started by services/schedulers inherit a scrubbed env, and
// npm's stock builtin config is `prefix=${APPDATA}\npm` — with APPDATA missing,
// every npm child (update flow, bundled-extension reconcile, agent shells)
// resolves a literal `${APPDATA}` prefix against the cwd and global installs
// would land in a nonexistent tree. Ensure the standard per-user variables
// exist for the server process tree; values already present are never
// overwritten. No-op on other platforms.
function windowsUserEnvBaseline(env = process.env) {
  if (process.platform !== "win32") return env;
  const home = env.USERPROFILE || os.homedir();
  return {
    ...env,
    APPDATA: env.APPDATA || path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: env.LOCALAPPDATA || path.join(home, "AppData", "Local"),
  };
}

// node-pty ships macOS spawn-helper binaries without executable bits. Repair them
// before any pty is spawned (best-effort; this used to run from a postinstall step).
function repairMacPtyHelpers() {
  if (process.platform !== "darwin") return;
  try {
    const root = path.dirname(require.resolve("node-pty/package.json"));
    for (const directory of ["build/Release", "build/Debug", `prebuilds/darwin-${process.arch}`]) {
      const helper = path.join(root, directory, "spawn-helper");
      const stat = fs.statSync(helper, { throwIfNoEntry: false });
      if (stat?.isFile() && (stat.mode & 0o111) !== 0o111) fs.chmodSync(helper, stat.mode | 0o111);
    }
  } catch {
    // The terminal panel reports a missing/unloadable native module with repair instructions.
  }
}

async function startServer({ port, hostname, openBrowser }) {
  ignoreClosedOutput();
  repairMacPtyHelpers();
  const pkgDir = path.join(__dirname, "..");
  const nextDir = path.join(pkgDir, ".next");
  // Recorded in the run record so `update` can tell which installation a
  // running server belongs to without inspecting its process.
  let installDir = pkgDir;
  try {
    installDir = fs.realpathSync(pkgDir);
  } catch {
    // keep the resolved package path
  }

  // Turbopack externalizes serverExternalPackages as `.next/node_modules/<pkg>-<hash>`
  // links; npm pack drops them, so restore them against this install's node_modules.
  try {
    ensureExternalShims(nextDir, pkgDir, { log: (m) => console.log(m) });
  } catch (error) {
    console.warn(`[pi-web] external shims setup failed (server may not boot): ${error.message}`);
  }

  // An update that is halfway through replacing this directory must finish
  // first: a server booting now would hold files in the package (Windows makes
  // npm fail) or read a half-swapped tree (Linux replaces it underneath).
  const activeUpdate = findActiveUpdateLock(pkgDir);
  if (activeUpdate) {
    console.error(
      `A pi-web update is running (pid ${activeUpdate.pid}, started ${activeUpdate.startedAt ?? "unknown"}).\n`
        + "Wait for it to finish, then start the server again."
        + ` If it crashed, delete ${activeUpdate.lockPath}.`,
    );
    process.exit(1);
  }

  // v3 bundled 扩展依赖 reconcile：主包随包分发 extensions/，但其各自声明的运行时
  // 依赖 npm 不随主包安装——首启动（及依赖集变化后）一次性装进共享根
  // <webRoot>/node_modules（jiti walk-up 解析），与 docker 部署的 webRoot reconcile
  // 同语义。指纹匹配时零开销直通；失败不阻塞启动（扩展各自降级，下次启动重试）。
  // AITI_SKIP_BUNDLED_RECONCILE=1 可跳过（CI/离线场景）。
  if (process.env.AITI_SKIP_BUNDLED_RECONCILE !== "1") {
    // Fire-and-forget: the npm install (and its ETARGET / network failures) runs
    // in the background so server boot never waits on it — a failed install is
    // retried after its cool-down on a later start, extensions degrade meanwhile.
    Promise.resolve()
      .then(() => {
        const { reconcileBundledExtensions } = require("./bundled-extensions-reconcile");
        return reconcileBundledExtensions(pkgDir);
      })
      .then((res) => {
        if (res && res.installed) {
          console.log(`[pi-web] bundled 扩展依赖已 reconcile（${res.count} 个扩展，后台完成）`);
        }
      })
      .catch((error) => {
        console.warn(`[pi-web] bundled 扩展依赖 reconcile 失败（不影响启动；缺失依赖的扩展将降级）: ${error.message}`);
      });
  }

  // Bundled pi plugins provision (v4): register the first-party
  // pi plugins in the user's pi settings via the official package manager so the
  // same install is shared by the pi TUI, pi-web RPC sessions and spawned pi CLI
  // sessions. npm runs only on first startup or when the manifest pins change;
  // every other startup is a fingerprint no-op. Failures never block startup.
  if (process.env.AITI_SKIP_PI_PLUGINS !== "1") {
    // Fire-and-forget: a slow or failing npm install (offline, ETARGET, registry
    // flake) must never delay server boot — declarations persist inside the
    // provisioner and pi's own startup reconcile self-heals leftover installs.
    provisionPiPlugins({ pkgDir })
      .then((res) => {
        if (res && res.changed) {
          console.log(`[pi-web] pi plugins provisioned in background: ${(res.provisioned || []).join(", ")}`);
        }
      })
      .catch((error) => {
        console.warn(`[pi-web] pi plugins provision failed (non-blocking; declarations and installs self-heal on the next start): ${error.message}`);
      });
  }

  // Resolve next's CLI entry directly to avoid relying on .bin symlinks (which
  // may not exist when installed via npx).
  let nextBin;
  try {
    nextBin = require.resolve("next/dist/bin/next", { paths: [pkgDir] });
  } catch {
    // Fallback: locate next package root and derive the bin path manually.
    try {
      const nextPkg = require.resolve("next/package.json", { paths: [pkgDir] });
      nextBin = path.join(path.dirname(nextPkg), "dist", "bin", "next");
    } catch {
      nextBin = path.join(pkgDir, "node_modules", "next", "dist", "bin", "next");
    }
  }

  const loopbackHostnames = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
  const passwordEnabled = Boolean(process.env.PI_WEB_PASSWORD);

  if (!fs.existsSync(nextDir)) {
    console.error("Build artifacts not found. Please report this issue.");
    process.exit(1);
  }

  // Fail closed even on loopback. Next caches these files at startup.
  if (!preparePreviewSecrets(nextDir)) return;

  if (!loopbackHostnames.has(hostname)) {
    if (passwordEnabled) {
      console.warn(
        `Warning: pi-web is listening on ${hostname} with password authentication over HTTP. Use HTTPS or a trusted VPN to protect the password in transit.`,
      );
    } else {
      console.warn(
        `Warning: pi-web is listening on ${hostname} without authentication. Only use this on a trusted network.`,
      );
    }
  }

  const nextArgs = ["start", "-p", port];
  nextArgs.push("-H", hostname);

  // Always run next's JS entry with node directly — avoids .bin symlink issues
  // and path-with-spaces problems on Windows when shell: true is used.
  // PI_WEB_HOSTNAME is the LISTEN address only (next start -H); deployment
  // domains are configured separately via PI_WEB_BASE_DOMAIN so overriding it
  // here is safe (IP literals are never treated as virtual-host suffixes).
  // Nothing is sent over the IPC channel: the OS closes it however this
  // launcher ends, SIGKILL included, and the server then shuts itself down
  // instead of running on with nobody to stop it (lib/server-process.ts).
  // windowsHide: a launcher without a console (pm2, a Scheduled Task) would
  // otherwise give the server a visible console window of its own, and closing
  // it kills the server. Started from a terminal, the server still shares it.
  const child = spawn(process.execPath, getNextNodeArgs(nextBin, nextArgs), {
    windowsHide: true,
    cwd: pkgDir,
    stdio: ["inherit", "pipe", "inherit", "ipc"],
    // PI_WEB_PKG_DIR: root for the bundled extensions (<pkgDir>/extensions) when
    // resolving dependencies — the next process cwd can be changed by systemd or
    // other launch methods, so injecting it explicitly is safer than relying on
    // cwd semantics.
    env: { ...windowsUserEnvBaseline(), PI_WEB_HOSTNAME: hostname, PI_WEB_PKG_DIR: pkgDir, PI_WEB_LAUNCHER_IPC: "1" },
    windowsHide: true,
  });
  wireChildProcessLifecycle(child);

  // Port 0 lets the OS pick a port we never learn, so such a server gets no record.
  const recordWebRoot = webPaths.webRoot();
  const runRecord = createRunRecordTracker({
    dir: getRunDir,
    record: {
      pid: process.pid,
      nextPid: child.pid,
      port: Number(port),
      hostname,
      url: getOpenUrl(hostname, port),
      // Consumed by the extension CLI (bin/pi-web-ext-cli.js) so `pi-web ext`
      // targets this instance's base path and directories without guessing.
      basePath: process.env.PI_WEB_BASE_PATH || "",
      webRoot: recordWebRoot,
      extensionsRoot: process.env.PI_WEB_EXTENSIONS_DIR || path.join(recordWebRoot, "extensions"),
      dataRoot: process.env.PI_WEB_DATA_DIR || path.join(recordWebRoot, "data"),
      installDir,
      version: getPackageVersion(pkgDir),
      startedAt: new Date().toISOString(),
    },
  });

  let serverReady = false;
  const url = getOpenUrl(hostname, port);
  // Next.js repeats the `-H` value in its own "Network:" line, which a wildcard
  // bind makes unusable; name the interfaces and their addresses instead.
  const reachable = formatReachableAddresses(hostname, port);

  child.stdout.on("data", (chunk) => {
    const text = chunk.toString();
    process.stdout.write(text);
    if (!serverReady && text.includes("Ready")) {
      serverReady = true;
      if (reachable) process.stdout.write(`${reachable}\n`);
      // The record needs no wait: status, stop and open list a record only
      // once its URL answers. The browser waits for the first page.
      if (port !== "0") runRecord.markReady();
      if (openBrowser) openWhenServing({ hostname, port, url });
    }
  });
}
