import assert from "node:assert/strict";
import test from "node:test";
import { applySceneLanguage, missingTranslations, sceneLanguages } from "../server/language.ts";
import { defaultScene, validateScene } from "../server/scene.ts";
import { sceneForTemplate } from "../server/templates.ts";
import { defaultVoiceForLanguage, isKnownDefaultVoice, languageLabel, normalizeLanguage } from "../shared/languages.ts";

test("language presets map edge voices and labels", () => {
  assert.equal(languageLabel("en-US"), "English");
  assert.equal(defaultVoiceForLanguage("en-US"), "en-US-AriaNeural");
  assert.equal(defaultVoiceForLanguage("ja-JP"), "ja-JP-NanamiNeural");
  assert.equal(normalizeLanguage("xx-YY"), "xx-YY");
  assert.equal(normalizeLanguage("bad lang"), "zh-CN");
  assert.equal(isKnownDefaultVoice("zh-CN-XiaoxiaoNeural"), true);
  assert.equal(isKnownDefaultVoice("my-custom-voice"), false);
});

test("applySceneLanguage resolves narration, prompt, overlay and voice", () => {
  const scene = defaultScene("demo", undefined, "en-US");
  scene.steps[2].overlay = { type: "callout", text: "中文提示", i18n: { "en-US": { text: "English callout" } } };
  scene.steps[2].promptI18n = { "en-US": "English prompt" };
  const run = applySceneLanguage(scene, "en-US");
  assert.equal(run.language, "en-US");
  assert.equal(run.baseLanguage, "zh-CN");
  assert.equal(run.steps[0].narration, "Open the target page");
  assert.equal(run.steps[2].overlay.text, "English callout");
  assert.equal(run.steps[2].prompt, "English prompt");
  assert.equal(run.tts.voice, "en-US-AriaNeural");
  assert.equal(run.subtitle.lang, "en-US");
});

test("applySceneLanguage localizes step.text via textI18n", () => {
  const scene = defaultScene("demo");
  const typed = scene.steps.find((s) => typeof s.text === "string") || scene.steps[0];
  typed.text = "启动服务";
  typed.textI18n = { "en-US": "Start the service" };
  assert.equal(applySceneLanguage(scene, "en-US").steps[scene.steps.indexOf(typed)].text, "Start the service");
  assert.equal(applySceneLanguage(scene, "zh-CN").steps[scene.steps.indexOf(typed)].text, "启动服务");
});

test("missing translations fall back to the base language; custom voice is preserved", () => {
  const scene = defaultScene("demo");
  scene.language = "en-US";
  scene.steps[0].narrationI18n = {};
  scene.steps[1].narrationI18n = {};
  scene.steps[2].narrationI18n = {};
  scene.steps[3].narrationI18n = {};
  scene.tts = { ...(scene.tts || {}), voice: "my-custom-voice" };
  const run = applySceneLanguage(scene, "en-US");
  assert.equal(run.steps[0].narration, "打开目标页面");
  assert.equal(run.tts.voice, "my-custom-voice");
  assert.equal(missingTranslations(scene, "en-US"), 4);
  assert.ok(sceneLanguages(scene).includes("en-US"));
});

test("templates ship English translations and validate", () => {
  const scene = sceneForTemplate("t", "landing", undefined, "natural", "en-US");
  assert.equal(scene.language, "en-US");
  assert.ok(scene.steps.every((s) => s.narrationI18n?.["en-US"] || s.action === "screenshot"));
  assert.equal(scene.steps[2].overlay.i18n["en-US"].title, "Title goes here");
  const run = applySceneLanguage(scene, "en-US");
  assert.match(run.steps[2].narration, /value/i);
  assert.equal(run.steps[2].overlay.title, "Title goes here");
  assert.deepEqual(validateScene(scene).errors, []);
});

test("validation rejects malformed language maps", () => {
  const scene = defaultScene("x");
  scene.steps[0].narrationI18n = { "en-US": 42 };
  const v = validateScene(scene);
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => e.includes("narrationI18n.en-US")));
});
