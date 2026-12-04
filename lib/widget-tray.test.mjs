import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { buildTrayMenuSpec, isTauriLoopbackPage, TRAY_ID } = await jiti.import("./widget-tray.ts");

test("tray menu spec is stable and ids derive from the tray id", () => {
  const spec = buildTrayMenuSpec();
  assert.deepEqual(
    spec.map((item) => item.text),
    ["Show", "Hide", "Quit"],
  );
  for (const item of spec) {
    assert.ok(item.id.startsWith(TRAY_ID));
  }
});

test("pages without the Tauri global never report widget-shell mode", () => {
  assert.equal(isTauriLoopbackPage(undefined, "https://pi.example.com/dev/"), false);
  assert.equal(isTauriLoopbackPage({}, "http://127.0.0.1:30142/dev/"), false);
});

test("loopback origins inside the shell are accepted", () => {
  const tauri = { __TAURI__: { app: {} } };
  assert.equal(isTauriLoopbackPage(tauri, "http://127.0.0.1:30142/dev/"), true);
  assert.equal(isTauriLoopbackPage(tauri, "http://localhost:20341/"), true);
  assert.equal(isTauriLoopbackPage(tauri, "http://[::1]:20341/"), true);
});

test("remote origins inside the shell are rejected (no core permissions there)", () => {
  const tauri = { __TAURI__: { app: {} } };
  assert.equal(isTauriLoopbackPage(tauri, "https://pi.example.com:8443/dev/"), false);
  assert.equal(isTauriLoopbackPage(tauri, "http://192.168.122.48:3002/"), false);
  assert.equal(isTauriLoopbackPage(tauri, "not a url"), false);
});
