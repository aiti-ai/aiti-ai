import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { buildNewSessionRequest } = await jiti.import("@/lib/new-session-request");

test("configured loadout omits toolNames; explicit presets send the list", () => {
  assert.equal("toolNames" in buildNewSessionRequest({ cwd: "/w" }), false);
  assert.deepEqual(buildNewSessionRequest({ cwd: "/w", toolPreset: "full" }).toolNames, ["bash", "read", "edit", "write", "grep", "find", "ls"]);
  assert.deepEqual(buildNewSessionRequest({ cwd: "/w", toolPreset: "read-only" }).toolNames, ["read", "grep", "find", "ls"]);
});

test("model, thinking and extension request fields are carried", () => {
  const body = buildNewSessionRequest({
    cwd: "/w",
    // The preparer pipeline has already filtered reserved keys (cwd/type) upstream.
    request: { sessionDisplay: 2 },
    model: { provider: "p", modelId: "m" },
    thinkingLevel: "high",
  });
  assert.equal(body.cwd, "/w");
  assert.equal(body.provider, "p");
  assert.equal(body.modelId, "m");
  assert.equal(body.thinkingLevel, "high");
  assert.equal(body.sessionDisplay, 2);
});

test("detach only rides with a backend", () => {
  assert.equal("detach" in buildNewSessionRequest({ cwd: "/w", detach: true }), false);
  assert.equal(buildNewSessionRequest({ cwd: "/w", backend: "b", detach: false }).detach, false);
  assert.equal(buildNewSessionRequest({ cwd: "/w", backend: "b", detach: true }).providerType, "b");
});
