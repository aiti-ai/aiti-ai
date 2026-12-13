/**
 * pi-agent-dir tests — one normalizePath for every host feature.
 *
 * Run: node --test lib/pi-agent-dir.test.mjs
 *
 * Mirrors extensions/_shared/paths.test.mjs; both modules share the same
 * expectation table so host and extension resolution cannot drift apart.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";

const {
  normalizePiPath,
  windowsShellPath,
  defaultAgentDir,
  piModelsJsonPath,
  piBridgeRegistryPath,
  piAgentStarterDir,
} = await import("./pi-agent-dir.ts");

const HOME = process.platform === "win32" ? "C:\\Users\\tester" : "/home/tester";

test("normalizePiPath: tilde, Windows shell drives, file: URLs", () => {
  assert.equal(normalizePiPath("~/x", HOME), join(HOME, "x"));
  assert.equal(normalizePiPath("~", HOME), HOME);
  assert.equal(normalizePiPath("/srv/agent", HOME), "/srv/agent");
  assert.equal(normalizePiPath("rel/agent", HOME), "rel/agent");
  // fileURLToPath is the host's: on a Windows host the POSIX URL is unexpressible
  // and normalizePiPath passes it through rather than throwing.
  assert.equal(
    normalizePiPath("file:///tmp/agent", HOME, "linux"),
    process.platform === "win32" ? "file:///tmp/agent" : "/tmp/agent",
  );
  assert.equal(normalizePiPath("/c/work", "C:\\Users\\tester", "win32"), "C:\\work");
  assert.equal(normalizePiPath("/mnt/d/work", "C:\\Users\\tester", "win32"), "D:\\work");
  // Non-Windows keeps POSIX absolute paths untouched (no drive rewriting).
  assert.equal(normalizePiPath("/c/work", HOME, "linux"), "/c/work");
});

test("windowsShellPath only rewrites drive-shaped POSIX paths", () => {
  assert.equal(windowsShellPath("/c"), "C:\\");
  assert.equal(windowsShellPath("/cygdrive/e/a/b"), "E:\\a\\b");
  assert.equal(windowsShellPath("//server/share"), "//server/share");
  assert.equal(windowsShellPath("/srv/x"), "/srv/x");
  assert.equal(windowsShellPath("D:\\work"), "D:\\work");
});

test("agent-level paths honour PI_CODING_AGENT_DIR and explicit overrides", () => {
  const env = { PI_CODING_AGENT_DIR: "/srv/agent" };
  assert.equal(defaultAgentDir(env, HOME), "/srv/agent");
  assert.equal(piModelsJsonPath(env, HOME), join("/srv/agent", "models.json"));
  assert.equal(piBridgeRegistryPath(env, HOME), join("/srv/agent", "bridge-registry.json"));
  assert.equal(piAgentStarterDir(env, HOME), join("/srv/agent", "agent-starter"));

  assert.equal(defaultAgentDir({}, HOME), join(HOME, ".pi", "agent"));
  assert.equal(piModelsJsonPath({ PI_MODELS_JSON: "/m.json" }, HOME), "/m.json");
  assert.equal(piModelsJsonPath({ PI_MODELS_CONFIG_PATH: "/mc.json" }, HOME), "/mc.json");
  assert.equal(piBridgeRegistryPath({ PI_BRIDGE_REGISTRY: "/r.json" }, HOME), "/r.json");
  assert.equal(piAgentStarterDir({ PI_AGENT_STARTER_DIR: "/starter" }, HOME), "/starter");
});

test("agentDir accepts the tilde form pi accepts", () => {
  assert.equal(defaultAgentDir({ PI_CODING_AGENT_DIR: "~" }, HOME), HOME);
  assert.equal(defaultAgentDir({ PI_CODING_AGENT_DIR: "~/a" }, HOME), join(HOME, "a"));
  // Blank value behaves like unset (callers pass raw env values, not trimmed).
  assert.equal(defaultAgentDir({ PI_CODING_AGENT_DIR: "" }, HOME), join(HOME, ".pi", "agent"));
});
