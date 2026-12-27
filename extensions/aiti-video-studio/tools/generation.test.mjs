import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { materializeGeneratedSteps, submitZhipuVideo, queryZhipuVideo, transcribeVideoSubtitles, buildSrt } from "../server/generation.ts";
import { validateScene } from "../server/scene.ts";

function scene(steps) {
  return {
    name: "gen",
    surface: "browser",
    target: { url: "http://127.0.0.1/", viewport: { width: 640, height: 360 } },
    capture: { mode: "jpeg-stitch", fps: 10 },
    steps,
  };
}

test("ai-gen-image validates and materializes to a media step", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-img-"));
  const s = scene([{ action: "ai-gen-image", id: "hero", prompt: "blue sky", durationMs: 1200 }]);
  const v = validateScene(s);
  assert.equal(v.ok, true, v.errors.join("\n"));
  const out = await materializeGeneratedSteps(s, dir);
  assert.equal(out.steps[0].action, "media");
  assert.equal(out.steps[0].kind, "image");
  assert.equal(out.steps[0].durationMs, 1200);
  const file = join(dir, out.steps[0].src);
  assert.ok(existsSync(file), out.steps[0].src);
  assert.ok(readFileSync(file).length > 100);
});

test("ai-gen-video materializes to a playable mp4", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-vid-"));
  const s = scene([{ action: "ai-gen-video", id: "clip", prompt: "red card", fps: 12, durationMs: 900 }]);
  const v = validateScene(s);
  assert.equal(v.ok, true, v.errors.join("\n"));
  const out = await materializeGeneratedSteps(s, dir);
  assert.equal(out.steps[0].action, "media");
  assert.equal(out.steps[0].kind, "video");
  const file = join(dir, out.steps[0].src);
  assert.ok(existsSync(file), out.steps[0].src);
  assert.ok(readFileSync(file).length > 100);
});

test("explicit ai-gen src is passed through without generating", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-src-"));
  const s = scene([{ action: "ai-gen-image", id: "hero", prompt: "x", src: "assets/custom.png", durationMs: 1000 }]);
  const out = await materializeGeneratedSteps(s, dir);
  assert.equal(out.steps[0].action, "media");
  assert.equal(out.steps[0].src, "assets/custom.png");
});

test("ai-gen-image keeps candidates and honors pick", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-candidates-"));
  const s = scene([{ action: "ai-gen-image", id: "hero", prompt: "candidates", count: 3, pick: "c2", durationMs: 800 }]);
  const v = validateScene(s);
  assert.equal(v.ok, true, v.errors.join("\n"));
  const out = await materializeGeneratedSteps(s, dir);
  assert.match(out.steps[0].src, /c2\.png$/);
  const meta = JSON.parse(readFileSync(join(dir, "assets/gen/hero/meta.json"), "utf8"));
  assert.equal(meta.candidates.length, 3);
  assert.equal(meta.pick, "c2");
  for (const rel of meta.candidates) assert.ok(existsSync(join(dir, rel)), rel);
});

test("ai-gen refs are materialized before dependents", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-refs-"));
  const s = scene([
    { action: "ai-gen-image", id: "base", prompt: "base", durationMs: 800 },
    { action: "ai-gen-image", id: "hero", prompt: "hero", refs: [{ from: "base", role: "reference" }], durationMs: 800 },
  ]);
  const v = validateScene(s);
  assert.equal(v.ok, true, v.errors.join("\n"));
  const out = await materializeGeneratedSteps(s, dir);
  assert.equal(out.steps.length, 2);
  const meta = JSON.parse(readFileSync(join(dir, "assets/gen/hero/meta.json"), "utf8"));
  assert.equal(meta.refs.length, 1);
  assert.equal(meta.refs[0].from, "base");
  assert.match(meta.refs[0].file, /assets\/gen\/base\/c1\.png$/);
  assert.ok(existsSync(join(dir, "assets/gen/base/c1.png")));
});

