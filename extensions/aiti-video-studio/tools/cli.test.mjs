import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { parseArgs, usage } from "../cli/args.mjs";
import { makeInvokeAI } from "../cli/ai.mjs";

const CLI = new URL("../cli/aiti-video-studio.mjs", import.meta.url).pathname;

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, ...env, AITI_TEST_USE_HOST_DESKTOP: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("CLI argument parser supports flags and values", () => {
  const args = parseArgs(["record", "./demo", "--json", "--no-compose", "--run=abc", "--auto"]);
  assert.deepEqual(args._, ["record", "./demo"]);
  assert.equal(args.json, true);
  assert.equal(args.compose, false);
  assert.equal(args.run, "abc");
  assert.equal(args.auto, true);
});

test("CLI help and version run without a project", async () => {
  const help = await runCli(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Video Studio CLI/);
  assert.match(help.stdout, /pi-web vs record/);
  assert.match(help.stdout, /cli\/aiti-video-studio\.mjs/);
  const version = await runCli(["--version"]);
  assert.equal(version.code, 0);
  assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+/);
});

test("OpenAI-compatible AI adapter sends a chat completions request", async () => {
  let request;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      request = { url: req.url, auth: req.headers.authorization, body: JSON.parse(body) };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "mock", choices: [{ message: { content: "{\"value\":\"ok\"}" } }] }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  try {
    const invoke = makeInvokeAI({ url: base, model: "mock", key: "test-key" });
    const out = await invoke({ system: "sys", messages: [{ role: "user", content: "hi" }], maxTokens: 20, temperature: 0 });
    assert.equal(out.text, "{\"value\":\"ok\"}");
    assert.equal(request.url, "/v1/chat/completions");
    assert.equal(request.auth, "Bearer test-key");
    assert.equal(request.body.model, "mock");
    assert.equal(request.body.messages[0].role, "system");
  } finally {
    server.close();
  }
});

test("CLI check runs the real pipeline end to end", { timeout: 60_000 }, async () => {
  const fixture = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>fixture</title><h1 id=title>CLI fixture</h1>");
  });
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-cli-check-"));
  const project = join(root, "demo");
  mkdirSync(project, { recursive: true });
  const url = `http://127.0.0.1:${fixture.address().port}/`;
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "CLI check",
    target: { url, viewport: { width: 640, height: 360 }, headless: true, browserLanguage: "en-US" },
    capture: { mode: "jpeg-stitch", fps: 10 },
    pacing: { preStepMs: 50, settleMs: 100, minStepMs: 200, holdScale: 1, postStepMs: 50 },
    steps: [{ action: "wait", ms: 100 }],
  }, null, 2));
  try {
    const res = await runCli(["check", project, "--json"], { AITI_VS_DATA_ROOT: join(root, "data") });
    assert.equal(res.code, 0, res.stderr);
    const events = res.stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(events.some((e) => e.state === "done"), res.stderr);
    assert.ok(events.some((e) => e.stepState === "done"));
  } finally {
    fixture.close();
  }
});

test("CLI --ai-url drives a real ai-decide step", { timeout: 60_000 }, async () => {
  const fixture = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>fixture</title><h1 id=title>Decision fixture</h1>");
  });
  const ai = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const parsed = JSON.parse(body);
      assert.equal(parsed.model, "mock");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "mock", choices: [{ message: { content: "{\"value\":\"blue\"}" } }] }));
    });
  });
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  await new Promise((r) => ai.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-cli-ai-"));
  const project = join(root, "demo");
  mkdirSync(project, { recursive: true });
  const url = `http://127.0.0.1:${fixture.address().port}/`;
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "CLI AI",
    target: { url, viewport: { width: 640, height: 360 }, headless: true, browserLanguage: "en-US" },
    capture: { mode: "jpeg-stitch", fps: 10 },
    pacing: { preStepMs: 50, settleMs: 100, minStepMs: 200, holdScale: 1, postStepMs: 50 },
    vars: { color: "" },
    steps: [
      { action: "ai-decide", id: "color", prompt: "Pick a color", output: "var:color", context: ["dom"], timeout: 10 },
      { action: "wait", ms: 100 },
    ],
  }, null, 2));
  try {
    const res = await runCli(["record", project, "--json", "--no-compose", "--ai-url", `http://127.0.0.1:${ai.address().port}/v1`, "--ai-model", "mock"], { AITI_VS_DATA_ROOT: join(root, "data") });
    assert.equal(res.code, 0, res.stderr);
    const events = res.stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(events.some((e) => e.resolved === "decision" && e.via === "ai"), res.stdout);
    assert.ok(events.some((e) => e.state === "done"), res.stderr);
  } finally {
    fixture.close();
    ai.close();
  }
});

