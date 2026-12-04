/**
 * Core consumer of the externalHistory service (plan E1/E3/E16).
 * Run: node --experimental-strip-types --test lib/external-cold-read.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const m = await import("./external-cold-read.ts");

function fakeRegistry(service) {
  const previous = globalThis.__piWebExt;
  globalThis.__piWebExt = {
    services: {
      list: () => [{ key: "session-manager.externalHistory" }],
      get: () => service,
    },
  };
  return () => { globalThis.__piWebExt = previous; };
}

test("id classification: composite external ids only (pi: aliases excluded)", () => {
  assert.equal(m.isExternalCompositeId("zcode:sess_1"), true);
  assert.equal(m.isExternalCompositeId("qodercn:abc"), true);
  assert.equal(m.isExternalCompositeId("pi:1234"), false);
  assert.equal(m.isExternalCompositeId("plain-uuid"), false);
});

test("env kill switch + per-agent exclusion", () => {
  const prevEnabled = process.env.PI_WEB_EXTERNAL_COLD_READ;
  const prevExclude = process.env.PI_WEB_EXTERNAL_COLD_READ_EXCLUDE;
  try {
    process.env.PI_WEB_EXTERNAL_COLD_READ = "0";
    assert.equal(m.externalColdReadEnabled("zcode"), false);
    process.env.PI_WEB_EXTERNAL_COLD_READ = "1";
    process.env.PI_WEB_EXTERNAL_COLD_READ_EXCLUDE = " zcode, claude ";
    assert.equal(m.externalColdReadEnabled("zcode"), false);
    assert.equal(m.externalColdReadEnabled("claude"), false);
    assert.equal(m.externalColdReadEnabled("qodercn"), true);
  } finally {
    if (prevEnabled === undefined) delete process.env.PI_WEB_EXTERNAL_COLD_READ;
    else process.env.PI_WEB_EXTERNAL_COLD_READ = prevEnabled;
    if (prevExclude === undefined) delete process.env.PI_WEB_EXTERNAL_COLD_READ_EXCLUDE;
    else process.env.PI_WEB_EXTERNAL_COLD_READ_EXCLUDE = prevExclude;
  }
});

test("read resolves first ref, forwards options, and is fail-silent", async () => {
  const seen = [];
  const restore = fakeRegistry({
    async read(ref, opts) {
      seen.push([ref, opts]);
      if (ref !== "zcode:sess_1") return null;
      return { messages: [{ role: "user", content: "hi" }], sourceEntryIds: ["1"] };
    },
  });
  try {
    const hit = await m.readExternalColdHistory(["uuid", "zcode:sess_1"], { deferMedia: true, force: true });
    assert.equal(hit.messages.length, 1);
    assert.deepEqual(hit.sourceEntryIds, ["1"]);
    assert.deepEqual(seen[0], ["uuid", { deferMedia: true, force: true }]);
    const miss = await m.readExternalColdHistory(["unknown:1"]);
    assert.equal(miss, null);
  } finally {
    restore();
  }
});

test("no service → null (caller falls back / shows empty cold page)", async () => {
  assert.equal(m.hasExternalHistoryService(), false);
  assert.equal(await m.readExternalColdHistory(["zcode:sess_1"]), null);
});
