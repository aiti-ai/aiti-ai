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

test("buildEnv uses the requested display paths and ignores the default VNC", () => {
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