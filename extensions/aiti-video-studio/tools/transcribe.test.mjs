import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  probeMedia, extractAudioTrack, extractAttachmentMediaRefs, isAttachmentsPath, isWorkspacePath,
  isTranscribeAllowedPath, buildVtt, buildTranscriptMd, artifactPaths, writeArtifacts, removeArtifacts,
  transcribeMediaFile, startTranscribeTask, waitForTranscribeTask, getTranscribeTask,
  listTranscribeTasks, forgetTranscribeTasks, setTranscribeRuntime, TRANSCRIBE_AUDIO_EXTS,
} from "../server/transcribe.ts";

function makeDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** 2.4s tone + 0.6s silence + 1.2s tone as 16k mono wav. */
function makeSpeechWav(dir, name = "speech.wav") {
  const wav = join(dir, name);
  execFileSync("ffmpeg", ["-y", "-v", "error",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=2.4",
    "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono:d=0.6",
    "-f", "lavfi", "-i", "sine=frequency=660:duration=1.2",
    "-filter_complex", "[0:a][1:a][2:a]concat=n=3:v=0:a=1[out]",
    "-map", "[out]", "-ac", "1", "-ar", "16000", wav]);
  return wav;
}

/** 2s tone mp3. */
function makeAudioMp3(dir, name = "tone.mp3") {
  const mp3 = join(dir, name);
  execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-ac", "1", "-ar", "16000", mp3]);
  return mp3;
}

