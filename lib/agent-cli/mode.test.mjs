import assert from "node:assert/strict";
import test from "node:test";
import { modeAutoUpdates, modeChecks, parseAgentCliMode, parseAgentCliSettings, settingsForMode } from "./mode.ts";

test("known modes round-trip and everything else falls back to remind", () => {
  for (const mode of ["off", "remind", "auto"]) {
    assert.equal(parseAgentCliMode(mode), mode);
    assert.deepEqual(parseAgentCliSettings(settingsForMode(mode)), { mode });
  }
  for (const raw of [undefined, null, "", "install", 42, {}]) {
    assert.equal(parseAgentCliMode(raw), "remind");
  }
  assert.deepEqual(parseAgentCliSettings(null), { mode: "remind" });
});

test("mode gates checks and unattended updates", () => {
  assert.equal(modeChecks("off"), false);
  assert.equal(modeChecks("remind"), true);
  assert.equal(modeAutoUpdates("auto"), true);
  assert.equal(modeAutoUpdates("remind"), false);
});
