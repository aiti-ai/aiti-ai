import test from "node:test";
import assert from "node:assert/strict";

const BASE = process.env.AITI_VIDEO_STUDIO_API || "http://127.0.0.1:30142/dev/api/extensions/aiti-video-studio";

async function reachable() {
  try { const r = await fetch(`${BASE}/projects`, { signal: AbortSignal.timeout(3000) }); return r.ok; } catch { return false; }
}
async function json(path, init) {
  const r = await fetch(`${BASE}${path}`, init);
  const d = await r.json().catch(() => ({}));
  assert.ok(r.ok && d.ok !== false, `${path}: HTTP ${r.status} ${d.error || ""}`);
  return d;
}

test("generation API creates candidates, lists them and picks one", { skip: !(await reachable()) ? `pi-web API not reachable: ${BASE}` : false, timeout: 60_000 }, async () => {
  const name = `gen-api-${Date.now()}`;
  const created = await json("/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, template: "blank" }) });
  const id = created.id;
  try {
    const exp = await json(`/projects/export?project=${encodeURIComponent(id)}`);
    const scene = exp.scene;
    scene.steps = [{ action: "ai-gen-image", id: "hero", prompt: "blue sky", count: 2, pick: "c2", durationMs: 800 }];
    await json("/scene", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: id, scene }) });
    const run = await json("/gen/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: id, id: "hero" }) });
    assert.equal(run.meta.candidates.length, 2);
    assert.equal(run.meta.pick, "c2");
    const list = await json(`/gen/candidates?project=${encodeURIComponent(id)}&id=hero`);
    assert.equal(list.meta.candidates.length, 2);
    const picked = await json("/gen/pick", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: id, id: "hero", candidate: "c1" }) });
    assert.equal(picked.pick, "c1");
    const after = await json(`/gen/candidates?project=${encodeURIComponent(id)}&id=hero`);
    assert.equal(after.meta.pick, "c1");
    assert.match(after.meta.file, /c1\.png$/);
  } finally {
    await fetch(`${BASE}/projects/delete`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: id }) }).catch(() => {});
  }
});

test("generation API: preflight, contact sheet, cancel and concurrency guard", { skip: !(await reachable()) ? `pi-web API not reachable: ${BASE}` : false, timeout: 120_000 }, async () => {
  const name = `gen-api2-${Date.now()}`;
  const created = await json("/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, template: "blank" }) });
  const id = created.id;
  try {
    const exp = await json(`/projects/export?project=${encodeURIComponent(id)}`);
    const scene = exp.scene;
    scene.steps = [
      { action: "ai-gen-image", id: "base", prompt: "base", count: 2, durationMs: 700 },
      { action: "ai-gen-image", id: "hero", prompt: "hero", count: 2, dependsOn: ["base"], durationMs: 700 },
    ];
    await json("/scene", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: id, scene }) });

    const before = await json(`/gen/preflight?project=${encodeURIComponent(id)}`);
    assert.equal(before.steps.length, 2);
    assert.equal(before.steps.every((r) => r.hasCandidates === false), true);

    // bad concurrency is rejected before anything runs
    const bad = await fetch(`${BASE}/gen/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: id, id: "hero", concurrency: "abc" }) });
    assert.equal(bad.status, 400);

    const run = await json("/gen/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: id, id: "hero", concurrency: 2 }) });
    assert.equal(run.meta.candidates.length, 2);
    const heroMeta = JSON.parse(JSON.stringify(run.meta));
    assert.equal(heroMeta.refs[0].from, "base");

    const after = await json(`/gen/preflight?project=${encodeURIComponent(id)}`);
    assert.equal(after.steps.every((r) => r.hasCandidates), true);

    const sheet = await json("/gen/contact-sheet", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: id, id: "hero" }) });
    assert.equal(sheet.ok, true);
    assert.match(String(sheet.file), /contact-sheet\.jpg$/);

    const status = await json(`/gen/candidates?project=${encodeURIComponent(id)}&id=hero`);
    assert.equal(status.status.hasCandidates, true);
    assert.equal(status.status.refsStale, false);

    // no running job → cancel reports 409 instead of throwing
    const cancel = await fetch(`${BASE}/gen/cancel`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: id }) });
    assert.equal(cancel.status, 409);
  } finally {
    await fetch(`${BASE}/projects/delete`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: id }) }).catch(() => {});
  }
});
