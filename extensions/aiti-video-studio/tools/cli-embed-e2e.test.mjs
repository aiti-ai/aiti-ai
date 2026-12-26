import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";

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

/**
 * End-to-end through the CLI pipeline: record (headless, offline fixtures) → compose.
 * Covers the jobs-layer per-language soft-subtitle alignment (media segments textI18n),
 * metadata atoms and the embedded mov_text track in final.mp4.
 */
test("CLI compose embeds metadata + soft subtitle tracks from scene output", { timeout: 180_000 }, async () => {
  const fixture = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>fixture</title><h1>embed e2e</h1>");
  });
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-cli-embed-"));
  const project = join(root, "demo");
  mkdirSync(join(project, "assets"), { recursive: true });
  execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
    "-c:a", "libmp3lame", join(project, "assets", "tone.mp3")], { stdio: "ignore" });
  const url = `http://127.0.0.1:${fixture.address().port}/`;
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "CLI embed e2e",
    language: "zh-CN",
    target: { url, viewport: { width: 320, height: 240 }, headless: true },
    capture: { mode: "jpeg-stitch", fps: 10 },
    pacing: { preStepMs: 30, settleMs: 60, minStepMs: 150, holdScale: 1, postStepMs: 30 },
    steps: [
      { action: "wait", ms: 150 },
      { action: "media", kind: "audio", src: "assets/tone.mp3", durationMs: 800, subtitle: {
        segments: [{ text: "中文提示", textI18n: { "en-US": "English cue" }, startMs: 0, endMs: 700 }],
      } },
    ],
    output: { metadata: { title: "CLI e2e title", artist: "video-studio" } },
  }, null, 2));
  try {
    const rec = await runCli(["record", project, "--json", "--no-compose"], { AITI_VS_DATA_ROOT: join(root, "data") });
    assert.equal(rec.code, 0, rec.stderr || rec.stdout);
    const res = await runCli(["compose", project, "--json"], { AITI_VS_DATA_ROOT: join(root, "data") });
    assert.equal(res.code, 0, res.stderr || res.stdout);
    const events = res.stdout.trim().split("\n").map((l) => { try { return JSON.parse(l); } catch { return {}; } });
    const done = events.find((e) => e.state === "done");
    assert.ok(done?.runId, res.stdout);
    const finalMp4 = join(project, "runs", done.runId, "final.mp4");
    const streams = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,codec_type",
      "-show_entries", "stream_tags=language", "-show_entries", "format_tags=title,artist", "-of", "json", finalMp4],
    { stdio: ["ignore", "pipe", "ignore"] }).toString());
    const subs = streams.streams.filter((s) => s.codec_type === "subtitle");
    assert.equal(subs.length, 2, "active language + en-US i18n track");
    assert.equal(subs[0].tags?.language, "chi");
    assert.equal(subs[1].tags?.language, "eng");
    assert.equal(streams.format?.tags?.title, "CLI e2e title");
    assert.equal(streams.format?.tags?.artist, "video-studio");
    // compose meta reflects the embedded tracks
    const meta = JSON.parse(await import("node:fs/promises").then((m) => m.readFile(join(project, "runs", done.runId, "meta.json"), "utf8")));
    assert.deepEqual(meta.embeddedSubtitleTracks, ["chi", "eng"]);
  } finally {
    fixture.close();
    rmSync(root, { recursive: true, force: true });
  }
});
