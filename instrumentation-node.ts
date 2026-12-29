import { configureHttpDispatcherFromSettings } from "@/lib/http-dispatcher";
import { closeAllAgentEventStreams } from "@/lib/agent-event-stream";
import { applyCodemodeWorkerDefault } from "@/lib/codemode-workers";
import { loadFrameAncestorAllowList } from "@/lib/frame-ancestors-store";
import { registerFrameAncestor } from "@/lib/frame-ancestors";
import { exitOnServiceStop, exitWithLauncher, ignoreClosedOutput, STOP_SIGNALS } from "@/lib/server-process";
import { join } from "node:path";
import { defaultAgentDir } from "@/lib/pi-agent-dir";
import { repairSessionHeaders } from "@/lib/session-file-header";
import { closeAllStreamHubs } from "@/lib/stream-hub";

export function registerNodeInstrumentation(): void {
  // Before anything else: a dead stdout or stderr must not become an
  // uncaughtException loop, and a server whose launcher is gone shuts down.
  ignoreClosedOutput();
  exitWithLauncher();

  // Frame-ancestors allow-list: restore origins registered while the server ran (service-tunnels
  // vhosts + the /api/frame-ancestors/allow confirmation page) and expose the runtime registrar
  // the service-tunnels middleware hook calls when it serves a vhost. The set lives on globalThis
  // so the middleware graph and the route-handler graph share one instance (lib/frame-ancestors.ts).
  loadFrameAncestorAllowList();
  // Register-only: persistence is an explicit opt-in on the confirmation page, never implicit.
  (globalThis as Record<string, unknown>).__piWebAllowFrameAncestor = (source: string, ttlMs?: number | null) => registerFrameAncestor(source, ttlMs ?? null);

  // Before any session can run a codemode script (lib/codemode-workers.ts).
  applyCodemodeWorkerDefault();

  // The pi CLI applies settings' `httpIdleTimeoutMs` to the same undici
  // body/header timeouts, so a Web UI session gets the timeout the user
  // configured. Without it the built-in five minutes aborts a provider stream
  // that stays quiet for longer, which a CLI session tolerates.
  configureHttpDispatcherFromSettings();

  // In production Next 16 answers SIGINT/SIGTERM with server.close() and waits
  // for every connection to end, without a timeout. SSE streams only end when
  // the client disconnects, so close them here or the process never exits.
  // A Windows service stop arrives as SIGBREAK (STOP_SIGNALS), and
  // exitOnServiceStop() replays it as the SIGTERM Next's cleanup listens for and
  // bounds the whole stop: one connection that never ends cannot hold the
  // process past its deadline.
  const shutdownStreams = () => {
    closeAllAgentEventStreams();
    closeAllStreamHubs();
  };
  for (const signal of STOP_SIGNALS) process.on(signal, shutdownStreams);
  exitOnServiceStop();

  // A session file whose first line is not a `{"type":"session"}` header is invisible to pi's
  // discovery: no sidebar row, no resume, and the next open lands on a blank same-id shell.
  // Writers are responsible for the header; this is the fallback for files that lost it, and it
  // only touches files nobody is writing (see lib/session-file-header.ts). Bounded and
  // best-effort: a failure here must never keep the server from starting.
  if (process.env.PI_WEB_REPAIR_SESSION_HEADERS !== "0") {
    try {
      const sessionsRoot = join(defaultAgentDir(), "sessions");
      // The cursor makes repeated boots walk the whole tree instead of the same first 200 files.
      const report = repairSessionHeaders(sessionsRoot, { limit: 200, cursorFile: join(sessionsRoot, ".header-repair-cursor") });
      if (report.repaired.length || report.failed.length) {
        console.log(`[pi-web] session headers: repaired ${report.repaired.length}, failed ${report.failed.length}, skipped-live ${report.skippedLive}`);
      }
    } catch {
      // Never block startup on a repair pass.
    }
  }

  // Next evaluates a route's code on its first request, so the first
  // /api/sessions used to pay for importing the whole pi SDK, seconds on
  // Windows (#964). Start that import now, unawaited so register() stays fast:
  // the launcher opens the browser only once the first page is served, after
  // it (bin/browser-opener.js), and the routes reuse Node's cached module.
  // A failure is left for the routes' own import to report.
  import("@earendil-works/pi-coding-agent").catch(() => {});
}
