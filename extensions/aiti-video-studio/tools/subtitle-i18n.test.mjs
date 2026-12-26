import test from "node:test";
import assert from "node:assert/strict";
import { applySceneLanguage, missingSegmentTranslations } from "../server/language.ts";
import { validateScene } from "../server/scene.ts";

function scene(subtitle) {
  return {
    name: "i18n",
    baseLanguage: "zh-CN",
    target: { url: "http://127.0.0.1/", viewport: { width: 640, height: 360 } },
    capture: { mode: "jpeg-stitch", fps: 10 },
    steps: [{ action: "media", kind: "image", src: "assets/x.png", durationMs: 3000, subtitle }],
  };
}

test("subtitle segment textI18n validates", () => {
  const ok = scene({ mode: "explicit", segments: [{ text: "第一句", textI18n: { "en-US": "First line" }, startMs: 0, endMs: 1000 }] });
  assert.equal(validateScene(ok).ok, true, validateScene(ok).errors.join("; "));
  const bad = scene({ mode: "explicit", segments: [{ text: "x", textI18n: { en: 42 }, startMs: 0, endMs: 1000 }] });
  assert.equal(validateScene(bad).ok, false);
});

test("applySceneLanguage localizes segment text", () => {
  const s = scene({ mode: "explicit", segments: [
    { text: "第一句", textI18n: { "en-US": "First line" }, startMs: 0, endMs: 1000 },
    { text: "第二句", startMs: 1000, endMs: 2000 },
  ] });
  const en = applySceneLanguage(s, "en-US");
  const segs = en.steps[0].subtitle.segments;
  assert.equal(segs[0].text, "First line");
  assert.equal(segs[1].text, "第二句");
});

test("missingSegmentTranslations counts declared but untranslated segments", () => {
  const s = scene({ mode: "explicit", segments: [
    { text: "a", textI18n: { "en-US": "A" }, startMs: 0, endMs: 500 },
    { text: "b", textI18n: { "zh-CN": "b" }, startMs: 500, endMs: 1000 },
  ] });
  assert.equal(missingSegmentTranslations(s, "en-US"), 1);
  assert.equal(missingSegmentTranslations(s, "zh-CN"), 0);
});
