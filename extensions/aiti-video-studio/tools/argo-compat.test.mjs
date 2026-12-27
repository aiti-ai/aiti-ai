/**
 * argo-compat — Argo scenes manifest/overlay/config compatibility layer.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeArgoOverlay, normalizeArgoMotion, mergeArgoManifest, sceneToArgoManifest,
  argoConfigPatch, argoManifestToScene, normalizeSceneInput, isArgoManifest, estimateNarrationMs,
} from "../server/argo-compat.ts";
import { defaultScene, validateScene } from "../server/scene.ts";

test("overlay cues: same type/placement/motion/blocks are accepted unchanged", () => {
  const cue = { type: "lower-third", text: "欢迎", placement: "bottom-center", motion: "slide-in", autoBackground: false };
  const r = normalizeArgoOverlay(cue);
  assert.equal(r.warnings.length, 0);
  assert.equal(r.overlay.type, "lower-third");
  assert.equal(r.overlay.motion, "slide-in");
  assert.equal(r.overlay.autoBackground, false);
  for (const block of ["x-post", "macos-notification", "yt-lower-third", "data-chart", "spotify-card", "logo-outro", "instagram-follow", "tiktok-follow", "reddit-post", "flowchart", "app-showcase", "ui-3d-reveal"]) {
    const b = normalizeArgoOverlay({ type: "block", block, props: { name: "x" }, placement: "top-right", motion: "fade-in" });
    assert.equal(b.overlay.block, block);
    assert.deepEqual(b.overlay.props, { name: "x" });
  }
  const arrow = normalizeArgoOverlay({ type: "arrow", direction: "down-right", label: "这里", color: "#ef4444", size: 64 });
  assert.equal(arrow.overlay.direction, "down-right");
  assert.equal(arrow.overlay.size, 64);
  const img = normalizeArgoOverlay({ type: "image-card", src: "https://e.com/a.png", title: "图" });
  assert.equal(img.overlay.src, "https://e.com/a.png");
});

test("overlay cues: GSAP motion and hyperframes cues degrade with warnings", () => {
  const gsap = normalizeArgoOverlay({ type: "callout", text: "x", motion: { type: "gsap", in: { from: { y: 40, opacity: 0 }, duration: 0.5 }, out: { to: { opacity: 0 } } } });
  assert.equal(gsap.overlay.motion, "slide-in");
  assert.ok(gsap.warnings.some((w) => w.includes("GSAP")));
  const fade = normalizeArgoOverlay({ type: "callout", text: "x", motion: { type: "gsap", in: { from: { opacity: 0 } } } });
  assert.equal(fade.overlay.motion, "fade-in");
  assert.equal(normalizeArgoOverlay({ type: "hf-component", name: "vignette" }).overlay, null);
  assert.equal(normalizeArgoOverlay({ type: "hf-block", name: "logo-outro" }).overlay, null);
  assert.equal(normalizeArgoOverlay({ type: "block", block: "nope" }).overlay, null);
  assert.ok(normalizeArgoOverlay({ type: "block", block: "nope" }).warnings.length > 0);
  assert.equal(normalizeArgoMotion("spin").motion, "fade-in");
  assert.equal(normalizeArgoMotion("none").motion, "none");
});

test("manifest merge: id/narration matching, appended waits, voice + playbackSpeed", () => {
  const scene = defaultScene("t");
  scene.steps = [
    { action: "goto", url: "{{target.url}}", id: "intro" },
    { action: "click", selector: "#a", narration: "点击开始" },
  ];
  const manifest = [
    { scene: "intro", text: "开场旁白", overlay: { type: "headline-card", title: "标题" }, voice: "zh-CN-YunxiNeural", playbackSpeed: 0.8 },
    { scene: "clicked", text: "点击开始", overlay: { type: "callout", text: "提示" } },
    { scene: "extra", text: "额外的讲述", overlay: { type: "block", block: "data-chart", props: { labels: ["a"], values: [1] } }, durationMs: 1800 },
  ];
  const r = mergeArgoManifest(scene, manifest);
  assert.equal(r.applied, 2);
  assert.equal(r.appended, 1);
  assert.equal(r.scene.steps[0].narration, "开场旁白");
  assert.equal(r.scene.steps[0].voice, "zh-CN-YunxiNeural");
  assert.equal(r.scene.steps[0].playbackSpeed, 0.8);
  assert.equal(r.scene.steps[0].overlay.type, "headline-card");
  assert.equal(r.scene.steps[1].overlay.type, "callout");
  const extra = r.scene.steps[2];
  assert.equal(extra.action, "wait");
  assert.equal(extra.ms, 1800);
  assert.equal(extra.narration, "额外的讲述");
  assert.equal(extra.id, "extra");
  assert.equal(validateScene(r.scene).ok, true);
  // append mode always appends
  assert.equal(mergeArgoManifest(scene, manifest, "append").appended, 3);
  // replace rebuilds
  assert.equal(mergeArgoManifest(scene, manifest, "replace").scene.steps.length, 3);
});

test("export: round-trips narration/overlays; extensions degrade with warnings", () => {
  const scene = defaultScene("t");
  scene.steps = [
    { action: "goto", url: "{{target.url}}", id: "intro", narration: "开场", overlay: { type: "block", block: "x-post", props: { name: "J" }, placement: "top-right", motion: "fade-in" } },
    { action: "wait", ms: 100, narration: "徽章", overlay: { type: "badge", text: "NEW", color: "#ef4444" } },
    { action: "wait", ms: 100, narration: "自定义", overlay: { type: "block", block: "custom", src: "blocks/x.html" } },
    { action: "click", selector: "#x", guard: [{ kind: "selector", selector: "#x" }], expect: [{ kind: "text", text: "ok" }] },
  ];
  scene.checks = { require: "warn" };
  const { manifest, warnings } = sceneToArgoManifest(scene);
  assert.equal(manifest.length, 3); // click has no narration/overlay
  assert.equal(manifest[0].scene, "intro");
  assert.equal(manifest[0].overlay.block, "x-post");
  assert.equal(manifest[1].overlay.type, "callout"); // badge extension
  assert.equal(manifest[2].overlay, undefined); // custom dropped
  assert.ok(warnings.some((w) => w.includes("badge")));
  assert.ok(warnings.some((w) => w.includes("custom")));
  // gates have no Argo equivalent: warned even for a step that is not exported
  assert.ok(warnings.some((w) => w.includes("guard/expect/checks")));
  assert.ok(warnings.some((w) => w.includes("scene.checks")));
  // round trip back
  const round = mergeArgoManifest(defaultScene("r"), manifest, "replace");
  assert.equal(round.scene.steps[0].overlay.block, "x-post");
  assert.equal(round.scene.steps[0].narration, "开场");
});

test("config patch maps Argo video/tts/export/overlays keys", () => {
  const { patch, warnings } = argoConfigPatch({
    video: { width: 1920, height: 1080, fps: 60, deviceScaleFactor: 2, captureMode: "webm", cursorHighlight: { mode: "click", color: "#22d3ee", radius: 24, opacity: 0.6 } },
    tts: { defaultVoice: "af_heart", defaultSpeed: 1.2 },
    overlays: { autoBackground: true, defaultPlacement: "top-right" },
    export: {
      crf: 16, preset: "slow",
      transition: { type: "shader", shader: "ridged-burn", durationMs: 2000 },
      speedRamp: { gapSpeed: 2, minGapMs: 400 },
      audio: { loudnorm: true, music: "assets/bgm.mp3", musicVolume: 0.2 },
      frame: { padding: 48, borderRadius: 16, shadow: 0.5, background: { type: "auto" } },
      sharpen: true,
      formats: ["9:16", "1:1", "gif", "16:9"],
    },
  });
  assert.equal(patch.target.viewport.width, 1920);
  assert.equal(patch.target.viewport.height, 1080);
  assert.equal(patch.capture.fps, 60);
  assert.equal(patch.capture.mode, "video");
  assert.equal(patch.cursor.mode, "click");
  assert.equal(patch.tts.voice, "af_heart");
  assert.equal(patch.tts.rate, "20%");
  const enginePatch = argoConfigPatch({ tts: { engine: "openai", baseUrl: "http://127.0.0.1:8768/v1", model: "local" } });
  assert.equal(enginePatch.patch.tts.engine, "openai");
  assert.equal(enginePatch.patch.tts.baseUrl, "http://127.0.0.1:8768/v1");
  assert.equal(patch.overlays.defaultPlacement, "top-right");
  assert.equal(patch.output.crf, 16);
  assert.equal(patch.output.transition.type, "flash-white");
  assert.equal(patch.output.speedRamp.gapSpeed, 2);
  assert.equal(patch.output.audio.music, "assets/bgm.mp3");
  assert.equal(patch.output.frame.padding, 48);
  assert.deepEqual(patch.output.sharpen, { strength: 0.5 });
  assert.deepEqual(patch.output.formats, ["9:16", "1:1", "gif"]);
  assert.ok(warnings.some((w) => w.includes("shader")));
  assert.ok(warnings.some((w) => w.includes("16:9")));
});

test("manifest → scene conversion (bare array / {scenes} / passthrough)", () => {
  const cues = [{ scene: "a", text: "第一段", overlay: { type: "callout", text: "hi" } }, { scene: "b", text: "第二段" }];
  assert.equal(isArgoManifest(cues), true);
  assert.equal(isArgoManifest({ scenes: cues }), true);
  assert.equal(isArgoManifest({ steps: [] }), false);
  const conv = normalizeSceneInput(cues, { name: "Argo Demo", targetUrl: "https://example.com/x" });
  assert.equal(conv.converted, true);
  assert.equal(conv.scene.name, "Argo Demo");
  assert.equal(conv.scene.target.url, "https://example.com/x");
  assert.equal(conv.scene.steps.length, 2);
  assert.equal(conv.scene.steps[0].action, "wait");
  assert.equal(conv.scene.steps[0].overlay.type, "callout");
  assert.equal(validateScene(conv.scene).ok, true);
  const withMeta = normalizeSceneInput({ name: "M", target: { url: "https://example.com/" }, scenes: cues });
  assert.equal(withMeta.converted, true);
  assert.equal(withMeta.scene.target.url, "https://example.com/");
  assert.equal(withMeta.scene.target.viewport.width, 1280); // merged with defaults
  assert.equal(withMeta.scene.steps.length, 2);
  const plain = normalizeSceneInput(defaultScene("x"));
  assert.equal(plain.converted, false);
  assert.equal(estimateNarrationMs("中文四个字左右"), 1750);
  assert.equal(estimateNarrationMs("hello world"), 800);
});
