import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const env = await createJiti(import.meta.url).import("./env.ts");

function withEnv(key, value, fn) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try { return fn(); } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}

test("displayPool parses ranges, singles and commas", () => {
  assert.deepEqual(env.displayPool("200-203"), [200, 201, 202, 203]);
  assert.deepEqual(env.displayPool("202,200,204-205"), [200, 202, 204, 205]);
  assert.deepEqual(env.displayPool("200, 200-201"), [200, 201]);
  assert.deepEqual(env.displayPool("nope,0,70000,201"), [201]);
});

test("pool size and platform gate come from env", () => {
  withEnv("UI_ENV_MAX_DISPLAYS", "2", () => assert.equal(env.maxDisplays(), 2));
  withEnv("UI_ENV_MAX_DISPLAYS", "999", () => assert.equal(env.maxDisplays(), 16));
  withEnv("UI_ENV_MAX_DISPLAYS", undefined, () => assert.equal(env.maxDisplays(), 4));
  assert.equal(env.multiDisplaySupported(), process.platform === "linux");
});

test("buildEnv uses the requested display paths and ignores the default VNC", { skip: process.platform !== "linux" }, () => {
  const probes = {
    desktop: { display: ":1", available: true, atspi: true },
    headless: { display: ":200", available: true, atspi: true },
  };
  const { env: built } = env.buildEnv("headless", probes, null, { displayNum: 200 });
  assert.equal(built.DISPLAY, ":200");
  assert.equal(built.XAUTHORITY, "/tmp/ui-env-200/Xauthority");
  assert.equal(built.XDG_RUNTIME_DIR, "/tmp/ui-env-200/runtime");
  assert.equal(built.UI_ENV_DISPLAY_NUM, "200");
});

test("a per-display resolve never mutates process.env", async () => {
  const previous = process.env.DISPLAY;
  env.setFeatureSource({ get: () => false });
  try {
    const result = await env.resolve(undefined, true, null, { displayNum: 65001 });
    assert.equal(process.env.DISPLAY, previous);
    assert.equal(result.ok, false);
    assert.equal(result.target, null);
  } finally {
    env.setFeatureSource(null);
  }
});
test("buildEnv on Windows exposes the monitor instead of DISPLAY", { skip: process.platform !== "win32" }, () => {
  const probes = {
    desktop: { display: "session:1", available: true, atspi: false, kind: "windows" },
    headless: { display: "virtual", available: true, atspi: false, kind: "windows" },
  };
  const monitor = {
    index: 2, id: "\\\\.\\DISPLAY2", name: "Virtual Display", instance: null, parent: null,
    virtual: true, vendor: "vdd", primary: false, rect: { x: 1920, y: 0, w: 1920, h: 1080 },
    resolution: "1920x1080", refresh: 60,
  };
  const { env: built } = env.buildEnv("headless", probes, null, { monitor });
  assert.equal(built.UI_ENV_MONITOR, "2");
  assert.equal(built.UI_ENV_MONITOR_RECT, "1920,0,1920,1080");
  assert.equal(built.DISPLAY, undefined);
});

test("display capabilities describe each platform", () => {
  const caps = env.displayCapabilities();
  assert.equal(caps.x11, process.platform === "linux");
  assert.equal(caps.monitors, process.platform === "win32");
  assert.equal(caps.monitorBinding, process.platform !== "darwin");
  assert.equal(env.multiDisplaySupported(), caps.x11);
});
