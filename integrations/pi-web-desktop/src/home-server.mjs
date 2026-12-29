// Loopback HTTP API behind the launcher's home UI.
//
// The shell displays this server's page; the page lists and edits instances,
// enters them, stops them, and installs pi-web when it is missing. Every path
// lives under an unguessable token, only fixed verbs exist (no free-form
// command), and the actions are injected so the routes are testable without
// ports, processes or a pi-web install.

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { findInstance, readInstances, removeInstance, sharesLocalFs, upsertInstance } from "./instances.mjs";
import { validateOpenFileTarget } from "./open-file.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const HOME_PAGE = join(HERE, "..", "assets", "home.html");

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify(body));
}

async function readBody(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("request body too large");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/**
 * Start the home server on a random loopback port.
 * deps: { instancesFile, runtimeInfo(), piWebInfo(), openInstance(entry), stopInstance(entry),
 *         status(entry), install(), cancelInstall(), installStatus, openFile?, log }
 */
export async function startHomeServer({
  deps,
  html = readFileSync(HOME_PAGE, "utf8"),
  token = randomBytes(12).toString("hex"),
  keepAliveMs = 15_000,
} = {}) {
  const prefix = `/t/${token}`;
  const streams = new Set();
  const routes = [
    ["GET", /^\/api\/state$/, async () => ({
      runtime: await deps.runtimeInfo(),
      piWeb: await deps.piWebInfo(),
      desktopName: deps.desktopName ? deps.desktopName() : null,
      pendingOpenFile: deps.openFile ? deps.openFile.get() : null,
      instances: readInstances(deps.instancesFile).instances,
    })],
    ["GET", /^\/api\/instances$/, async () => ({ instances: readInstances(deps.instancesFile).instances })],
    ["GET", /^\/api\/discover$/, async () => {
      const result = deps.discover ? await deps.discover() : [];
      // discover may return the bare list (discoverInstances) or a wrapped one;
      // the API shape is always { detected: [...] }.
      return { detected: Array.isArray(result) ? result : result.detected || [] };
    }],
    ["POST", /^\/api\/instances$/, async (req) => {
      const result = upsertInstance(deps.instancesFile, await readBody(req));
      return result.errors.length ? { status: 400, body: { error: result.errors.join("; ") } } : { status: 201, body: result };
    }],
    ["PUT", /^\/api\/instances\/([a-z0-9-]+)$/, async (req, match) => {
      if (!findInstance(deps.instancesFile, match[1])) return { status: 404, body: { error: "no such instance" } };
      const result = upsertInstance(deps.instancesFile, await readBody(req), { id: match[1] });
      return result.errors.length ? { status: 400, body: { error: result.errors.join("; ") } } : { status: 200, body: result };
    }],
    ["DELETE", /^\/api\/instances\/([a-z0-9-]+)$/, async (_req, match) => ({ removed: removeInstance(deps.instancesFile, match[1]) })],
    ["POST", /^\/api\/instances\/([a-z0-9-]+)\/open$/, async (_req, match) => {
      const entry = findInstance(deps.instancesFile, match[1]);
      if (!entry) return { status: 404, body: { error: "no such instance" } };
      // A pending local file can only be injected into an instance that shares
      // this machine's filesystem. Remote instances (and container-backed local
      // ones) need an upload, which is P2.
      if (deps.openFile && deps.openFile.get() && !sharesLocalFs(entry)) {
        return {
          status: 409,
          body: {
            error: "Local files can only be opened by a local instance that shares this machine's filesystem; remote upload is not supported yet.",
            code: "OPEN_FILE_REMOTE_UNSUPPORTED",
          },
        };
      }
      return { url: await deps.openInstance(entry) };
    }],
    ["POST", /^\/api\/instances\/([a-z0-9-]+)\/stop$/, async (_req, match) => {
      const entry = findInstance(deps.instancesFile, match[1]);
      if (!entry) return { status: 404, body: { error: "no such instance" } };
      return await deps.stopInstance(entry);
    }],
    ["GET", /^\/api\/instances\/([a-z0-9-]+)\/status$/, async (_req, match) => {
      const entry = findInstance(deps.instancesFile, match[1]);
      if (!entry) return { status: 404, body: { error: "no such instance" } };
      return await deps.status(entry);
    }],
    ["POST", /^\/api\/open-file$/, async (req) => {
      // The shell posts its pending (already validated) path once the home page
      // is visible; the page learns it via /api/state and the SSE stream.
      if (!deps.openFile) return { status: 404, body: { error: "open-file not supported" } };
      const body = await readBody(req);
      const check = validateOpenFileTarget(body?.path);
      if (!check.ok) return { status: 400, body: { error: check.error } };
      const requestId = typeof body?.requestId === "string" ? body.requestId : undefined;
      return { ok: true, pendingOpenFile: deps.openFile.set(check.path, requestId) };
    }],
    ["POST", /^\/api\/install$/, async () => await deps.install()],
    ["POST", /^\/api\/resolve-address$/, async (req) => (deps.resolveAddress ? await deps.resolveAddress(await readBody(req)) : { error: "not available" })],
    ["POST", /^\/api\/start-default$/, async () => (deps.startDefault ? await deps.startDefault() : { ok: false, error: "not available" })],
    ["POST", /^\/api\/desktop-name$/, async (req) => (deps.setDesktopName
      ? await deps.setDesktopName((await readBody(req)).name)
      : { status: 400, body: { error: "not available" } })],
    ["GET", /^\/api\/autostart$/, async () => (deps.autostartStatus ? await deps.autostartStatus() : { installed: false, available: false })],
    ["POST", /^\/api\/autostart$/, async (req) => {
      if (!deps.setAutostart) return { status: 400, body: { error: "not available" } };
      const body = await readBody(req);
      if (typeof body.enabled !== "boolean") return { status: 400, body: { error: "enabled must be true or false" } };
      return await deps.setAutostart(body.enabled);
    }],
    ["POST", /^\/api\/install\/cancel$/, async () => deps.cancelInstall()],
  ];

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) {
      res.writeHead(403, { "content-type": "text/plain" }).end("forbidden");
      return;
    }
    const path = url.pathname.slice(prefix.length) || "/";
    try {
      if (req.method === "GET" && (path === "/" || path === "/index.html")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(html);
        return;
      }
      if (req.method === "GET" && path === "/api/install/events") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        const send = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);
        send(deps.installStatus.get());
        const unsubscribe = deps.installStatus.subscribe(send);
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
      if (req.method === "GET" && path === "/api/events") {
        // Pending open-file changes for the home banner; the installer has its
        // own stream above. Event-driven (SSE) — the page never polls.
        if (!deps.openFile) {
          res.writeHead(204).end();
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        const send = (data) => res.write(`data: ${JSON.stringify({ pendingOpenFile: data })}\n\n`);
        send(deps.openFile.get());
        const unsubscribe = deps.openFile.subscribe(send);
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
      for (const [method, pattern, handle] of routes) {
        if (req.method !== method) continue;
        const match = pattern.exec(path);
        if (!match) continue;
        const result = await handle(req, match);
        if (result && typeof result === "object" && "body" in result && "status" in result) json(res, result.status, result.body);
        else json(res, 200, result ?? { ok: true });
        return;
      }
      res.writeHead(404, { "content-type": "text/plain" }).end("not found");
    } catch (error) {
      deps.log?.(`[home] ${req.method} ${path} failed: ${error.message}`);
      json(res, 500, { error: error.message });
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  return {
    port,
    token,
    url: `http://127.0.0.1:${port}${prefix}/`,
    close: () =>
      new Promise((resolve) => {
        for (const res of streams) res.end();
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