/** 2s 320x240 video WITH an audio track. */
function makeVideoWithAudio(dir, name = "clip.mp4") {
  const mp4 = join(dir, name);
  execFileSync("ffmpeg", ["-y", "-v", "error",
    "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=15",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
    "-shortest", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", mp4]);
  return mp4;
}

/** 2s 320x240 video WITHOUT an audio track. */
function makeSilentVideo(dir, name = "silent.mp4") {
  const mp4 = join(dir, name);
  execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=15", "-c:v", "libx264", "-preset", "ultrafast", mp4]);
  return mp4;
}

// ---------- reference parsing ----------

test("extractAttachmentMediaRefs picks audio/video mentions and skips other files", () => {
  const text = [
    "看下 @.pi-attachments/talk.mp4 和 .pi-attachments/notes.txt，",
    "还有 @.pi-attachments/a/b/voice memo.wav（带空格路径不支持，仅文件名级）",
    "以及 @.pi-attachments/cast.m4a 结尾。",
  ].join("\n");
  const refs = extractAttachmentMediaRefs(text);
  const rels = refs.map((r) => r.rel);
  assert.ok(rels.includes(".pi-attachments/talk.mp4"));
  assert.ok(rels.includes(".pi-attachments/cast.m4a"));
  assert.ok(!rels.includes(".pi-attachments/notes.txt"));
  assert.equal(refs.find((r) => r.rel === ".pi-attachments/talk.mp4")?.kind, "video");
  assert.equal(refs.find((r) => r.rel === ".pi-attachments/cast.m4a")?.kind, "audio");
});

test("extractAttachmentMediaRefs dedupes and trims trailing punctuation", () => {
  const refs = extractAttachmentMediaRefs("@.pi-attachments/a.mp4 @.pi-attachments/a.mp4.");
  assert.equal(refs.length, 1);
  assert.equal(refs[0].rel, ".pi-attachments/a.mp4");
});

test("audio ext set matches lib/file-types", () => {
  for (const ext of ["mp3", "wav", "m4a", "flac", "opus"]) assert.ok(TRANSCRIBE_AUDIO_EXTS.has(ext));
});

// ---------- probe / extract ----------

test("probeMedia classifies audio, video and silent video", async () => {
  const dir = makeDir("vs-tr-probe-");
  const wav = makeSpeechWav(dir);
  const mp4 = makeVideoWithAudio(dir);
  const silent = makeSilentVideo(dir);
  const p1 = await probeMedia(wav);
  assert.equal(p1.kind, "audio");
  assert.ok(p1.hasAudio && p1.durationMs >= 4000);
  const p2 = await probeMedia(mp4);
  assert.equal(p2.kind, "video");
  assert.ok(p2.hasAudio);
  const p3 = await probeMedia(silent);
  assert.equal(p3.kind, "video");
  assert.equal(p3.hasAudio, false);
});

test("extractAudioTrack rejects a video without an audio track", async () => {
  const dir = makeDir("vs-tr-silent-");
  const silent = makeSilentVideo(dir);
  const out = join(dir, "out.wav");
  await assert.rejects(() => extractAudioTrack(silent, out), /no audio track/);
  assert.equal(existsSync(out), false);
});

// ---------- allowlist ----------

test("attachments dirs and workspaces are allowed; tmp paths are not", () => {
  assert.equal(isAttachmentsPath("/home/u/proj/.pi-attachments/a.mp3"), true);
  assert.equal(isAttachmentsPath("/home/u/proj/attachments/a.mp3"), false);
  assert.equal(isTranscribeAllowedPath("/tmp/secret/a.mp3", false), false);
  assert.equal(isTranscribeAllowedPath("/tmp/secret/a.mp3", true), true);
  // workspace check needs initWorkspaces state; managed workspace path is unknown here
  assert.equal(typeof isWorkspacePath("/whatever"), "boolean");
});

// ---------- artifacts ----------

test("buildVtt uses VTT timestamps and WEBVTT header", () => {
  const vtt = buildVtt([{ text: "hello", startMs: 3600000, endMs: 3615000 }]);
  assert.ok(vtt.startsWith("WEBVTT"));
  assert.ok(vtt.includes("01:00:00.000 --> 01:00:15.000"));
});

test("writeArtifacts writes all four sidecars and transcript carries text+cues", () => {
  const dir = makeDir("vs-tr-art-");
  const src = join(dir, "clip.mp4");
  writeFileSync(src, "x");
  const paths = artifactPaths(src);
  const probe = { kind: "video", hasAudio: true, durationMs: 4200, sizeBytes: 1 };
  const result = {
    segments: [{ id: "s1", startMs: 0, endMs: 2100, text: "第一句", source: "asr" }, { id: "s2", startMs: 2400, endMs: 4200, text: "第二句", source: "asr" }],
    mock: false, engine: "service:builtin", durationMs: 4200, segmentsCount: 2,
  };
  const w = writeArtifacts(paths, src, probe, result);
  assert.ok(w.bytes > 0);
  for (const f of [paths.transcriptMd, paths.srt, paths.vtt, paths.segmentsJson]) assert.ok(existsSync(f), f);
  const md = readFileSync(paths.transcriptMd, "utf8");
  assert.ok(md.includes("第一句") && md.includes("第二句") && md.includes("| s1 | 0:00 | 0:02 |"));
  assert.ok(readFileSync(paths.srt, "utf8").includes("00:00:00,000 --> 00:00:02,100"));
  removeArtifacts(paths);
  for (const f of [paths.transcriptMd, paths.srt, paths.vtt, paths.segmentsJson]) assert.equal(existsSync(f), false);
});

// ---------- full pipeline (mock engine; no audio leaves the machine) ----------

test("transcribeMediaFile mock: video → audio track → artifacts", async () => {
  const dir = makeDir("vs-tr-mock-");
  const mp4 = makeVideoWithAudio(dir, "demo.mp4");
  const r = await transcribeMediaFile({ file: mp4, engine: "mock", context: "第一句。第二句" });
  assert.equal(r.probe.kind, "video");
  assert.equal(r.result.mock, true);
  assert.ok(r.result.segments.length >= 1);
  assert.ok(existsSync(r.artifacts.transcriptMd));
  assert.ok(existsSync(join(dir, "demo.srt")));
  assert.ok(existsSync(join(dir, "demo.vtt")));
  assert.ok(existsSync(join(dir, "demo.segments.json")));
});

test("transcribeMediaFile mock: plain audio works without extraction", async () => {
  const dir = makeDir("vs-tr-mock2-");
  const mp3 = makeAudioMp3(dir);
  const r = await transcribeMediaFile({ file: mp3, engine: "mock" });
  assert.equal(r.probe.kind, "audio");
  assert.ok(r.artifacts.transcriptMd.startsWith(dir));
});

test("transcribeMediaFile enforces the allowlist for real engines, exempts mock", async () => {
  const dir = makeDir("vs-tr-allow-");
  const mp3 = makeAudioMp3(dir);
  setTranscribeRuntime({ allowAnyPath: false });
  await assert.rejects(() => transcribeMediaFile({ file: mp3, engine: "local" }), /path not allowed/);
  const r = await transcribeMediaFile({ file: mp3, engine: "mock" });
  assert.equal(r.result.mock, true);
  await assert.rejects(() => transcribeMediaFile({ file: join(dir, "missing.mp3"), engine: "mock" }), /not found/);
});

test("transcribeMediaFile rejects silent video and non-media files", async () => {
  const dir = makeDir("vs-tr-reject-");
  const silent = makeSilentVideo(dir);
  await assert.rejects(() => transcribeMediaFile({ file: silent, engine: "mock" }), /no audio track/);
  const txt = join(dir, "note.txt");
  writeFileSync(txt, "hello");
  await assert.rejects(() => transcribeMediaFile({ file: txt, engine: "mock" }), /cannot probe media file|not a media file/);
});

// ---------- task table ----------

test("task table: mock task runs to done, waits, lists and caches", async () => {
  const dir = makeDir("vs-tr-task-");
  const mp4 = makeVideoWithAudio(dir, "task.mp4");
  setTranscribeRuntime({ allowAnyPath: false });
  forgetTranscribeTasks();
  const started = startTranscribeTask({ file: mp4, engine: "mock" });
  assert.equal(started.ok, true);
  if (!started.ok) return;
  assert.equal(started.cached, false);
  const task = await waitForTranscribeTask(started.taskId, 60_000);
  assert.equal(task.state, "done");
  assert.ok(task.files.length === 4);
  // artifact paths are sidecars next to the source
  assert.ok(task.files[0].startsWith(dir));
  const listed = listTranscribeTasks();
  assert.ok(listed.some((t) => t.id === started.taskId));
  // real-engine tasks in tmpdir are rejected by the allowlist
  const denied = startTranscribeTask({ file: mp4, engine: "local" });
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.match(denied.error, /path not allowed/);
  // cached: lift the allowlist, use the service engine on an already-transcribed file
  setTranscribeRuntime({ allowAnyPath: true });
  const again = startTranscribeTask({ file: mp4, engine: "service" });
  assert.equal(again.ok, true);
  if (!again.ok) return;
  assert.equal(again.cached, true);
  assert.ok(again.files.includes(join(dir, "task.transcript.md")));
  const got = getTranscribeTask(again.taskId);
  assert.equal(got?.state, "done");
  setTranscribeRuntime({ allowAnyPath: false });
});

test("task table queues concurrent tasks (concurrency 1)", async () => {
  const dir = makeDir("vs-tr-queue-");
  const a = makeAudioMp3(dir, "a.mp3");
  const b = makeAudioMp3(dir, "b.mp3");
  forgetTranscribeTasks();
  const s1 = startTranscribeTask({ file: a, engine: "mock" });
  const s2 = startTranscribeTask({ file: b, engine: "mock" });
  assert.ok(s1.ok && s2.ok);
  const [t1, t2] = await Promise.all([
    waitForTranscribeTask(s1.ok ? s1.taskId : "", 60_000).catch(() => null),
    waitForTranscribeTask(s2.ok ? s2.taskId : "", 60_000).catch(() => null),
  ]);
  assert.equal(t1?.state, "done");
  assert.equal(t2?.state, "done");
  forgetTranscribeTasks();
  assert.equal(listTranscribeTasks().length, 0);
});

// cleanup stray temp wav from any failed video run
test("no transient wav leftovers after video transcription", async () => {
  const dir = makeDir("vs-tr-clean-");
  const mp4 = makeVideoWithAudio(dir, "clean.mp4");
  await transcribeMediaFile({ file: mp4, engine: "mock" });
  const leftovers = (await import("node:fs")).readdirSync(dir).filter((f) => f.startsWith(".vs-transcribe-audio-"));
  assert.deepEqual(leftovers, []);
});

// ---------- bridge MCP service face ----------

test("buildTranscribeService: tools/call roundtrip (mock engine) and status", async () => {
  const { buildTranscribeService } = await import("../server/transcribe.ts");
  const dir = makeDir("vs-tr-svc-");
  const mp3 = makeAudioMp3(dir, "svc.mp3");
  const svc = buildTranscribeService();
  assert.equal(svc.version, 1);
  const names = svc.tools().map((t) => t.name);
  assert.deepEqual(names, ["aiti_video_transcribe", "aiti_transcribe_status"]);
  const risks = Object.fromEntries(svc.tools().map((t) => [t.name, t.risk]));
  assert.equal(risks.aiti_video_transcribe, "write", "transcribe writes sidecar files");
  assert.equal(risks.aiti_transcribe_status, "readonly");
  for (const t of svc.tools()) assert.ok(t.description.length > 40 && t.inputSchema?.type === "object", "tool def complete");
  const out = await svc.call("aiti_video_transcribe", { file: mp3, engine: "mock" });
  const parsed = JSON.parse(out);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.mock, true);
  assert.ok(Array.isArray(parsed.files) && parsed.files.length === 4);
  // unknown tool
  assert.match(svc.call("aiti_nothing", {}), /unknown tool/);
  // status: unknown id errors, real id (cached marker task) works
  assert.match(svc.call("aiti_transcribe_status", { id: "nope" }), /unknown transcribe task/);
});
