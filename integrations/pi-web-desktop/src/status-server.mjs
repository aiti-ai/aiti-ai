// Loopback status endpoint for the first-run install, shown in a small shell window.
//
// Installing pi-web can take minutes and retries in the background; until now
// the only feedback was the terminal the launcher happened to be started from
// (none, when launched from a menu icon). This server feeds a tiny page with
// server-sent events (no polling) and takes the cancel button's POST. Every
// path sits under an unguessable token so another local page cannot cancel the
// install or read its output.

import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const STATUS_PAGE = join(HERE, "..", "assets", "status.html");

/** The install's progress as a replaceable snapshot plus change events. */
export function createInstallStatus() {
  const events = new EventEmitter();
  let snapshot = { phase: "idle", attempt: 0, delayMs: 0, tail: "", message: "", startedAt: null };
  return {
    get: () => snapshot,
    update(patch) {
      snapshot = { ...snapshot, ...patch, updatedAt: Date.now() };
      events.emit("change", snapshot);
    },
    subscribe(listener) {
      events.on("change", listener);
      return () => events.off("change", listener);
    },
  };
}

/**
 * Serve the status page on a random loopback port under `/<token>/`.
 * Resolves to `{ url, port, close, onCancel }`; `onCancel` registers the
 * callback behind POST <url>cancel.
 */
export async function startStatusServer({
  status = createInstallStatus(),
  html = readFileSync(STATUS_PAGE, "utf8"),
  token = randomBytes(12).toString("hex"),
  port = 0,
  keepAliveMs = 15_000,
} = {}) {
  const prefix = `/t/${token}`;
  const cancelListeners = [];
  const streams = new Set();
  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname !== prefix && url.pathname !== `${prefix}/` && !url.pathname.startsWith(`${prefix}/`)) {
      res.writeHead(403, { "content-type": "text/plain" }).end("forbidden");
      return;
    }
    const path = url.pathname.slice(prefix.length) || "/";
    if (req.method === "GET" && (path === "/" || path === "/index.html")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(html);
      return;
    }
    if (req.method === "GET" && path === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      const send = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);
      send(status.get());
      const unsubscribe = status.subscribe(send);
      // A comment now and then keeps proxies from closing an idle stream; it is
      // not a poll — the page only ever reacts to pushed changes.
      const keepAlive = setInterval(() => res.write(": keep-alive\n\n"), keepAliveMs);
      keepAlive.unref?.();
      streams.add(res);
      req.on("close", () => {
        clearInterval(keepAlive);
        unsubscribe();
        streams.delete(res);
      });
      return;
    }
    if (req.method === "POST" && path === "/cancel") {
      res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
      for (const listener of cancelListeners) listener();
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" }).end("not found");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const { port: actual } = server.address();
  return {
    port: actual,
    url: `http://127.0.0.1:${actual}${prefix}/`,
    onCancel(listener) {
      cancelListeners.push(listener);
    },
    close: () =>
      new Promise((resolve) => {
        for (const res of streams) res.end();
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
