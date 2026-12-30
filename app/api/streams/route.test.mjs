import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createJiti } from "jiti";

// The one connection for a browser's event streams, through the real routes behind it.
const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-streams-")));
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_WEB_FILE_SANDBOX = "1"; // Merge: this upstream security test assumes the sandbox is enforced (off by default in this fork).
process.env.HOME = dir;
after(() => rmSync(dir, { recursive: true, force: true }));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { NextRequest } = await jiti.import("next/server");
const { PATCH, POST } = await jiti.import("./route.ts");
const { allowFileRoot } = await jiti.import("@/lib/allowed-roots");

const id = (digit) => String(digit).repeat(32);
const ask = (method, hub, body, signal) => new NextRequest(`http://127.0.0.1:30141/api/streams?id=${hub}`, {
  method, body: typeof body === "string" ? body : JSON.stringify(body), headers: { "Content-Type": "application/json" }, signal,
});
const watchUrl = (path) => `/api/files/${path.split(/[/\\]/).map(encodeURIComponent).join("/")}?type=watch&holder=page-1`;

async function until(read, pattern) {
  const start = Date.now();
  while (!pattern.test(read.text)) {
    assert.ok(Date.now() - start < 5_000, `${pattern} in ${read.text}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function drain(response) {
  const read = { text: "" };
  (async () => {
    try { for await (const chunk of response.body) read.text += Buffer.from(chunk).toString(); } catch { /* aborted */ }
  })();
  return read;
}

test("a file watch and a refused path share the connection; other routes are never reached", async () => {
  const project = join(dir, "a project");
  const file = join(project, "note é.txt");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(project);
  writeFileSync(file, "one");
  allowFileRoot(project);
  const connection = new AbortController();
  const response = await POST(ask("POST", id(1), { open: [
    { channel: 1, url: watchUrl(file) },
    { channel: 2, url: watchUrl("/etc/hosts") },
    { channel: 3, url: "/api/sessions" },
    { channel: 4, url: watchUrl(file).replace("type=watch", "type=read") },
    { channel: 5, url: "https://example.com/api/terminal/event" },
    { channel: 6, url: "/api/files/%E0%A4%A?type=watch" },
  ] }, connection.signal));
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  const read = drain(response);
  await until(read, /c:1\nevent: connected\ndata: /);
  for (const channel of [2, 3, 4, 5, 6]) await until(read, new RegExp(`c:${channel}\nx:close\n\n`));
  assert.doesNotMatch(read.text, /c:[2-6]\n(?!x:close)/);

  writeFileSync(file, "one and two");
  await until(read, /c:1\nevent: change\ndata: \{"mtime":"[^"]+","size":11\}/);

  // The terminal's stream, added to the open connection.
  const changed = await PATCH(ask("PATCH", id(1), { open: [{ channel: 7, url: "/api/terminal/events?t=nobody" }], close: [1] }));
  assert.equal(changed.status, 204);
  await until(read, /c:7\ndata: \{"type":"missing","id":"nobody"\}\n\n/);
  connection.abort();
});

test("a session nobody has closes its stream", async () => {
  const connection = new AbortController();
  const read = drain(await POST(ask("POST", id(2), { open: [{ channel: 1, url: "/api/agent/no-such-session/events" }] }, connection.signal)));
  await until(read, /c:1\nx:close\n\n/);
  connection.abort();
});

test("a taken or malformed id, a closed connection and a body that is no change are refused", async () => {
  const connection = new AbortController();
  const response = await POST(ask("POST", id(3), {}, connection.signal));
  assert.equal(response.status, 200);
  assert.equal((await POST(ask("POST", id(3), {}))).status, 409);
  assert.equal((await POST(ask("POST", "short", {}))).status, 400);
  assert.equal((await POST(ask("POST", id(4), "not json"))).status, 400);
  assert.equal((await PATCH(ask("PATCH", id(3), { open: "all" }))).status, 400);
  assert.equal((await PATCH(ask("PATCH", id(3), {}))).status, 204);
  connection.abort();
  assert.equal((await PATCH(ask("PATCH", id(3), {}))).status, 404);
});

test("a basePath deployment opens inner routes with basePath-prefixed channel URLs", async () => {
  const connection = new AbortController();
  const hub = "abcdef0123456789abcdef0123456789";
  const request = new NextRequest(`http://127.0.0.1:30141/dev/api/streams?id=${hub}`, {
    method: "POST",
    body: JSON.stringify({ open: [{ channel: 1, url: "/dev/api/terminal/events?t=basepath-probe" }] }),
    headers: { "Content-Type": "application/json" },
    signal: connection.signal,
    nextConfig: { basePath: "/dev" },
  });
  const response = await POST(request);
  assert.equal(response.status, 200);
  const read = drain(response);
  await until(read, /c:1\ndata: \{"type":"missing","id":"basepath-probe"\}\n\n/);
  connection.abort();
});

test("the page event bus event stream rides the hub as a channel", async (t) => {
  const previous = globalThis.__piWebExt;
  const eventBus = await jiti.import("../../../extensions/aiti-event-bus/index.ts");
  let apiCalled = null;
  globalThis.__piWebExt = {
    extensions: new Map(),
    matchExtensionPath: (segments) => segments[0] === "aiti-event-bus" ? { id: "aiti-event-bus", rest: segments.slice(1) } : null,
    api: async (req, path) => {
      apiCalled = { method: req.method, path };
      if (path.join("/") !== "aiti-event-bus/events") return null;
      return eventBus.default.server.api(req, { path: path.slice(1), method: req.method });
    },
  };
  t.after(() => {
    if (previous === undefined) delete globalThis.__piWebExt;
    else globalThis.__piWebExt = previous;
  });
  const connection = new AbortController();
  const hub = "fedcba9876543210fedcba9876543210";
  const request = new NextRequest(`http://127.0.0.1:30141/api/streams?id=${hub}`, {
    method: "POST",
    body: JSON.stringify({ open: [{ channel: 1, url: "/api/extensions/aiti-event-bus/events" }] }),
    headers: { "Content-Type": "application/json", Host: "127.0.0.1:30141" },
    signal: connection.signal,
  });
  const response = await POST(request);
  assert.equal(response.status, 200);
  const read = drain(response);
  await until(read, /c:1\nevent: hello\ndata: \{"conn":"c_[^"]+","busId":"bus_[^"]+"\}\n\n/);
  assert.deepEqual(apiCalled, { method: "GET", path: ["aiti-event-bus", "events"] });
  connection.abort();
});
