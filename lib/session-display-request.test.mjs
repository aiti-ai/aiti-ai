import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolveSessionDisplaySelection } from "./session-display-request.ts";

// The shared resolver behind PUT /api/sessions/[id]/display and new-session
// creation: both accept exactly the same values and refuse them the same way.

test("invalid values are refused with the route's message", async () => {
  for (const bad of [undefined, null, 0, -1, 1.5, "200", "x", 70000, {}, []]) {
    const r = await resolveSessionDisplaySelection(bad);
    assert.equal(r.ok, false);
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "invalid_display");
  }
});

test("default clears the binding with no env", async () => {
  const r = await resolveSessionDisplaySelection("default");
  assert.deepEqual(r, { ok: true, selection: { display: "default", env: {} } });
});

test("a running numeric display resolves its Xvfb env; a stopped one is refused", { skip: process.platform !== "linux" }, async () => {
  const num = 65530; // outside any configured pool; cleaned up below
  try {
    mkdirSync(`/tmp/ui-env-${num}`, { recursive: true });
    writeFileSync(`/tmp/ui-env-${num}/Xauthority`, "");
    mkdirSync("/tmp/.X11-unix", { recursive: true });
    writeFileSync(`/tmp/.X11-unix/X${num}`, "");
  } catch (e) {
    rmSync(`/tmp/ui-env-${num}`, { recursive: true, force: true });
    rmSync(`/tmp/.X11-unix/X${num}`, { force: true });
    throw e;
  }
  try {
    const r = await resolveSessionDisplaySelection(num);
    assert.equal(r.ok, true);
    assert.equal(r.selection.display, num);
    assert.equal(r.selection.env.DISPLAY, `:${num}`);
    assert.equal(r.selection.env.UI_ENV_DISPLAY_NUM, String(num));

    const stopped = await resolveSessionDisplaySelection(65531);
    assert.equal(stopped.ok, false);
    assert.equal(stopped.status, 409);
    assert.equal(stopped.body.code, "display_not_running");
  } finally {
    rmSync(`/tmp/ui-env-${num}`, { recursive: true, force: true });
    rmSync(`/tmp/.X11-unix/X${num}`, { force: true });
  }
});

test("a Windows monitor binding is resolved on win32 only", async () => {
  const r = await resolveSessionDisplaySelection("win:2");
  if (process.platform === "win32") {
    assert.equal(r.ok, true);
    assert.equal(r.selection.display, "win:2");
    assert.deepEqual(r.selection.env, {});
  } else {
    assert.equal(r.ok, false);
    assert.equal(r.body.code, "monitor_binding_unsupported");
  }
});
