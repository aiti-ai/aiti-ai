// Tests for the npmmirror sync helper: URL shape, probe verdicts and the wait
// loop (fake fetch, no network, no clock).

import assert from "node:assert/strict";
import test from "node:test";
import { MIRROR, probeMirror, syncUrl, triggerSync, waitForMirror } from "./sync-npmmirror.mjs";

const spec = { raw: "@scope/pkg@1.2.3", name: "@scope/pkg", version: "1.2.3" };

function response(body, { ok = true, status = 200 } = {}) {
  return { ok, status, json: async () => body };
}

test("syncUrl targets the package's on-demand sync endpoint", () => {
  assert.equal(syncUrl("@scope/pkg"), "https://registry-direct.npmmirror.com/@scope/pkg/sync?publish=false&nodeps=true");
});

test("triggerSync reports the HTTP outcome", async () => {
  const ok = await triggerSync(async () => response({}, { status: 200 }), "@scope/pkg");
  assert.deepEqual(ok, { ok: true, status: 200 });
  const bad = await triggerSync(async () => response({}, { ok: false, status: 502 }), "@scope/pkg");
  assert.deepEqual(bad, { ok: false, status: 502 });
});

test("probeMirror only accepts the exact version", async () => {
  const fetchOk = async (url) => {
    assert.equal(url, `${MIRROR}/@scope/pkg/1.2.3`);
    return response({ version: "1.2.3" });
  };
  assert.equal((await probeMirror(fetchOk, spec)).ok, true);
  assert.equal((await probeMirror(async () => response({ version: "1.2.2" }), spec)).ok, false);
  assert.equal((await probeMirror(async () => response({}, { ok: false, status: 404 }), spec)).ok, false);
  assert.equal((await probeMirror(async () => { throw new Error("offline"); }, spec)).ok, false);
  assert.equal((await probeMirror(fetchOk, { ...spec, version: "" })).ok, false);
});

test("waitForMirror retries until the mirror serves the version", async () => {
  let probes = 0;
  const fetchImpl = async (url, init) => {
    if (init?.method === "PUT") return response({});
    probes += 1;
    return probes < 3 ? response({}, { ok: false, status: 404 }) : response({ version: "1.2.3" });
  };
  const result = await waitForMirror([spec], { fetch: fetchImpl, sleep: async () => {}, log: () => {} });
  assert.equal(result.ok, true);
  assert.equal(probes, 3);
});

test("waitForMirror gives up at the deadline", async () => {
  const fetchImpl = async (url, init) => (init?.method === "PUT" ? response({}) : response({}, { ok: false, status: 404 }));
  let clock = 0;
  const result = await waitForMirror([spec], {
    fetch: fetchImpl,
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    timeoutSec: 1,
    log: () => {},
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.pending, ["@scope/pkg@1.2.3"]);
});
