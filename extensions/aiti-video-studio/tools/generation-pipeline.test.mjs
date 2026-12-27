import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import {
  materializeGeneratedSteps, evaluateGeneratedStep, generatedStepsStatus, buildContactSheet,
} from "../server/generation.ts";
import { validateScene } from "../server/scene.ts";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function scene(steps, generation = {}) {
  return {
    name: "gen-pipeline",
    surface: "browser",
    target: { url: "http://127.0.0.1/", viewport: { width: 640, height: 360 } },
    capture: { mode: "jpeg-stitch", fps: 10 },
    generation,
    steps,
  };
}

/** OpenAI-compatible fixture that tracks concurrency and per-prompt timing. */
function imageServer({ delayMs = 120, failPrompts = [] } = {}) {
  const calls = [];
  const state = { inFlight: 0, maxInFlight: 0 };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", async () => {
      let parsed = {};
      try { parsed = JSON.parse(body); } catch { /* fixture body */ }
      const prompt = String(parsed?.prompt || "");
      const row = { prompt, start: Date.now(), end: 0 };
      calls.push(row);
      state.inFlight += 1;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      await new Promise((r) => setTimeout(r, delayMs));
      state.inFlight -= 1;
      row.end = Date.now();
      if (failPrompts.includes(prompt)) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "fixture failure" } }));
        return;
      }
      const n = Math.max(1, Number(parsed?.n) || 1);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: Array.from({ length: n }, () => ({ b64_json: PNG })) }));
    });
  });
  return { server, calls, state };
}

