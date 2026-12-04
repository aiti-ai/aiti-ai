import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// The client module is browser-facing: give it a minimal window/fetch pair.
const calls = [];
globalThis.window = { dispatchEvent() {} };
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), init });
  return {
    ok: true,
    json: async () => ({ entries: [{ path: "/tmp/a.md", kind: "file", at: 42 }] }),
  };
};

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { recordRecent, clearRecents } = await jiti.import("./file-recents-client.ts");

test("a repeated open within the dedupe window writes once per kind", async () => {
  calls.length = 0;
  // Both reports arrive in the same tick (host handler + dock-face event).
  await Promise.all([recordRecent("/tmp/a.md", "file"), recordRecent("\\tmp\\a.md", "file")]);
  assert.equal(calls.length, 1, "host + dock-face reports collapse into one POST");
  await recordRecent("/tmp/a.md", "folder");
  assert.equal(calls.length, 2, "a different kind is a distinct entry");
  assert.deepEqual(JSON.parse(calls[0].init.body), { path: "/tmp/a.md", kind: "file" });
});

test("clear resets the dedupe window so the next open is written", async () => {
  calls.length = 0;
  await recordRecent("/tmp/b.md", "file");
  await clearRecents();
  await recordRecent("/tmp/b.md", "file");
  assert.equal(calls.length, 3, "POST, DELETE, POST");
  assert.equal(calls[1].init.method, "DELETE");
});
