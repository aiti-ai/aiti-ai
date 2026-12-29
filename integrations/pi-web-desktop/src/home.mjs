// `pi-web-desktop --home`: the launcher's main window, served locally.
//
// The shell (aiti-desktop-widget --app app.json) starts this process and shows
// the page it prints on stdout. The page lists the user's pi-web instances
// (local and remote), lets them be added, edited, removed, entered, stopped,
// and installs pi-web when it is missing. Entering an instance navigates the
// same window (the shell watches this process's stdout for `navigate`), so the
// home UI is one window that turns into whichever instance the user picked;
// the shell's tray brings the launcher back.

import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { instancesFileIn, instanceUrl, readInstances, sharesLocalFs } from "./instances.mjs";
import { withLang } from "./lang.mjs";
import { desktopNameFileIn, readDesktopName, withDesktopName, writeDesktopName } from "./desktop-name.mjs";
import { startHomeServer } from "./home-server.mjs";
import { createInstallStatus } from "./status-server.mjs";
import { ensureLocalServer, resolveCli } from "./toolchain.mjs";
import { findOnPath } from "./runtime.mjs";
import { logFileIn, serverStatus, stopServer } from "./server.mjs";
import { discoverInstances, resolveAddress } from "./discover.mjs";

/** One JSONL line on stdout: the shell acts on these (`launcher`, `navigate`, `home`). */
export function emitEvent(event, write = (line) => process.stdout.write(`${line}\n`)) {
  write(JSON.stringify(event));
}