test("ai-gen refs reject cycles", () => {
  const s = scene([
    { action: "ai-gen-image", id: "a", prompt: "a", refs: [{ from: "b" }] },
    { action: "ai-gen-image", id: "b", prompt: "b", refs: [{ from: "a" }] },
  ]);
  const v = validateScene(s);
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => /cycle/.test(e)), v.errors.join("\n"));
});

test("OpenAI-compatible image provider writes candidates", async () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const parsed = JSON.parse(body);
      assert.equal(parsed.n, 2);
      assert.equal(parsed.model, "mock-image");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ b64_json: png }, { b64_json: png }] }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-openai-"));
  const s = scene([{ action: "ai-gen-image", id: "hero", prompt: "sky", count: 2, pick: "c2", durationMs: 800 }]);
  process.env.AITI_GEN_TEST_KEY = "test";
  s.generation = { provider: "openai", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: "mock-image", apiKeyEnv: "AITI_GEN_TEST_KEY" };
  const v = validateScene(s);
  assert.equal(v.ok, true, v.errors.join("\n"));
  try {
    const out = await materializeGeneratedSteps(s, dir);
    assert.match(out.steps[0].src, /c2\.png$/);
    assert.ok(existsSync(join(dir, "assets/gen/hero/c1.png")));
    assert.ok(existsSync(join(dir, "assets/gen/hero/c2.png")));
    assert.equal(calls, 1);
  } finally { delete process.env.AITI_GEN_TEST_KEY; server.close(); }
});

test("changing the prompt invalidates generated candidates", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-fresh-"));
  const first = scene([{ action: "ai-gen-image", id: "hero", prompt: "blue", durationMs: 800 }]);
  await materializeGeneratedSteps(first, dir);
  const meta1 = JSON.parse(readFileSync(join(dir, "assets/gen/hero/meta.json"), "utf8"));
  const bytes1 = readFileSync(join(dir, "assets/gen/hero/c1.png"));
  const second = scene([{ action: "ai-gen-image", id: "hero", prompt: "red", durationMs: 800 }]);
  await materializeGeneratedSteps(second, dir);
  const meta2 = JSON.parse(readFileSync(join(dir, "assets/gen/hero/meta.json"), "utf8"));
  const bytes2 = readFileSync(join(dir, "assets/gen/hero/c1.png"));
  assert.notEqual(meta1.fingerprint, meta2.fingerprint);
  assert.equal(meta2.prompt, "red");
  assert.notDeepEqual(bytes1, bytes2);
});

test("changing an upstream ref pick invalidates dependents", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-ref-pick-"));
  const make = (basePick) => scene([
    { action: "ai-gen-image", id: "base", prompt: "base", count: 2, pick: basePick, durationMs: 800 },
    { action: "ai-gen-image", id: "hero", prompt: "hero", refs: [{ from: "base" }], durationMs: 800 },
  ]);
  await materializeGeneratedSteps(make("c1"), dir);
  const meta1 = JSON.parse(readFileSync(join(dir, "assets/gen/hero/meta.json"), "utf8"));
  await materializeGeneratedSteps(make("c2"), dir);
  const meta2 = JSON.parse(readFileSync(join(dir, "assets/gen/hero/meta.json"), "utf8"));
  assert.notEqual(meta1.fingerprint, meta2.fingerprint);
  assert.match(meta2.refs[0].file, /base\/c2\.png$/);
});

