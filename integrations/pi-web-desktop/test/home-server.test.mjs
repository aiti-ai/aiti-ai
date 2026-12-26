import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHomeServer } from "../src/home-server.mjs";
import { createInstallStatus } from "../src/status-server.mjs";
import { readInstances } from "../src/instances.mjs";

const HTML = "<!doctype html><title>home</title>";

async function setup(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-home-"));
  const instancesFile = join(dir, "instances.json");
  const calls = [];
  const installStatus = createInstallStatus();
  const server = await startHomeServer({
    html: HTML,
    token: "tok123",
    deps: {
      instancesFile,
      runtimeInfo: async () => ({ launcher: "node v22", node: "/n/node", bun: null, engine: "node" }),
      piWebInfo: async () => ({ resolved: "/pkg/bin/pi-web.js", version: "0.22.2", kind: "js" }),
      openInstance: async (entry) => {
        calls.push(["open", entry.id]);
        return `http://127.0.0.1:${entry.port || 1}/`;
      },
      stopInstance: async (entry) => {
        calls.push(["stop", entry.id]);
        return { stopped: entry.id === "dev" };
      },
      status: async (entry) => {
        calls.push(["status", entry.id]);
        return { up: true, identity: "pi-web" };
      },
      install: async () => {
        calls.push(["install"]);
        return { ok: true };
      },
      cancelInstall: () => {
        calls.push(["cancel"]);
        return { cancelled: true };
      },
      installStatus,
      log: () => {},
      ...overrides,
    },
  });
  t.after(() => server.close());
  return { server, instancesFile, calls, installStatus };
}

const json = async (url, init) => {
  const response = await fetch(url, init);
  return { status: response.status, body: await response.json() };
};
const post = (url, body) => json(url, { method: "POST", headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

test("every path is behind the token; the page itself is plain HTML", async (t) => {
  const { server } = await setup(t);
  assert.equal((await fetch(`http://127.0.0.1:${server.port}/`)).status, 403);
  assert.equal((await fetch(`http://127.0.0.1:${server.port}/t/other/api/state`)).status, 403);
  const page = await fetch(server.url);
  assert.equal(page.status, 200);
  assert.equal(await page.text(), HTML);
});

test("state reports the runtime, pi-web and the instance list", async (t) => {
  const { server } = await setup(t);
  const { body } = await json(`${server.url}api/state`);
  assert.equal(body.runtime.launcher, "node v22");
  assert.equal(body.piWeb.version, "0.22.2");
  assert.deepEqual(body.instances, []);
});

test("start-default forwards to the dep (unavailable without one)", async (t) => {
  const { server } = await setup(t);
  assert.deepEqual((await post(`${server.url}api/start-default`)).body, { ok: false, error: "not available" });

  const { server: server2 } = await setup(t, { startDefault: async () => ({ ok: true, url: "http://127.0.0.1:30141/" }) });
  assert.deepEqual((await post(`${server2.url}api/start-default`)).body, { ok: true, url: "http://127.0.0.1:30141/" });
});

test("resolve-address returns the suggestion (unavailable without dep)", async (t) => {
  const { server } = await setup(t);
  assert.deepEqual((await post(`${server.url}api/resolve-address`, { address: "30142" })).body, { error: "not available" });

  const { server: server2 } = await setup(t, { resolveAddress: async () => ({ kind: "local", port: 30142, basePath: "", cwd: "/w", name: "30142@/w", identity: "pi-web" }) });
  assert.deepEqual((await post(`${server2.url}api/resolve-address`, { address: "30142" })).body.kind, "local");
});

test("discover returns the detection result (empty when no discover dep)", async (t) => {
  const { server } = await setup(t);
  assert.deepEqual((await json(`${server.url}api/discover`)).body, { detected: [] });

  const detected = [{ port: 20341, basePath: "", url: "http://127.0.0.1:20341/", identity: "pi-web", hint: "prod", source: "well-known" }];
  const { server: wrapped } = await setup(t, { discover: async () => ({ detected }) });
  assert.deepEqual((await json(`${wrapped.url}api/discover`)).body, { detected });

  // A dep that returns the bare list (discoverInstances) is normalized too.
  const { server: bare } = await setup(t, { discover: async () => detected });
  assert.deepEqual((await json(`${bare.url}api/discover`)).body, { detected });
});

test("instances: add, validate, edit, open, stop, status, delete", async (t) => {
  const { server, instancesFile, calls } = await setup(t);
  const added = await post(`${server.url}api/instances`, { name: "dev", port: 30142, basePath: "/dev" });
  assert.equal(added.status, 201);
  assert.equal(added.body.instance.id, "dev");
  assert.equal((await post(`${server.url}api/instances`, { name: "x", port: 0 })).status, 400);
  assert.equal((await post(`${server.url}api/instances/dev/open`)).body.url, "http://127.0.0.1:30142/");
  assert.deepEqual(calls[0], ["open", "dev"]);
  assert.equal((await post(`${server.url}api/instances/dev/stop`)).body.stopped, true);
  assert.equal((await json(`${server.url}api/instances/dev/status`)).body.identity, "pi-web");
  const put = await json(`${server.url}api/instances/dev`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "dev2", port: 30143 }) });
  assert.equal(put.status, 200);
  assert.equal(put.body.instance.id, "dev", "the id stays");
  assert.equal((await json(`${server.url}api/instances/nope`, { method: "PUT", headers: { "content-type": "application/json" }, body: "{}" })).status, 404);
  assert.equal((await post(`${server.url}api/instances/nope/open`)).status, 404);
  const removed = await json(`${server.url}api/instances/dev`, { method: "DELETE" });
  assert.deepEqual(removed.body, { removed: true });
  assert.deepEqual(readInstances(instancesFile).instances, []);
});

