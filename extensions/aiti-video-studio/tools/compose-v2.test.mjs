/**
 * compose.test — SRT/VTT/chapters + speed ramp + transitions + camera + subtitle styles.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildSrt, srtTime, buildVtt, buildChapters,
  planSpeedSegments, remapTimeMs, buildSpeedRampFilter,
  buildTransitionChain, buildCameraFilter, subtitleStyleFor,
} from "../server/compose.ts";

test("srtTime formats ms → HH:MM:SS,mmm", () => {
  assert.equal(srtTime(0), "00:00:00,000");
  assert.equal(srtTime(350), "00:00:00,350");
  assert.equal(srtTime(61234), "00:01:01,234");
  assert.equal(srtTime(3600000 + 61000), "01:01:01,000");
  assert.equal(srtTime(-5), "00:00:00,000");
});

test("buildSrt emits numbered narration blocks only", () => {
  const rows = [
    { index: 0, action: "goto", tStart: 350, tEnd: 2100, narration: "欢迎", narrationDur: 1750 },
    { index: 1, action: "click", tStart: 2100, tEnd: 2600 }, // no narration → skipped
    { index: 2, action: "highlight", tStart: 2600, tEnd: 5000, narration: "注意\n这个面板", narrationDur: 1200 },
  ];
  const srt = buildSrt(rows);
  const blocks = srt.trim().split("\n\n");
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0], "1\n00:00:00,350 --> 00:00:02,100\n欢迎");
  assert.equal(blocks[1], "2\n00:00:02,600 --> 00:00:03,800\n注意 这个面板"); // newlines flattened
});

test("buildSrt drops zero/negative durations", () => {
  assert.equal(buildSrt([{ index: 0, action: "wait", tStart: 100, tEnd: 100, narration: "x", narrationDur: 0 }]), "");
  assert.equal(buildSrt([]), "");
});

test("buildVtt mirrors SRT cues with dot millis + WEBVTT header", () => {
  const vtt = buildVtt([{ index: 0, action: "goto", tStart: 350, tEnd: 2100, narration: "你好", narrationDur: 1750 }]);
  assert.ok(vtt.startsWith("WEBVTT\n"));
  assert.ok(vtt.includes("00:00:00.350 --> 00:00:02.100"));
  assert.ok(vtt.includes("你好"));
  assert.equal(buildVtt([]), "WEBVTT\n");
});

test("buildChapters: contiguous chapter ends + sanitized titles + total clamp", () => {
  const txt = buildChapters([
    { title: "intro\nline", tStartMs: 500 },
    { title: "middle", tStartMs: 4000 },
    { title: "out-of-range", tStartMs: 99999 },
  ], 8000);
  assert.ok(txt.startsWith(";FFMETADATA1"));
  assert.equal((txt.match(/\[CHAPTER\]/g) || []).length, 2);
  assert.ok(txt.includes("START=500\nEND=4000\ntitle=intro line"));
  assert.ok(txt.includes("START=4000\nEND=8000\ntitle=middle"));
  assert.equal(buildChapters([], 1000), "");
});

test("planSpeedSegments: gaps sped, steps keep speed, trailing gap covered", () => {
  const steps = [
    { tStartMs: 1000, tEndMs: 3000, speed: 1 },
    { tStartMs: 5000, tEndMs: 6000, speed: 0.5 },
  ];
  const segs = planSpeedSegments(steps, 8000, { gapSpeed: 2, minGapMs: 500 });
  assert.deepEqual(segs, [
    { startMs: 0, endMs: 1000, speed: 2 },
    { startMs: 1000, endMs: 3000, speed: 1 },
    { startMs: 3000, endMs: 5000, speed: 2 },
    { startMs: 5000, endMs: 6000, speed: 0.5 },
    { startMs: 6000, endMs: 8000, speed: 2 },
  ]);
  // gaps below minGapMs stay at 1x, and an all-1x plan collapses to no ramp
  const small = planSpeedSegments([{ tStartMs: 300, tEndMs: 1000, speed: 1 }, { tStartMs: 1100, tEndMs: 2000, speed: 1 }], 2200, { gapSpeed: 3, minGapMs: 500 });
  assert.deepEqual(small, []);
  // no config + all 1x → no ramp
  assert.deepEqual(planSpeedSegments([{ tStartMs: 0, tEndMs: 1000, speed: 1 }], 1000, null), []);
});

test("remapTimeMs: compresses gap time only", () => {
  const segs = [
    { startMs: 0, endMs: 1000, speed: 2 },
    { startMs: 1000, endMs: 3000, speed: 1 },
  ];
  assert.equal(remapTimeMs(0, segs), 0);
  assert.equal(remapTimeMs(1000, segs), 500);
  assert.equal(remapTimeMs(2000, segs), 1500);
  assert.equal(remapTimeMs(3000, segs), 2500);
  assert.equal(remapTimeMs(1200, []), 1200);
});

test("buildSpeedRampFilter: trim/setpts/atempo/concat labels", () => {
  const f = buildSpeedRampFilter([
    { startMs: 0, endMs: 1000, speed: 2 },
    { startMs: 1000, endMs: 2000, speed: 1 },
  ]);
  assert.ok(f.includes("[0:v]trim=start=0.0000:end=1.0000,setpts=PTS-STARTPTS"));
  assert.ok(f.includes("setpts=0.500000*PTS"));
  assert.ok(f.includes("atempo=2.0000"));
  assert.ok(f.includes("concat=n=2:v=1:a=1[sr_vout][sr_aout]"));
  assert.equal(buildSpeedRampFilter([{ startMs: 0, endMs: 100, speed: 1 }]), null);
  // slow-motion needs a chain (atempo < 0.5)
  const slow = buildSpeedRampFilter([{ startMs: 0, endMs: 100, speed: 0.25 }]);
  assert.ok(slow.includes("atempo=0.5,atempo=0.5"));
});

test("buildTransitionChain: fade split/concat, wipe drawbox, boundary filtering", () => {
  const fade = buildTransitionChain("vbase", [2000, 4000], 6000, "fade-through-black", 800, 30);
  assert.ok(fade.includes("[vbase]split=3[vs0][vs1][vs2]"));
  assert.ok(fade.includes("fade=t=out"));
  assert.ok(fade.includes("fade=t=in:st=0"));
  assert.ok(fade.includes("concat=n=3:v=1:a=0[vtr]"));
  const dissolve = buildTransitionChain("vbase", [2000], 4000, "dissolve", 1000, 30);
  assert.ok(dissolve.includes("xfade=transition=fade:duration=1.0000:offset=1.5000"));
  assert.ok(dissolve.endsWith("[vtr]"));
  assert.ok(!dissolve.includes("fade=t=out"), "dissolve must crossfade, not dip through black");
  const wipe = buildTransitionChain("vbase", [2000], 4000, "wipe-left", 600, 30);
  assert.ok(wipe.includes("drawbox="));
  assert.ok(wipe.endsWith("[vtr]"));
  assert.equal(buildTransitionChain("vbase", [50, 3950], 4000, "fade-through-black", 500), null);
});

test("buildCameraFilter: zoom window expressions + 2x upscale + clamp", () => {
  const f = buildCameraFilter([
    { tStart: 1000, tEnd: 4000, box: { x: 100, y: 100, width: 200, height: 100 }, scale: 1.4, durationMs: 900, holdMs: 1200 },
  ], 1280, 720, 30);
  assert.ok(f.startsWith("scale=iw*2:ih*2"));
  assert.ok(f.includes("zoompan=z='"));
  assert.ok(f.includes("between(in_time"));
  assert.ok(f.includes("clip("));
  assert.ok(f.includes("s=1280x720:30fps".replace(":30fps", ":fps=30")));
  assert.equal(buildCameraFilter([], 1280, 720), null);
  assert.equal(buildCameraFilter([{ tStart: 0, tEnd: 100, box: { x: 0, y: 0, width: 1, height: 1 }, scale: 1, durationMs: 100, holdMs: 0 }], 1280, 720), null);
});

test("subtitleStyleFor: style presets carry force_style fields", () => {
  for (const style of ["bottom-bar", "bottom-box", "top-bar", "minimal", "unknown"]) {
    const s = subtitleStyleFor(style, "Noto Sans CJK SC", 24);
    assert.ok(s.includes("FontName=Noto Sans CJK SC"));
    assert.ok(s.includes("FontSize=24"));
    assert.ok(s.includes("PrimaryColour=&H00FFFFFF"));
  }
  assert.ok(subtitleStyleFor("top-bar", "X").includes("Alignment=8"));
  assert.ok(subtitleStyleFor("bottom-box", "X").includes("BorderStyle=3"));
});

test("shader-lite transitions: flash/chromatic/glitch are duration-preserving time-gated filters", () => {
  const flash = buildTransitionChain("vbase", [2000, 4000], 6000, "flash-white", 600);
  assert.ok(flash.includes("drawbox="));
  assert.ok(flash.includes("color=white@0.88"));
  assert.ok(flash.includes("enable='between(t"));
  assert.ok(flash.endsWith("[vtr]"));
  const chroma = buildTransitionChain("vbase", [2000], 4000, "chromatic", 600);
  assert.ok(chroma.includes("rgbashift=rh=12:bh=-12"));
  const glitch = buildTransitionChain("vbase", [2000], 4000, "glitch", 600);
  assert.ok(glitch.includes("noise=alls=22"));
  assert.ok(glitch.includes("rgbashift=rh=7:bh=-7"));
});
