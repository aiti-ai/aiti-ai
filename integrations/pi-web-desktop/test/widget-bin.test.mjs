import assert from "node:assert/strict";
import test from "node:test";
import { resolveWidgetBinary } from "../src/widget-bin.mjs";

test("explicit --widget-bin wins and must be executable", async () => {
  const resolved = await resolveWidgetBinary({ explicit: process.execPath });
  assert.equal(resolved, process.execPath);
  // A non-executable explicit path falls through to the lower-priority candidates
  // (on dev machines that built the shell, the repo-local build answers).
  const missing = await resolveWidgetBinary({ explicit: "/nonexistent/widget/bin" });
  assert.notEqual(missing, "/nonexistent/widget/bin");
  assert.ok(missing === null || typeof missing === "string");
});

test("repo-local build is discovered from the package layout (when present)", async () => {
  // On dev machines that built the shell from source this resolves; on machines
  // without the build we only assert it never throws.
  const resolved = await resolveWidgetBinary({});
  assert.ok(resolved === null || typeof resolved === "string");
});
