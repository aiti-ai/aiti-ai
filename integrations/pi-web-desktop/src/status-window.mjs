// The small shell window that shows the first-run install and offers Cancel.
//
// The launcher owns the policy; the shell only displays a loopback page. The
// page talks to the launcher's status server (SSE + POST cancel). Closing the
// window by hand counts as cancelling the install; an older shell that cannot
// even open the window (unknown option) just means no status view — the
// install keeps running with the terminal as the only output.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { createInstallStatus, startStatusServer } from "./status-server.mjs";

/** Compose the status window's argv (kept pure for tests). */
export function statusWindowArgs(url, { title = "pi-web", icon } = {}) {
  return [
    "--url", url,
    "--title", title,
    "--width", "640", "--height", "400",
    "--decorations", "true", "--transparent", "false", "--always-on-top", "false",
    "--skip-taskbar", "false", "--focusable", "true", "--shadow", "true", "--resizable", "true",
    "--all-workspaces", "false",
    "--tray", "false", "--persist-geometry", "false",
    ...(icon ? ["--icon", icon] : []),
  ];
}

/**
 * Open the status view: the loopback status server plus a shell window on it.
 * Resolves to `{ status, update, close }`, or null when the shell cannot be
 * started (then the install simply has no window).
 */
export async function openStatusWindow({ binary, icon, title = "pi-web", log = () => {}, onCancel }) {
  const status = createInstallStatus();
  const server = await startStatusServer({ status });
  const args = statusWindowArgs(server.url, { title, icon });
  const child = spawn(binary, args, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  let ready = false;
  let closedByUs = false;
  let exitInfo = null;
  const exited = new Promise((resolve) => {
    child.once("error", (error) => {
      exitInfo = { error };
      resolve(exitInfo);
    });
    child.once("exit", (code, signal) => {
      exitInfo = { code, signal };
      resolve(exitInfo);
    });
  });
  // stdout carries the shell's JSONL events: "ready" tells us the window exists.
  const lines = createInterface({ input: child.stdout, terminal: false });
  lines.on("line", (line) => {
    if (!ready && /"t"\s*:\s*"ready"/.test(line)) ready = true;
  });
  server.onCancel(() => {
    if (!closedByUs) onCancel?.("button");
  });
  exited.then((info) => {
    lines.close();
    if (closedByUs) return;
    if (ready) onCancel?.("window-closed");
    else log(`[install] status window unavailable (${info.error ? info.error.message : `exit ${info.code}`}); continuing without it`);
  });
  return {
    status,
    update: (patch) => status.update(patch),
    /** Close the window and the status server; resolves once the shell is gone. */
    close: async () => {
      closedByUs = true;
      status.update({ phase: status.get().phase });
      try {
        child.stdin.write('{"cmd":"close"}\n');
      } catch {
        /* already gone */
      }
      const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
      timer.unref();
      await exited;
      clearTimeout(timer);
      await server.close();
    },
  };
}