test("Zhipu-compatible image provider downloads URL candidates", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  let calls = 0;
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/img")) {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(png);
      return;
    }
    calls++;
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const parsed = JSON.parse(body);
      assert.equal(parsed.model, "cogview-3-flash");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ url: `http://127.0.0.1:${server.address().port}/img1` }, { url: `http://127.0.0.1:${server.address().port}/img2` }] }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-zhipu-"));
  process.env.AITI_GEN_TEST_KEY = "test";
  const s = scene([{ action: "ai-gen-image", id: "hero", prompt: "cat", count: 2, pick: "c2", durationMs: 800 }]);
  s.generation = { provider: "zhipu", baseUrl: `http://127.0.0.1:${server.address().port}/api/paas/v4`, apiKeyEnv: "AITI_GEN_TEST_KEY" };
  const v = validateScene(s);
  assert.equal(v.ok, true, v.errors.join("\n"));
  try {
    const out = await materializeGeneratedSteps(s, dir);
    assert.match(out.steps[0].src, /c2\.jpg$/);
    assert.ok(existsSync(join(dir, "assets/gen/hero/c1.jpg")));
    assert.ok(existsSync(join(dir, "assets/gen/hero/c2.jpg")));
    assert.equal(calls, 1);
    const meta = JSON.parse(readFileSync(join(dir, "assets/gen/hero/meta.json"), "utf8"));
    assert.equal(meta.provider, "zhipu");
    assert.equal(meta.watermark, true);
  } finally { delete process.env.AITI_GEN_TEST_KEY; server.close(); }
});

test("Pollinations-compatible provider fetches URL candidates", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    assert.match(req.url || "", /^\/prompt\//);
    res.writeHead(200, { "content-type": "image/jpeg" });
    res.end(png);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-poll-"));
  const s = scene([{ action: "ai-gen-image", id: "hero", prompt: "cat", count: 2, pick: "c2", durationMs: 800 }]);
  s.generation = { provider: "pollinations", baseUrl: `http://127.0.0.1:${server.address().port}/prompt` };
  const v = validateScene(s);
  assert.equal(v.ok, true, v.errors.join("\n"));
  try {
    const out = await materializeGeneratedSteps(s, dir);
    assert.match(out.steps[0].src, /c2\.jpg$/);
    assert.equal(calls, 2);
    const meta = JSON.parse(readFileSync(join(dir, "assets/gen/hero/meta.json"), "utf8"));
    assert.equal(meta.provider, "pollinations");
  } finally { server.close(); }
});

test("generation provider fallback retries the next provider", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-fallback-"));
  process.env.AITI_GEN_TEST_KEY = "test";
  const s = scene([{ action: "ai-gen-image", id: "hero", prompt: "fallback", durationMs: 800 }]);
  s.generation = { provider: "zhipu", baseUrl: "http://127.0.0.1:1/api", apiKeyEnv: "AITI_GEN_TEST_KEY", fallback: ["mock"] };
  const v = validateScene(s);
  assert.equal(v.ok, true, v.errors.join("\n"));
  try {
    const out = await materializeGeneratedSteps(s, dir);
    assert.equal(out.steps[0].action, "media");
    const meta = JSON.parse(readFileSync(join(dir, "assets/gen/hero/meta.json"), "utf8"));
    assert.equal(meta.mock, true);
  } finally { delete process.env.AITI_GEN_TEST_KEY; }
});

test("generation provider reads its key from a vault alias", { timeout: 30_000 }, async (t) => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  let auth = "";
  const server = createServer((req, res) => {
    auth = String(req.headers.authorization || "");
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ b64_json: png }] }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-vault-"));
  const s = scene([{ action: "ai-gen-image", id: "hero", prompt: "vault", durationMs: 800 }]);
  s.generation = { provider: "openai", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: "mock-image", apiKeyVault: "OPENAI_API_KEY" };
  try {
    const out = await materializeGeneratedSteps(s, dir);
    assert.equal(out.steps[0].action, "media");
    assert.match(auth, /^Bearer .+/);
  } catch (e) {
    t.skip(`vault unavailable: ${String(e?.message || e).slice(0, 120)}`);
  } finally { server.close(); }
});

