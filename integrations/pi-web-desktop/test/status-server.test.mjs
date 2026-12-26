import assert from "node:assert/strict";
import test from "node:test";
import { createInstallStatus, startStatusServer } from "../src/status-server.mjs";
import { statusWindowArgs } from "../src/status-window.mjs";

const HTML = "<!doctype html><title>status</title>";

async function get(url, init) {
  const response = await fetch(url, init);
  return { status: response.status, type: response.headers.get("content-type"), body: await response.text() };
}

test("the status page is served under the token and refused elsewhere", async (t) => {
  const server = await startStatusServer({ html: HTML, token: "abc123" });
  t.after(() => server.close());
  assert.equal(server.url, `http://127.0.0.1:${server.port}/t/abc123/`);
  const page = await get(server.url);
  assert.equal(page.status, 200);
  assert.match(page.type, /text\/html/);
  assert.equal(page.body, HTML);
  assert.equal((await get(`http://127.0.0.1:${server.port}/`)).status, 403);
  assert.equal((await get(`http://127.0.0.1:${server.port}/t/other/`)).status, 403);
  assert.equal((await get(`${server.url}nope`)).status, 404);
});

test("events stream pushes the snapshot and later changes; cancel fires once per POST", async (t) => {
  const status = createInstallStatus();
  const server = await startStatusServer({ status, html: HTML, token: "abc123", keepAliveMs: 60_000 });
  t.after(() => server.close());
  status.update({ phase: "installing", attempt: 1, message: "npm install -g" });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await fetch(`${server.url}events`, { signal: controller.signal });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const nextEvent = async () => {
    for (;;) {
      const index = buffer.indexOf("\n\n");
      if (index >= 0) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const data = frame.split("\n").find((line) => line.startsWith("data: "));
        if (data) return JSON.parse(data.slice(6));
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("stream ended");
      buffer += decoder.decode(value, { stream: true });
    }
  };
  assert.equal((await nextEvent()).phase, "installing", "the current snapshot goes out first");
  status.update({ phase: "retrying", attempt: 2, delayMs: 2000 });
  const pushed = await nextEvent();
  assert.equal(pushed.phase, "retrying");
  assert.equal(pushed.delayMs, 2000);
  const cancels = [];
  server.onCancel(() => cancels.push(1));
  assert.equal((await get(`${server.url}cancel`, { method: "POST" })).status, 200);
  assert.deepEqual(cancels, [1]);
});

test("the status window argv is a small, non-persistent, tray-less app window", () => {
  const args = statusWindowArgs("http://127.0.0.1:4000/t/abc/", { title: "setup", icon: "/i.png" });
  const value = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(value("--url"), "http://127.0.0.1:4000/t/abc/");
  assert.equal(value("--title"), "setup");
  assert.equal(value("--decorations"), "true");
  assert.equal(value("--tray"), "false");
  assert.equal(value("--persist-geometry"), "false");
  assert.equal(value("--width"), "640");
  assert.ok(args.includes("--icon"));
  assert.deepEqual(statusWindowArgs("http://127.0.0.1:1/t/x/").slice(-2), ["--persist-geometry", "false"], "no icon flag when there is none");
});
