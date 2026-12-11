import assert from "node:assert/strict";
import test from "node:test";
import {
  canBind,
  getKeyAction,
  listKeyActions,
  registerKeyAction,
  resetKeyActionWarnings,
  resetKeyActions,
  runKeyAction,
  subscribeKeyActions,
  unregisterKeyActionsOf,
} from "./actions.ts";

test("an extension may only register actions under its own prefix", () => {
  resetKeyActions();
  assert.throws(() => registerKeyAction("aiti-x", {
    id: "composer.openModelSelector", title: "t", category: [], run: () => true,
  }), /must start with/);

  const dispose = registerKeyAction("aiti-x", {
    id: "ext.aiti-x.reveal", title: "t", category: [], run: () => true,
  });
  assert.ok(getKeyAction("ext.aiti-x.reveal"));
  dispose();
  assert.equal(getKeyAction("ext.aiti-x.reveal"), undefined);
});

test("core ids are unrestricted and public by default", () => {
  resetKeyActions();
  registerKeyAction("core", { id: "composer.focus", title: "t", category: [], run: () => true });
  assert.equal(getKeyAction("composer.focus")?.public, true);
  // An extension's own action is private unless it says otherwise.
  registerKeyAction("aiti-x", { id: "ext.aiti-x.a", title: "t", category: [], run: () => true });
  assert.equal(getKeyAction("ext.aiti-x.a")?.public, false);
  registerKeyAction("aiti-x", { id: "ext.aiti-x.b", title: "t", category: [], run: () => true, public: true });
  assert.equal(getKeyAction("ext.aiti-x.b")?.public, true);
});

test("canBind allows an owner's own actions and public ones only", () => {
  resetKeyActions();
  registerKeyAction("core", { id: "composer.focus", title: "t", category: [], run: () => true });
  registerKeyAction("aiti-a", { id: "ext.aiti-a.private", title: "t", category: [], run: () => true });
  registerKeyAction("aiti-a", { id: "ext.aiti-a.shared", title: "t", category: [], run: () => true, public: true });
  // A keymap pack binds a host action: allowed (public).
  assert.equal(canBind("aiti-hotkeys", "composer.focus"), true);
  // Another extension's private action: refused.
  assert.equal(canBind("aiti-hotkeys", "ext.aiti-a.private"), false);
  // Its own action: allowed.
  assert.equal(canBind("aiti-a", "ext.aiti-a.private"), true);
  // A public extension action: allowed for anyone.
  assert.equal(canBind("aiti-hotkeys", "ext.aiti-a.shared"), true);
  // An unregistered id: only its own namespace.
  assert.equal(canBind("aiti-b", "ext.aiti-b.future"), true);
  assert.equal(canBind("aiti-b", "ext.aiti-c.future"), false);
});

test("run reports true/false and never throws", async () => {
  resetKeyActions();
  resetKeyActionWarnings();
  let runs = 0;
  registerKeyAction("core", { id: "a.ok", title: "t", category: [], run: () => { runs += 1; return true; } });
  registerKeyAction("core", { id: "a.refuse", title: "t", category: [], run: () => false });
  registerKeyAction("core", { id: "a.throw", title: "t", category: [], run: () => { throw new Error("boom"); } });
  registerKeyAction("core", { id: "a.async", title: "t", category: [], run: async () => true });

  assert.equal(await runKeyAction("a.ok"), true);
  assert.equal(runs, 1);
  assert.equal(await runKeyAction("a.refuse"), false);
  assert.equal(await runKeyAction("a.throw"), false);
  assert.equal(await runKeyAction("a.async"), true);
  // An action nobody registered (extension not loaded) is a no-op, not a crash.
  assert.equal(await runKeyAction("a.missing"), false);
});

test("the context reaches the action", async () => {
  resetKeyActions();
  const seen = [];
  registerKeyAction("core", { id: "a.ctx", title: "t", category: [], run: (context) => { seen.push(context); return true; } });
  await runKeyAction("a.ctx", { args: { level: 2 } });
  assert.deepEqual(seen[0]?.args, { level: 2 });
});

test("a newer registration wins and a stale disposer keeps it", () => {
  resetKeyActions();
  const first = registerKeyAction("core", { id: "a.same", title: "first", category: [], run: () => true });
  registerKeyAction("core", { id: "a.same", title: "second", category: [], run: () => true });
  first();
  assert.equal(getKeyAction("a.same")?.title, "second");
});

test("unregisterKeyActionsOf drops one owner only", () => {
  resetKeyActions();
  registerKeyAction("core", { id: "core.a", title: "t", category: [], run: () => true });
  registerKeyAction("aiti-x", { id: "ext.aiti-x.a", title: "t", category: [], run: () => true });
  unregisterKeyActionsOf("aiti-x");
  assert.deepEqual(listKeyActions().map((action) => action.id), ["core.a"]);
});

test("subscribers hear about changes", () => {
  resetKeyActions();
  let calls = 0;
  const off = subscribeKeyActions(() => { calls += 1; });
  registerKeyAction("core", { id: "a.watch", title: "t", category: [], run: () => true })();
  off();
  registerKeyAction("core", { id: "a.watch2", title: "t", category: [], run: () => true });
  assert.equal(calls, 2, "registered + disposed before unsubscribing");
});