test("install and cancel are the fixed verbs", async (t) => {
  const { server, calls } = await setup(t);
  assert.deepEqual((await post(`${server.url}api/install`)).body, { ok: true });
  assert.deepEqual((await post(`${server.url}api/install/cancel`)).body, { cancelled: true });
  assert.deepEqual(calls, [["install"], ["cancel"]]);
});

test("a failing action is a JSON 500, not a dropped connection", async (t) => {
  const { server } = await setup(t, {
    openInstance: async () => {
      throw new Error("port is busy");
    },
  });
  await post(`${server.url}api/instances`, { name: "dev", port: 30142 });
  const failed = await post(`${server.url}api/instances/dev/open`);
  assert.equal(failed.status, 500);
  assert.equal(failed.body.error, "port is busy");
});

test("install events stream the snapshot and then every change", async (t) => {
  const { server, installStatus } = await setup(t);
  installStatus.update({ phase: "installing", attempt: 1 });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await fetch(`${server.url}api/install/events`, { signal: controller.signal });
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
  assert.equal((await nextEvent()).phase, "installing");
  installStatus.update({ phase: "retrying", delayMs: 2000 });
  const pushed = await nextEvent();
  assert.equal(pushed.phase, "retrying");
  assert.equal(pushed.delayMs, 2000);
});

test("desktop name: state reports it and POST saves through the dep", async (t) => {
  const saved = [];
  const { server } = await setup(t, {
    desktopName: () => saved[saved.length - 1] || "desktop",
    setDesktopName: async (name) => {
      saved.push(name);
      return { ok: true, name };
    },
  });
  assert.equal((await json(`${server.url}api/state`)).body.desktopName, "desktop");
  assert.deepEqual((await post(`${server.url}api/desktop-name`, { name: "wind-pc" })).body, { ok: true, name: "wind-pc" });
  assert.deepEqual(saved, ["wind-pc"]);
  assert.equal((await json(`${server.url}api/state`)).body.desktopName, "wind-pc");

  // No dep (the launcher always provides one; the route must not invent a write)
  const { server: bare } = await setup(t);
  assert.equal((await post(`${bare.url}api/desktop-name`, { name: "x" })).status, 400);
});

test("autostart: state read and the boolean toggle go through the deps", async (t) => {
  const { server } = await setup(t);
  assert.deepEqual((await json(`${server.url}api/autostart`)).body, { installed: false, available: false });
  assert.equal((await post(`${server.url}api/autostart`, { enabled: true })).status, 400);

  let installed = false;
  const writes = [];
  const { server: wired } = await setup(t, {
    autostartStatus: () => ({ installed, path: "/home/u/.config/autostart/pi-web-desktop.desktop" }),
    setAutostart: async (enabled) => {
      writes.push(enabled);
      installed = enabled;
      return { installed };
    },
  });
  assert.deepEqual((await json(`${wired.url}api/autostart`)).body, { installed: false, path: "/home/u/.config/autostart/pi-web-desktop.desktop" });
  assert.deepEqual((await post(`${wired.url}api/autostart`, { enabled: true })).body, { installed: true });
  assert.deepEqual((await json(`${wired.url}api/autostart`)).body.installed, true);
  assert.deepEqual((await post(`${wired.url}api/autostart`, { enabled: false })).body, { installed: false });
  assert.equal((await post(`${wired.url}api/autostart`, { enabled: "yes" })).status, 400);
  assert.equal((await post(`${wired.url}api/autostart`, {})).status, 400);
  assert.deepEqual(writes, [true, false]);
});
