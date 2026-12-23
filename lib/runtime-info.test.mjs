/**
 * Runtime identity probe. The same file runs under both runners, so the assertions branch on
 * `process.versions.bun` instead of assuming one.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { describeRuntime, runtimeInfo } from "./runtime-info.ts";
import { isBunPtyAvailable } from "./pty-bun.ts";

const onBun = Boolean(process.versions.bun);

test("runtimeInfo names the runtime actually serving this process", () => {
  const info = runtimeInfo();
  if (onBun) {
    assert.equal(info.name, "bun");
    assert.equal(info.version, process.versions.bun);
    assert.equal(info.nativePty, isBunPtyAvailable());
  } else {
    assert.equal(info.name, "node");
    assert.equal(info.version, process.versions.node);
    assert.equal(info.nativePty, undefined);
  }
});

test("describeRuntime renders one greppable line", () => {
  assert.equal(describeRuntime({ name: "node", version: "24.11.1" }), "node 24.11.1");
  assert.equal(describeRuntime({ name: "bun", version: "1.4.4", nativePty: true }), "bun 1.4.4 (native PTY)");
  assert.equal(describeRuntime({ name: "bun", version: "1.3.0", nativePty: false }), "bun 1.3.0 (no native PTY)");
});