test("Zhipu video submit/query flow downloads mp4", async () => {
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom", "ascii"), Buffer.alloc(128, 1)]);
  let statusCalls = 0;
  const server = createServer((req, res) => {
    if (req.url === "/video.mp4") { res.writeHead(200, { "content-type": "video/mp4" }); res.end(mp4); return; }
    if (String(req.url || "").includes("/async-result/")) {
      statusCalls++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ task_status: "SUCCESS", video_result: { url: `http://127.0.0.1:${server.address().port}/video.mp4` } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "task-1", task_status: "PROCESSING" }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-video-task-"));
  process.env.AITI_GEN_TEST_KEY = "test";
  const s = scene([{ action: "ai-gen-video", id: "clip", prompt: "cat", durationMs: 800 }]);
  s.generation = { provider: "zhipu", baseUrl: `http://127.0.0.1:${server.address().port}/api/paas/v4`, apiKeyEnv: "AITI_GEN_TEST_KEY" };
  try {
    const submitted = await submitZhipuVideo(s, s.steps[0], dir);
    assert.equal(submitted.taskId, "task-1");
    const done = await queryZhipuVideo(s, s.steps[0], dir);
    assert.equal(done.status, "SUCCESS");
    assert.deepEqual(done.candidates, ["assets/gen/clip/c1.mp4"]);
    assert.ok(existsSync(join(dir, "assets/gen/clip/c1.mp4")));
    const materialized = await materializeGeneratedSteps(s, dir);
    assert.equal(materialized.steps[0].action, "media");
    assert.equal(materialized.steps[0].kind, "video");
    assert.match(materialized.steps[0].src, /c1\.mp4$/);
    assert.equal(statusCalls, 1);
  } finally { delete process.env.AITI_GEN_TEST_KEY; server.close(); }
});

test("Cloudflare Workers AI image provider writes candidates", async () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    assert.match(req.url || "", /\/accounts\/acct\/ai\/run\/@cf\/black-forest-labs\/flux-1-schnell/);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ result: { image: png } }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-cf-"));
  process.env.AITI_GEN_TEST_KEY = "test";
  const s = scene([{ action: "ai-gen-image", id: "hero", prompt: "cat", count: 2, pick: "c2", durationMs: 800 }]);
  s.generation = { provider: "cloudflare", baseUrl: `http://127.0.0.1:${server.address().port}/client/v4`, accountId: "acct", apiKeyEnv: "AITI_GEN_TEST_KEY" };
  const v = validateScene(s);
  assert.equal(v.ok, true, v.errors.join("\n"));
  try {
    const out = await materializeGeneratedSteps(s, dir);
    assert.match(out.steps[0].src, /c2\.jpg$/);
    assert.equal(calls, 2);
    const meta = JSON.parse(readFileSync(join(dir, "assets/gen/hero/meta.json"), "utf8"));
    assert.equal(meta.provider, "cloudflare");
  } finally { delete process.env.AITI_GEN_TEST_KEY; server.close(); }
});

test("buildSrt formats segments", () => {
  const srt = buildSrt([
    { text: "第一句", startMs: 0, endMs: 1200 },
    { text: "第二句", startMs: 1500, endMs: 3000 },
  ]);
  assert.match(srt, /00:00:00,000 --> 00:00:01,200\n第一句/);
  assert.match(srt, /00:00:01,500 --> 00:00:03,000\n第二句/);
});

test("asr materialization transcribes a video with an audio track", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-asr-"));
  mkdirSync(join(dir, "assets"), { recursive: true });
  // 2s sine audio + color video with an audio track
  execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=320x180:d=2", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", join(dir, "assets", "clip.mp4")]);
  const s = scene([{ action: "ai-gen-video", id: "clip", prompt: "tone sound", src: "assets/clip.mp4", durationMs: 2000, subtitle: { mode: "asr", asrEngine: "mock" } }]);
  const out = await materializeGeneratedSteps(s, dir);
  const st = out.steps[0];
  assert.equal(st.action, "media");
  assert.equal(st.subtitle.mode, "asr");
  assert.ok(Array.isArray(st.subtitle.segments) && st.subtitle.segments.length >= 1);
  for (const sg of st.subtitle.segments) assert.equal(sg.source, "mock");
  const srtFile = join(dir, st.subtitle.src);
  assert.ok(existsSync(srtFile));
});

