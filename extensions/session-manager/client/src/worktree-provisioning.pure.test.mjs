import assert from "node:assert/strict";
import test from "node:test";

const {
  isTerminalProvisioningState,
  normalizeLocaleKey,
  shortHash,
  provisioningStepIndex,
} = await import("./worktree-provisioning.pure.ts");

test("terminal states are exactly the four final ones", () => {
  for (const state of ["ready", "failed", "cancelled", "interrupted"]) {
    assert.equal(isTerminalProvisioningState(state), true, state);
  }
  for (const state of ["queued", "linking", "copying", "setup"]) {
    assert.equal(isTerminalProvisioningState(state), false, state);
  }
});

test("locale normalization covers zh variants", () => {
  assert.equal(normalizeLocaleKey("en-US"), "en");
  assert.equal(normalizeLocaleKey("zh-CN"), "zh-CN");
  assert.equal(normalizeLocaleKey("zh-Hans-CN"), "zh-CN");
  assert.equal(normalizeLocaleKey("zh-TW"), "zh-TW");
  assert.equal(normalizeLocaleKey("zh-HK"), "zh-TW");
  assert.equal(normalizeLocaleKey("ja-JP"), "en");
});

test("short hashes stay readable and leave short values alone", () => {
  assert.equal(shortHash("abc"), "abc");
  assert.equal(shortHash("0123456789abcdef"), "01234567…cdef");
});

test("step index advances with the state", () => {
  assert.equal(provisioningStepIndex("queued"), 0);
  assert.equal(provisioningStepIndex("linking"), 1);
  assert.equal(provisioningStepIndex("copying"), 2);
  assert.equal(provisioningStepIndex("setup"), 3);
  assert.equal(provisioningStepIndex("ready"), 4);
  assert.equal(provisioningStepIndex("failed"), 3);
});
