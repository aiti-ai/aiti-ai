import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { collectDesktopHost } = await jiti.import("./desktop-host.ts");

const LOOPBACK = "http://127.0.0.1:20341/";
const scope = {
  __TAURI__: { core: { invoke: async () => "" } },
  __TAURI_OS_PLUGIN_INTERNALS__: { platform: "linux", arch: "x86_64", version: "6.8.0" },
};

function invoker(values) {
  const calls = [];
  const invoke = async (command) => {
    calls.push(command);
    if (values[command] instanceof Error) throw values[command];
    return values[command];
  };
  return { calls, invoke };
}

test("loopback shell page collects hostname, platform, arch and OS version", async () => {
  const { calls, invoke } = invoker({ "plugin:os|hostname": "devbox" });
  const host = await collectDesktopHost({ scope, href: LOOPBACK, invoke, appVersion: async () => "0.3.0" });
  assert.deepEqual(host, {
    hostname: "devbox",
    platform: "linux",
    arch: "x86_64",
    osVersion: "6.8.0",
    shell: "aiti-desktop-widget",
    shellVersion: "0.3.0",
  });
  assert.deepEqual(calls, ["plugin:os|hostname"]);
});

test("a framed AI window reads platform internals from the same-origin top window", async () => {
  const { invoke } = invoker({ "plugin:os|hostname": "devbox" });
  const host = await collectDesktopHost({
    scope: { __TAURI__: scope.__TAURI__ },
    topScope: { __TAURI_OS_PLUGIN_INTERNALS__: { platform: "linux", arch: "x86_64", version: "6.8.0" } },
    href: LOOPBACK,
    invoke,
  });
  assert.equal(host.hostname, "devbox");
  assert.equal(host.platform, "linux");
  assert.equal(host.arch, "x86_64");
  assert.equal(host.osVersion, "6.8.0");
});

test("remote origin is a no-op and never invokes the shell", async () => {
  const { calls, invoke } = invoker({ "plugin:os|hostname": "devbox" });
  const host = await collectDesktopHost({ scope, href: "https://pi.example.com:8443/dev/", invoke });
  assert.equal(host, null);
  assert.deepEqual(calls, []);
});

test("plain browser without the Tauri global is a no-op", async () => {
  const { calls, invoke } = invoker({ "plugin:os|hostname": "devbox" });
  assert.equal(await collectDesktopHost({ scope: undefined, href: LOOPBACK, invoke }), null);
  assert.deepEqual(calls, []);
});

test("failed reads degrade to the fields that did resolve", async () => {
  const { invoke } = invoker({ "plugin:os|hostname": new Error("denied") });
  const host = await collectDesktopHost({
    scope: { __TAURI__: scope.__TAURI__, __TAURI_OS_PLUGIN_INTERNALS__: { platform: "linux", arch: "", version: "6.8.0" } },
    href: LOOPBACK,
    invoke,
  });
  assert.deepEqual(host, { platform: "linux", osVersion: "6.8.0", shell: "aiti-desktop-widget" });
});

test("all reads failing resolves to null instead of throwing", async () => {
  const { invoke } = invoker({ "plugin:os|hostname": new Error("no") });
  assert.equal(await collectDesktopHost({ scope: { __TAURI__: scope.__TAURI__ }, href: LOOPBACK, invoke }), null);
});
