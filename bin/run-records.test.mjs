import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const records = require("./run-records.js");

test("on Windows the image name is all there is: node.exe and bun.exe are both pi-web", () => {
  const read = (command) => () => command;
  assert.equal(records.isRecordProcess(1, "launcher", { platform: "win32", readCommand: read("bun.exe") }), true);
  assert.equal(records.isRecordProcess(1, "next", { platform: "win32", readCommand: read("node.exe") }), true);
  assert.equal(records.isRecordProcess(1, "launcher", { platform: "win32", readCommand: read("chrome.exe") }), false);
});

test("on POSIX the launcher and the Next.js server are told apart by their command lines", () => {
  const read = (command) => () => command;
  assert.equal(records.isRecordProcess(1, "launcher", { platform: "linux", readCommand: read("bun --bun /x/bin/pi-web.js start -p 20341") }), true);
  assert.equal(records.isRecordProcess(1, "next", { platform: "linux", readCommand: read("next-server (v16.5.1)") }), true);
  assert.equal(records.isRecordProcess(1, "launcher", { platform: "linux", readCommand: read("/usr/lib/firefox/firefox") }), false);
  assert.equal(records.isRecordProcess(1, "next", { platform: "linux", readCommand: read("/usr/lib/firefox/firefox") }), false);
  assert.equal(records.isRecordProcess(1, "launcher", { platform: "linux", readCommand: read(null) }), true, "no way to tell: the URL check alone decides");
});
