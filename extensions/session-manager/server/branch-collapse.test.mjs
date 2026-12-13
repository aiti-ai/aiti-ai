/**
 * session-manager branch-collapse storage + endpoint tests.
 * Run: node --experimental-strip-types --test extensions/session-manager/server/branch-collapse.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const { api } = await import("./api.ts");
const { readBranchCollapseData, writeBranchCollapseData, updateBranchCollapseData, normalizeBranchCollapseData, MAX_BRANCH_COLLAPSE_IDS } = await import("./branch-collapse-store.ts");

function cfgOf() {
  return mkdtempSync(join(tmpdir(), "sm-branch-collapse-"));
}

function makeCtx(configDir, path = ["branch-collapse"]) {
  return { configDir, path, searchParams: new URLSearchParams(), core: {} };
}

function req(method, body) {
  return new Request("http://x/", {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test("normalize drops malformed entries and reads nothing from garbage", () => {
  assert.deepEqual(normalizeBranchCollapseData(null), null);
  assert.deepEqual(normalizeBranchCollapseData("x"), null);
  assert.deepEqual(normalizeBranchCollapseData({ collapsed: { a: 1, bad: "yes", "": 1, "ok-id_2.3": 1 } }).collapsed, { a: 1, "ok-id_2.3": 1 });
  assert.deepEqual(normalizeBranchCollapseData({ collapsed: [] }), null);
  assert.deepEqual(normalizeBranchCollapseData({}), null, "no collapsed field → null (read falls back to empty)");
});

test("read missing/malformed file as empty; store round-trips through the JSON file", () => {
  const dir = cfgOf();
  try {
    assert.deepEqual(readBranchCollapseData(dir).collapsed, {}, "missing file → empty");
    writeBranchCollapseData(dir, { version: 1, collapsed: { "id-1": 1, "id-2": 1 } });
    assert.deepEqual(readBranchCollapseData(dir).collapsed, { "id-1": 1, "id-2": 1 });
    const onDisk = JSON.parse(readFileSync(join(dir, "session-branch-collapse.json"), "utf8"));
    assert.deepEqual(onDisk, { version: 1, collapsed: { "id-1": 1, "id-2": 1 } });

    writeBranchCollapseData(dir, { version: 1, collapsed: {} });
    writeFileSync(join(dir, "session-branch-collapse.json"), "not json");
    assert.deepEqual(readBranchCollapseData(dir).collapsed, {}, "malformed file → empty (never throws)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("updateBranchCollapseData merges and unfolds; cap keeps stored ids working", () => {
  const dir = cfgOf();
  try {
    updateBranchCollapseData(dir, ["a", "b"], true);
    assert.deepEqual(readBranchCollapseData(dir).collapsed, { a: 1, b: 1 });
    updateBranchCollapseData(dir, ["b"], false);
    assert.deepEqual(readBranchCollapseData(dir).collapsed, { a: 1 });
    updateBranchCollapseData(dir, ["b"], false); // unfolding an absent id changes nothing
    assert.deepEqual(readBranchCollapseData(dir).collapsed, { a: 1 });

    const many = Array.from({ length: MAX_BRANCH_COLLAPSE_IDS }, (_, i) => `id-${i}`);
    writeBranchCollapseData(dir, { version: 1, collapsed: Object.fromEntries(many.map((id) => [id, 1])) });
    updateBranchCollapseData(dir, ["overflow"], true);
    const data = readBranchCollapseData(dir);
    assert.equal(Object.keys(data.collapsed).length, MAX_BRANCH_COLLAPSE_IDS, "over-cap new ids are skipped, no push-out");
    assert.equal(data.collapsed["overflow"], undefined);
    updateBranchCollapseData(dir, ["id-0"], false); // existing ids still toggle at the cap
    assert.equal(readBranchCollapseData(dir).collapsed["id-0"], undefined);
    assert.equal(readBranchCollapseData(dir).collapsed["id-1"], 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("endpoint: GET empty → POST folds → GET returns ids → POST unfold → GET empty", async () => {
  const dir = cfgOf();
  try {
    const ctx = makeCtx(dir);
    const empty = await api(req("GET"), ctx);
    assert.equal(empty.status, 200);
    assert.deepEqual(await empty.json(), { collapsed: [] });

    const fold = await api(req("POST", { ids: ["f561df94-71b9-4604-b3c5-fda8182cfbb3", "not a valid id!"], collapsed: true }), ctx);
    assert.equal(fold.status, 200);
    const folded = await fold.json();
    assert.deepEqual(folded.collapsed, ["f561df94-71b9-4604-b3c5-fda8182cfbb3"], "invalid ids are skipped");

    const get = await api(req("GET"), ctx);
    assert.deepEqual((await get.json()).collapsed, ["f561df94-71b9-4604-b3c5-fda8182cfbb3"]);

    const bad = await api(req("POST", { ids: ["x"] }), ctx);
    assert.equal(bad.status, 400, "collapsed flag required");
    const bad2 = await api(req("POST", { collapsed: true }), ctx);
    assert.equal(bad2.status, 400, "ids required");

    const unfold = await api(req("POST", { ids: ["f561df94-71b9-4604-b3c5-fda8182cfbb3"], collapsed: false }), ctx);
    assert.deepEqual((await unfold.json()).collapsed, []);
    assert.deepEqual((await (await api(req("GET"), ctx)).json()).collapsed, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
