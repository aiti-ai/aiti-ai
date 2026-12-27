/**
 * legacy-migration — browser storage keys migrated after the studio rename.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { migrateLegacyStorage } from "../client/src/legacy-migration.ts";

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get length() { return map.size; },
    key(i) { return [...map.keys()][i] ?? null; },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    dump() { return Object.fromEntries(map); },
  };
}

test("migrates pin, float/dock keys and app-center arrays; idempotent", () => {
  globalThis.localStorage = fakeStorage({
    "pi:demo:pin": JSON.stringify(["argo-parity"]),
    "pi-web:ext-float:v1:aiti-demo-studio:aiti-demo-studio-panel": JSON.stringify({ x: 1, y: 2, w: 100, h: 100 }),
    "pi-web:ext-float:dockpref:v1:aiti-demo-studio:aiti-demo-studio-panel": "left",
    "pi:app-center:pinned:v1": JSON.stringify(["action:aiti-demo-studio:aiti-demo-studio-open", "ext:other"]),
    "pi:app-center:hidden:v1": JSON.stringify(["panel:aiti-demo-studio:aiti-demo-studio-panel"]),
    unrelated: "keep",
  });
  migrateLegacyStorage();
  const d = globalThis.localStorage.dump();
  assert.equal(d["pi:demo:pin"], undefined);
  assert.deepEqual(JSON.parse(d["pi:video:pin"]), ["argo-parity"]);
  assert.ok(d["pi-web:ext-float:v1:aiti-video-studio:aiti-video-studio-panel"]);
  assert.equal(d["pi-web:ext-float:v1:aiti-demo-studio:aiti-demo-studio-panel"], undefined);
  assert.equal(d["pi-web:ext-float:dockpref:v1:aiti-video-studio:aiti-video-studio-panel"], "left");
  assert.deepEqual(JSON.parse(d["pi:app-center:pinned:v1"]), ["action:aiti-video-studio:aiti-video-studio-open", "ext:other"]);
  assert.deepEqual(JSON.parse(d["pi:app-center:hidden:v1"]), ["panel:aiti-video-studio:aiti-video-studio-panel"]);
  assert.equal(d.unrelated, "keep");
  // idempotent
  const before = JSON.stringify(d);
  migrateLegacyStorage();
  assert.equal(JSON.stringify(globalThis.localStorage.dump()), before);
});

test("dedupes app-center entries when old and new ids coexist", () => {
  globalThis.localStorage = fakeStorage({
    "pi:app-center:pinned:v1": JSON.stringify(["action:aiti-demo-studio:x", "action:aiti-video-studio:x"]),
  });
  migrateLegacyStorage();
  assert.deepEqual(JSON.parse(globalThis.localStorage.getItem("pi:app-center:pinned:v1")), ["action:aiti-video-studio:x"]);
});

test("does not overwrite an existing new pin; removes old", () => {
  globalThis.localStorage = fakeStorage({
    "pi:demo:pin": JSON.stringify(["old"]),
    "pi:video:pin": JSON.stringify(["new"]),
  });
  migrateLegacyStorage();
  const d = globalThis.localStorage.dump();
  assert.equal(d["pi:demo:pin"], undefined);
  assert.deepEqual(JSON.parse(d["pi:video:pin"]), ["new"]);
});