/** What the UI shows about the toolchain (no side effects). */
export async function runtimeInfo({ pathDirs = [] } = {}) {
  const node = findOnPath("node");
  const bun = findOnPath("bun", { pathDirs });
  let bunVersion = null;
  if (bun) {
    const result = spawnSync(bun, ["--version"], { encoding: "utf8", timeout: 15_000, windowsHide: true });
    bunVersion = result.status === 0 ? String(result.stdout).trim() : null;
  }
  return {
    launcher: process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`,
    node: node ? `${node} (${process.version})` : null,
    bun: bun && bunVersion ? `${bun} (${bunVersion})` : bun ? `${bun} (unusable)` : null,
    engine: process.versions.bun ? "bun" : "node",
  };
}

/** The pi-web entry the launcher would use, and its version when readable. */
export async function piWebInfo({ piWebCli } = {}) {
  const { cli } = await resolveCli({ piWebCli });
  if (!cli) return { resolved: null, version: null, kind: null };
  let version = null;
  try {
    const { createRequire } = await import("node:module");
    const require = createRequire(import.meta.url);
    if (cli.kind === "js") version = require(join(dirname(cli.cli), "..", "package.json")).version ?? null;
  } catch {
    version = null;
  }
  return { resolved: cli.cli, version, kind: cli.kind };
}

/**
 * Run the home UI until SIGTERM/SIGINT. Resolves after the server is closed.
 * `emit` is how the shell is asked to navigate; `lifecycle` (from the CLI)
 * provides the abort signal and shutdown hooks.
 */
export async function runHome(options, {
  stateDir,
  stateFile,
  lifecycle,
  log = console.log,
  emit = (event) => emitEvent(event),
  ensure = ensureLocalServer,
  identity = null,
  autostart = null,
  openFile = null,
} = {}) {
  const instancesFile = instancesFileIn(stateDir);
  const desktopNameFile = desktopNameFileIn(stateDir);
  let desktopName = readDesktopName(desktopNameFile);
  const installStatus = createInstallStatus();
  let activeInstall = null;
  let closing = null;
  const closed = new Promise((resolve) => {
    closing = resolve;
  });
  lifecycle?.onShutdown?.(() => closing());
  lifecycle?.onShutdown?.(() => emit({ t: "closing" }));

  const openInstance = async (entry) => {
    let url = withDesktopName(instanceUrl(entry), desktopName);
    if (entry.kind === "local") {
      const controller = new AbortController();
      activeInstall = controller;
      installStatus.update({ phase: "idle", attempt: 0, delayMs: 0, tail: "", message: "" });
      try {
        await ensure({
          port: entry.port,
          basePath: entry.basePath,
          stateFile,
          logFile: logFileIn(stateDir, entry.port),
          piWebCli: options.piWebCli,
          runtime: entry.runtime,
          install: options.install,
          installRegistry: options.installRegistry,
          installRetry: options.installRetry,
          waitMs: 60_000,
          signal: controller.signal,
          abort: () => controller.abort(),
          log,
          identity,
          installHooks: {
            begin: () => ({
              update: (patch) => installStatus.update(patch),
              close: () => installStatus.update({ phase: "done" }),
              fail: (error) => installStatus.update({ phase: /cancelled/.test(error.message) ? "cancelled" : "failed", tail: error.message }),
            }),
          },
        });
      } finally {
        activeInstall = null;
      }
      url = withDesktopName(instanceUrl(entry), desktopName);
      log(`[home] ${entry.name}: ${url}`);
    }
    const localFs = sharesLocalFs(entry);
    emit({ t: "navigate", url, localFs });
    // The pending web banner was for the home window; once the user enters a
    // local instance the shell injects the file into that page itself.
    if (localFs) openFile?.clear();
    return url;
  };

  const stopInstance = async (entry) => {
    if (entry.kind !== "local") return { stopped: false, reason: "remote instances are not stopped from here" };
    return stopServer({ port: entry.port, stateFile, log, debug: () => {} });
  };

  // One click for the launcher's own default: port 30141 at the root, the
  // machine's runtime, installing pi-web first when missing — the same target
  // `pi-web-desktop` without arguments would start.
  const startDefault = async () => {
    const url = await openInstance({ id: "default", name: "default", kind: "local", port: 30141, basePath: "", runtime: "auto" });
    return { ok: true, url };
  };

  const status = async (entry) => {
    if (entry.kind === "remote") return { kind: "remote", url: entry.url };
    const result = await serverStatus({ port: entry.port, basePath: entry.basePath, stateFile });
    return { kind: "local", ...result };
  };

  // Running local instances the user has not added yet (suggestions only:
  // discovery never writes instances.json by itself).
  const discover = async () =>
    discoverInstances({ stateFile, existing: readInstances(instancesFile).instances });

  const install = async () => {
    const controller = new AbortController();
    activeInstall = controller;
    try {
      await ensure({
        port: 0,
        stateFile,
        logFile: logFileIn(stateDir, "install"),
        piWebCli: options.piWebCli,
        runtime: options.runtime,
        install: "force",
        installRegistry: options.installRegistry,
        installRetry: options.installRetry,
        signal: controller.signal,
        abort: () => controller.abort(),
        log,
        installHooks: {
          begin: () => ({
            update: (patch) => installStatus.update(patch),
            close: () => installStatus.update({ phase: "done" }),
            fail: (error) => installStatus.update({ phase: /cancelled/.test(error.message) ? "cancelled" : "failed", tail: error.message }),
          }),
        },
        // install only: the server start is the caller's next step
        ensure: async () => ({ installed: true }),
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error.message };
    } finally {
      activeInstall = null;
    }
  };

  const cancelInstall = () => {
    activeInstall?.abort();
    return { cancelled: !!activeInstall };
  };

  const server = await startHomeServer({
    deps: {
      instancesFile,
      runtimeInfo: async () => runtimeInfo({ pathDirs: [] }),
      piWebInfo: async () => piWebInfo({ piWebCli: options.piWebCli }),
      openInstance,
      stopInstance,
      status,
      discover,
      startDefault,
      openFile: openFile || undefined,
      desktopName: () => desktopName,
      setDesktopName: (name) => {
        desktopName = writeDesktopName(desktopNameFile, name);
        return { ok: true, name: desktopName };
      },
      resolveAddress: (body) => resolveAddress(body),
      autostartStatus: autostart ? () => autostart.status() : null,
      setAutostart: autostart ? (enabled) => autostart.set(enabled) : null,
      install,
      cancelInstall,
      installStatus,
      log,
    },
  });
  log(`[home] ${server.url}`);
  // The shell passes its language decision down; the page keeps its own
  // zh/en dictionary and ?lang= override.
  emit({ t: "launcher", url: withLang(server.url, options.lang ?? process.env.AITI_DESKTOP_LANG), pid: process.pid });
  await closed;
  await server.close();
  // A server the user started keeps running (that is the desktop contract); the
  // UI process just goes away.
  return 0;
}
