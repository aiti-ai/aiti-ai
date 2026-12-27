import test from "node:test";
import assert from "node:assert/strict";
import { quoteCmdArg, windowsShimCommand } from "../runner/spawn-bin.mjs";

test("cmd shim quoting protects URL query separators", () => {
  const args = ["--url", "http://127.0.0.1:1234/caption-bar.html?bubble=1&fontSize=30", "--title", "a b"];
  const line = windowsShimCommand("C:\\Users\\x\\aiti-desktop-widget.cmd", args);
  assert.match(line, /^"C:\\Users\\x\\aiti-desktop-widget\.cmd" /);
  assert.match(line, /"http:\/\/127\.0\.0\.1:1234\/caption-bar\.html\?bubble=1&fontSize=30"/);
  assert.match(line, /"a b"$/);
});

test("quoteCmdArg doubles embedded quotes", () => {
  assert.equal(quoteCmdArg('a"b'), '"a""b"');
});