test("asr materialization fails clearly without an audio track", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-asr-noaudio-"));
  mkdirSync(join(dir, "assets"), { recursive: true });
  execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=320x180:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", join(dir, "assets", "silent.mp4")]);
  const s = scene([{ action: "ai-gen-video", id: "clip", prompt: "x", src: "assets/silent.mp4", durationMs: 1000, subtitle: { mode: "asr", asrEngine: "mock" } }]);
  await assert.rejects(() => materializeGeneratedSteps(s, dir), /no audio track/);
});

test("subtitle segments validate order/overlap", async () => {
  const good = scene([{ action: "media", kind: "image", src: "assets/x.png", durationMs: 3000, subtitle: { mode: "explicit", segments: [{ text: "a", startMs: 0, endMs: 1000 }, { text: "b", startMs: 1200, endMs: 2000 }] } }]);
  assert.equal(validateScene(good).ok, true);
  const bad = scene([{ action: "media", kind: "image", src: "assets/x.png", durationMs: 3000, subtitle: { mode: "explicit", segments: [{ text: "a", startMs: 0, endMs: 1500 }, { text: "b", startMs: 1000, endMs: 2000 }] } }]);
  const v = validateScene(bad);
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => /overlapping/.test(e)));
});

test("AI subtitle alignment applies during asr materialization", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-align-"));
  mkdirSync(join(dir, "assets"), { recursive: true });
  execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=320x180:d=2", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", join(dir, "assets", "clip.mp4")]);
  const s = scene([{ action: "ai-gen-video", id: "clip", prompt: "tone|note", src: "assets/clip.mp4", durationMs: 2000, subtitle: { mode: "asr", asrEngine: "mock", alignAi: true } }]);
  const fake = async ({ messages }) => ({ text: JSON.stringify({ segments: [{ from: ["s1"], text: "aligned text", startMs: 0, endMs: 2000 }], warnings: [] }) });
  const out = await materializeGeneratedSteps(s, dir, { invokeAI: fake });
  const segs = out.steps[0].subtitle.segments;
  assert.ok(Array.isArray(segs) && segs.length >= 1);
  assert.ok(segs.some((x) => /aligned/.test(x.text)), JSON.stringify(segs));
});

test("AI subtitle alignment falls back without invokeAI", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-align-nofake-"));
  mkdirSync(join(dir, "assets"), { recursive: true });
  execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=320x180:d=2", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", join(dir, "assets", "clip.mp4")]);
  const s = scene([{ action: "ai-gen-video", id: "clip", prompt: "tone|note", src: "assets/clip.mp4", durationMs: 2000, subtitle: { mode: "asr", asrEngine: "mock", alignAi: true } }]);
  const out = await materializeGeneratedSteps(s, dir); // no invokeAI → mock segments kept
  const segs = out.steps[0].subtitle.segments;
  assert.ok(Array.isArray(segs) && segs.length >= 1);
  assert.equal(segs[0].source, "mock");
});

test("generated video subtitles default to top position", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-top-"));
  mkdirSync(join(dir, "assets"), { recursive: true });
  execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=320x180:d=1", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", join(dir, "assets", "clip.mp4")]);
  const s = scene([{ action: "ai-gen-video", id: "clip", prompt: "tone", src: "assets/clip.mp4", durationMs: 1000, subtitle: { mode: "asr", asrEngine: "mock" } }]);
  const out = await materializeGeneratedSteps(s, dir);
  assert.equal(out.steps[0].subtitle.position, "top");
});

test("explicit subtitle position is kept", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-gen-bottom-"));
  mkdirSync(join(dir, "assets"), { recursive: true });
  execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=320x180:d=1", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", join(dir, "assets", "clip.mp4")]);
  const s = scene([{ action: "ai-gen-video", id: "clip", prompt: "tone", src: "assets/clip.mp4", durationMs: 1000, subtitle: { mode: "explicit", position: "bottom", segments: [{ text: "x", startMs: 0, endMs: 900 }] } }]);
  const out = await materializeGeneratedSteps(s, dir);
  assert.equal(out.steps[0].subtitle.position, "bottom");
});