test("CLI fails fast instead of auto-answering a non-TTY AI decision", { timeout: 60_000 }, async () => {
  const fixture = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>fixture</title><h1>Decision fixture</h1>");
  });
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-cli-ai-fail-"));
  const project = join(root, "demo");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "CLI AI fail",
    target: { url: `http://127.0.0.1:${fixture.address().port}/`, viewport: { width: 640, height: 360 }, headless: true },
    capture: { mode: "jpeg-stitch", fps: 10 },
    pacing: { preStepMs: 50, settleMs: 100, minStepMs: 200, holdScale: 1, postStepMs: 50 },
    steps: [{ action: "ai-decide", id: "color", prompt: "Pick a color", output: "var:color", context: ["dom"], timeout: 10 }],
  }, null, 2));
  try {
    const res = await runCli(["record", project, "--json", "--no-compose", "--ai-url", "http://127.0.0.1:1/v1"], { AITI_VS_DATA_ROOT: join(root, "data") });
    assert.equal(res.code, 1, res.stderr);
    assert.match(res.stderr, /interactive decision|job cancelled/i);
  } finally {
    fixture.close();
  }
});

test("CLI parser accepts crop/frame options", () => {
  const crop = parseArgs(["crop", "shot.png", "--rect", "1,2,30,40", "--scale", "2", "--out", "zoom.png"]);
  assert.equal(crop.rect, "1,2,30,40");
  assert.equal(crop.scale, "2");
  assert.equal(crop.out, "zoom.png");
  const frame = parseArgs(["frame", "./demo", "--run", "latest", "--at", "0:12.5"]);
  assert.equal(frame.run, "latest");
  assert.equal(frame.at, "0:12.5");
  const still = parseArgs(["still", "./demo", "--at", "0.5,2", "--count", "3", "--size", "640x360", "--out", "dir", "--no-sheet"]);
  assert.equal(still.at, "0.5,2");
  assert.equal(still.count, "3");
  assert.equal(still.size, "640x360");
  assert.equal(still.out, "dir");
  assert.equal(still.noSheet, true);
  assert.match(usage(), /pi-web vs still\s+</);
});

test("CLI crop clips the requested rect and scales it", { skip: (() => { try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); return false; } catch { return "needs ffmpeg"; } })() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-cli-crop-"));
  try {
    const src = join(root, "src.png");
    const out = join(root, "out.png");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=100x80", "-frames:v", "1", src], { stdio: "ignore" });
    const res = await runCli(["crop", src, "--rect", "10,10,20,15", "--scale", "2", "--out", out], { AITI_VS_DATA_ROOT: join(root, "data") });
    assert.equal(res.code, 0, res.stderr);
    const buf = readFileSync(out);
    assert.equal(buf.toString("ascii", 1, 4), "PNG");
    assert.equal(buf.readUInt32BE(16), 40);
    assert.equal(buf.readUInt32BE(20), 30);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("CLI frame extracts a frame from a run", { skip: (() => { try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); return false; } catch { return "needs ffmpeg"; } })() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-cli-frame-"));
  try {
    const project = join(root, "demo");
    mkdirSync(join(project, "runs", "r1"), { recursive: true });
    writeFileSync(join(project, "scene.json"), JSON.stringify({ name: "t", target: { url: "https://example.com" }, steps: [{ action: "wait", ms: 1 }] }));
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=blue:s=160x90:r=10", "-t", "1", "-pix_fmt", "yuv420p", join(project, "runs", "r1", "final.mp4")], { stdio: "ignore" });
    const out = join(root, "frame.png");
    const res = await runCli(["frame", project, "--run", "r1", "--at", "0:00.5", "--out", out], { AITI_VS_DATA_ROOT: join(root, "data") });
    assert.equal(res.code, 0, res.stderr);
    const buf = readFileSync(out);
    assert.equal(buf.toString("ascii", 1, 4), "PNG");
    assert.equal(buf.readUInt32BE(16), 160);
    assert.equal(buf.readUInt32BE(20), 90);
    const bad = await runCli(["frame", project, "--at", "nope"], { AITI_VS_DATA_ROOT: join(root, "data") });
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /--at/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