async function withServer(fixture, fn) {
  await new Promise((r) => fixture.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${fixture.server.address().port}/v1`;
  try { return await fn(base); } finally { fixture.server.close(); }
}

function envKey() {
  process.env.VS_PIPELINE_TEST_KEY = "test-key";
  return "VS_PIPELINE_TEST_KEY";
}

test("generation.concurrency runs independent steps in parallel with a cap", { timeout: 60_000 }, async () => {
  const fixture = imageServer({ delayMs: 150 });
  await withServer(fixture, async (base) => {
    const dir = mkdtempSync(join(tmpdir(), "vs-gen-par-"));
    const key = envKey();
    const s = scene([
      { action: "ai-gen-image", id: "a", prompt: "a", durationMs: 500 },
      { action: "ai-gen-image", id: "b", prompt: "b", durationMs: 500 },
      { action: "ai-gen-image", id: "c", prompt: "c", durationMs: 500 },
    ], { provider: "openai", baseUrl: base, model: "fixture", apiKeyEnv: key, concurrency: 3 });
    const started = Date.now();
    await materializeGeneratedSteps(s, dir);
    const elapsed = Date.now() - started;
    assert.equal(fixture.calls.length, 3);
    assert.equal(fixture.state.maxInFlight, 3);
    assert.ok(elapsed < 400, `expected parallel (<400ms), got ${elapsed}ms`);
  });
});

test("layered dependencies wait for upstream generation (barrier)", { timeout: 60_000 }, async () => {
  const fixture = imageServer({ delayMs: 120 });
  await withServer(fixture, async (base) => {
    const dir = mkdtempSync(join(tmpdir(), "vs-gen-layers-"));
    const key = envKey();
    const s = scene([
      { action: "ai-gen-image", id: "base", prompt: "base", durationMs: 500 },
      { action: "ai-gen-image", id: "hero", prompt: "hero", refs: [{ from: "base" }], durationMs: 500 },
    ], { provider: "openai", baseUrl: base, model: "fixture", apiKeyEnv: key, concurrency: 4 });
    await materializeGeneratedSteps(s, dir);
    const baseCall = fixture.calls.find((c) => c.prompt === "base");
    const heroCall = fixture.calls.find((c) => c.prompt === "hero");
    assert.ok(baseCall && heroCall);
    assert.ok(heroCall.start >= baseCall.end, `hero started at ${heroCall.start}, base ended at ${baseCall.end}`);
    assert.equal(fixture.state.maxInFlight, 1, "dependent layers must not overlap");
  });
});

test("a failed step does not cancel its independents; dependents are blocked", { timeout: 60_000 }, async () => {
  const fixture = imageServer({ delayMs: 40, failPrompts: ["boom"] });
  await withServer(fixture, async (base) => {
    const dir = mkdtempSync(join(tmpdir(), "vs-gen-fail-"));
    const key = envKey();
    const s = scene([
      { action: "ai-gen-image", id: "bad", prompt: "boom", durationMs: 500 },
      { action: "ai-gen-image", id: "good", prompt: "ok", durationMs: 500 },
      { action: "ai-gen-image", id: "needs-bad", prompt: "downstream", refs: [{ from: "bad" }], durationMs: 500 },
    ], { provider: "openai", baseUrl: base, model: "fixture", apiKeyEnv: key, concurrency: 2 });
    await assert.rejects(() => materializeGeneratedSteps(s, dir), /bad|fixture failure|HTTP 500/);
    assert.ok(existsSync(join(dir, "assets/gen/good/meta.json")), "independent step still generated");
    assert.equal(existsSync(join(dir, "assets/gen/needs-bad/meta.json")), false, "dependent of a failed step stays blocked");
  });
});

test("generation budget rejects oversized batches with an actionable error", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-budget-"));
  const s = scene([
    { action: "ai-gen-image", id: "a", prompt: "a", count: 4, durationMs: 400 },
    { action: "ai-gen-image", id: "b", prompt: "b", count: 4, durationMs: 400 },
  ], { provider: "mock", maxNewCandidates: 6 });
  await assert.rejects(() => materializeGeneratedSteps(s, dir), /generation budget: 6 new candidates/);
});

test("cancellation aborts before any provider call", { timeout: 60_000 }, async () => {
  const fixture = imageServer({ delayMs: 10 });
  await withServer(fixture, async (base) => {
    const dir = mkdtempSync(join(tmpdir(), "vs-gen-cancel-"));
    const key = envKey();
    const s = scene([{ action: "ai-gen-image", id: "a", prompt: "a", durationMs: 400 }],
      { provider: "openai", baseUrl: base, model: "fixture", apiKeyEnv: key });
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(() => materializeGeneratedSteps(s, dir, { signal: ac.signal }), /generation cancelled/);
    assert.equal(fixture.calls.length, 0);
  });
});

test("dependsOn between ai-gen steps is upgraded to a reference image", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-depends-"));
  const s = scene([
    { action: "ai-gen-image", id: "base", prompt: "base", count: 2, pick: "c2", durationMs: 400 },
    { action: "ai-gen-image", id: "hero", prompt: "hero", dependsOn: ["base"], durationMs: 400 },
  ], { provider: "mock" });
  const v = validateScene(s);
  assert.equal(v.ok, true, v.errors.join("\n"));
  await materializeGeneratedSteps(s, dir);
  const meta = JSON.parse(readFileSync(join(dir, "assets/gen/hero/meta.json"), "utf8"));
  assert.equal(meta.refs.length, 1);
  assert.equal(meta.refs[0].from, "base");
  assert.match(meta.refs[0].file, /base\/c2\.png$/);
  assert.match(meta.refs[0].sha256, /^[a-f0-9]{64}$/);
});

test("evaluateGeneratedStep flags stale prompts and refsStale upstream picks", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-stale-"));
  const build = (heroPrompt, basePick) => scene([
    { action: "ai-gen-image", id: "base", prompt: "base", count: 2, pick: basePick, durationMs: 400 },
    { action: "ai-gen-image", id: "hero", prompt: heroPrompt, refs: [{ from: "base" }], durationMs: 400 },
  ], { provider: "mock" });
  await materializeGeneratedSteps(build("hero", "c1"), dir);
  const fresh = generatedStepsStatus(dir, build("hero", "c1"));
  const heroFresh = fresh.find((r) => r.id === "hero");
  assert.equal(heroFresh.stale, false);
  assert.equal(heroFresh.refsStale, false);

  const staleRows = generatedStepsStatus(dir, build("hero v2", "c1"));
  const heroStale = staleRows.find((r) => r.id === "hero");
  assert.equal(heroStale.stale, true);
  assert.match(heroStale.warnings.join("\n"), /prompt changed/);

  // simulate /gen/pick on the upstream without regenerating anything
  const baseMetaPath = join(dir, "assets/gen/base/meta.json");
  const baseMeta = JSON.parse(readFileSync(baseMetaPath, "utf8"));
  baseMeta.pick = "c2";
  baseMeta.file = baseMeta.candidates[1];
  writeFileSync(baseMetaPath, JSON.stringify(baseMeta, null, 2));
  const refsRows = generatedStepsStatus(dir, build("hero", "c2"));
  const heroRefsStale = refsRows.find((r) => r.id === "hero");
  assert.equal(heroRefsStale.refsStale, true);
  assert.equal(heroRefsStale.refsChanged[0].from, "base");
  assert.match(heroRefsStale.warnings.join("\n"), /refsStale/);
});

test("contact sheet tiles candidates into one decodable jpeg", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-sheet-"));
  const s = scene([{ action: "ai-gen-image", id: "hero", prompt: "sheet", count: 3, durationMs: 400 }], { provider: "mock" });
  await materializeGeneratedSteps(s, dir);
  const out = await buildContactSheet(dir, s, "hero", { thumbWidth: 200, columns: 3 });
  assert.equal(out.ok, true, out.error);
  assert.equal(out.count, 3);
  const abs = join(dir, out.file);
  assert.ok(existsSync(abs));
  const size = statSync(abs).size;
  assert.ok(size > 1_000, `contact sheet too small: ${size}B`);
  const head = readFileSync(abs).subarray(0, 2);
  assert.equal(head[0], 0xff);
  assert.equal(head[1], 0xd8, "jpeg SOI marker");
});

test("recoverPendingVideoTasks queries each pending task once (no polling)", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-recover-"));
  const mp4 = Buffer.from("00000018667479706d703432", "hex"); // ftyp box header is enough for the fixture
  let statusCalls = 0;
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/async-result/")) {
      statusCalls += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ task_status: "SUCCESS", video_result: [{ url: `http://127.0.0.1:${server.address().port}/video.mp4` }] }));
      return;
    }
    res.writeHead(200, { "content-type": "video/mp4" });
    res.end(mp4);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const key = envKey();
  const s = scene([{ action: "ai-gen-video", id: "clip", prompt: "p", durationMs: 500 }],
    { provider: "zhipu", baseUrl: base, model: "cogvideox-flash", apiKeyEnv: key });
  mkdirSync(join(dir, "assets/gen/clip"), { recursive: true });
  writeFileSync(join(dir, "assets/gen/clip/meta.json"), JSON.stringify({ id: "clip", prompt: "p", kind: "video", provider: "zhipu", taskId: "task-1", status: "PROCESSING", candidates: [], file: null, mock: false }, null, 2));
  try {
    const { recoverPendingVideoTasks } = await import("../server/generation.ts");
    const r = await recoverPendingVideoTasks(dir, s, {});
    assert.deepEqual(r, { checked: 1, updated: 1 });
    assert.equal(statusCalls, 1);
    const meta = JSON.parse(readFileSync(join(dir, "assets/gen/clip/meta.json"), "utf8"));
    assert.equal(meta.status, "SUCCESS");
    assert.ok(existsSync(join(dir, meta.file)));
  } finally {
    server.close();
  }
});

test("generated meta records wall time and candidate count (local accounting)", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-accounting-"));
  const s = scene([{ action: "ai-gen-image", id: "hero", prompt: "accounting", count: 2, durationMs: 400 }], { provider: "mock" });
  const events = [];
  await materializeGeneratedSteps(s, dir, { onProgress: (ev) => events.push(ev) });
  const meta = JSON.parse(readFileSync(join(dir, "assets/gen/hero/meta.json"), "utf8"));
  assert.equal(meta.candidateCount, 2);
  assert.ok(meta.lastRunMs > 0, "lastRunMs recorded");
  assert.ok(meta.updatedAt > 0, "updatedAt recorded");
  const status = evaluateGeneratedStep(dir, s, s.steps[0]);
  assert.equal(status.lastRunMs, meta.lastRunMs);
  assert.ok(status.updatedAt > 0);
  assert.equal(events.filter((e) => e.kind === "step-done").length, 1);
});
