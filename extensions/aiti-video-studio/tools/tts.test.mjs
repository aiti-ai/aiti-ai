/**
 * tts — WAV container + vendor engine surface (no network).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { wavFromPcm, rateToSpeed } from "../server/tts.ts";

test("wavFromPcm writes a valid 44-byte RIFF header for 24k mono s16", () => {
  const pcm = Buffer.alloc(480); // 10ms @ 24k mono 16-bit
  const wav = wavFromPcm(pcm, 24000, 1, 16);
  assert.equal(wav.length, 44 + pcm.length);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.readUInt32LE(4), 36 + pcm.length);
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.readUInt16LE(20), 1); // PCM
  assert.equal(wav.readUInt16LE(22), 1); // mono
  assert.equal(wav.readUInt32LE(24), 24000);
  assert.equal(wav.readUInt32LE(28), 48000); // byte rate
  assert.equal(wav.readUInt16LE(32), 2); // block align
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.toString("ascii", 36, 40), "data");
  assert.equal(wav.readUInt32LE(40), pcm.length);
});

test("rateToSpeed maps edge rate strings to OpenAI speed multipliers", () => {
  assert.equal(rateToSpeed("+0%"), 1);
  assert.equal(rateToSpeed("+10%"), 1.1);
  assert.equal(rateToSpeed("-20%"), 0.8);
  assert.equal(rateToSpeed("fast"), 1);
  assert.equal(rateToSpeed("+1000%"), 4); // clamped
});

test("edge negative rate is passed as --rate=...", async () => {
  const { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { execFileSync } = await import("node:child_process");
  const { synthNarration } = await import("../server/tts.ts");
  const dir = mkdtempSync(join(tmpdir(), "tts-edge-args-"));
  try {
    const fixture = join(dir, "fixture.mp3");
    execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.3", "-q:a", "9", fixture], { stdio: "ignore" });
    const argsFile = join(dir, "args.txt");
    const fake = join(dir, "edge-tts");
    writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(argsFile)}\nout=""\nprev=""\nfor a in "$@"; do\n  if [ "$prev" = "--write-media" ]; then out="$a"; fi\n  prev="$a"\ndone\ncp ${JSON.stringify(fixture)} "$out"\n`);
    chmodSync(fake, 0o755);
    const out = join(dir, "out.mp3");
    const res = await synthNarration("hello", { cacheDir: join(dir, "cache"), outPath: out, engine: "edge", voice: "en-US-AriaNeural", rate: "-2%", edgeBin: fake, ffprobeBin: "ffprobe" });
    assert.ok(res.bytes > 0);
    const args = readFileSync(argsFile, "utf8");
    assert.match(args, /--rate=-2%/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("local shared TTS preset speaks OpenAI-compatible speech and lists voices", async () => {
  const { createServer } = await import("node:http");
  const { mkdtempSync, statSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { synthNarration, listVoices, probeLocalTts, LOCAL_DEFAULT_BASE } = await import("../server/tts.ts");
  const wav = wavFromPcm(Buffer.alloc(2400, 1), 24000, 1, 16);
  let speechCalls = 0;
  const srv = createServer((req, res) => {
    if (req.url === "/v1/audio/speech") { speechCalls++; res.writeHead(200, { "content-type": "audio/wav" }); res.end(wav); return; }
    if (req.url === "/voices") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ voices: [{ id: "hojo_zh_f_01", label: "Hojo Female" }] })); return; }
    if (req.url === "/health") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ status: "ready", provider: "hojo-40m" })); return; }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const base = `http://127.0.0.1:${port}/v1`;
  const dir = mkdtempSync(join(tmpdir(), "tts-local-"));
  try {
    const out = join(dir, "out.mp3");
    const res = await synthNarration("local shared tts", { cacheDir: join(dir, "cache"), outPath: out, engine: "local", baseUrl: base, voice: "hojo_zh_f_01", ffprobeBin: "ffprobe" });
    assert.equal(res.engine, "local");
    assert.ok(res.bytes > 44);
    assert.ok(statSync(out).size > 44);
    assert.equal(speechCalls, 1);
    const cached = await synthNarration("local shared tts", { cacheDir: join(dir, "cache"), outPath: out, engine: "local", baseUrl: base, voice: "hojo_zh_f_01", ffprobeBin: "ffprobe" });
    assert.equal(cached.cached, true);
    assert.equal(speechCalls, 1);
    const voices = await listVoices({ engine: "local", baseUrl: base });
    assert.deepEqual(voices.map((v) => v.name), ["hojo_zh_f_01"]);
    const probe = await probeLocalTts(base);
    assert.equal(probe.reachable, true);
    assert.equal(probe.health.provider, "hojo-40m");
    assert.match(LOCAL_DEFAULT_BASE, /8768/);
  } finally {
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
