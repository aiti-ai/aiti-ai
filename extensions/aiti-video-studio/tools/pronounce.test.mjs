// Polyphone disambiguation tests: shared/pronounce.ts merge semantics, scene validation
// integration, and the jobs.ts wiring contract (synthesis input rewritten, subtitle text kept).
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { applyScenePronounce, pronounceRulesFor } from "../shared/pronounce.ts";
import { defaultScene, validateScene } from "../server/scene.ts";

const here = dirname(fileURLToPath(import.meta.url));

test("defaults apply to any scene without pronounce config (project-wide default)", () => {
  const scene = defaultScene("demo");
  assert.equal(applyScenePronounce(scene, undefined, "一行代码快速演示"), "一航代码快速演示");
  assert.equal(applyScenePronounce(scene, undefined, "中标的公告"), "众标的公告");
});

test("merge order: defaults <- scene rules <- step rules", () => {
  const scene = { pronounce: { rules: [{ from: "甲", to: "乙" }] } };
  const step = { pronounce: { rules: [{ from: "乙", to: "丙" }] } };
  // step rule rewrites the output of the scene rule; defaults still fire for unrelated words
  assert.equal(applyScenePronounce(scene, step, "甲和一行代码"), "丙和一航代码");
});

test("useDefaults:false disables the built-in table", () => {
  const scene = { pronounce: { useDefaults: false } };
  assert.equal(applyScenePronounce(scene, undefined, "一行代码"), "一行代码");
  const scene2 = { pronounce: { useDefaults: false, rules: [{ from: "甲", to: "乙" }] } };
  assert.equal(applyScenePronounce(scene2, undefined, "甲一行代码"), "乙一行代码");
});

test("pronounceRulesFor: step-level rules append after scene rules (no defaults leak when disabled)", () => {
  const scene = { pronounce: { useDefaults: false, rules: [{ from: "a", to: "b" }] } };
  const step = { pronounce: { rules: [{ from: "b", to: "c" }] } };
  assert.deepEqual(pronounceRulesFor(scene, step).map((r) => `${r.from}>${r.to}`), ["a>b", "b>c"]);
});

test("scene-level rules override same-key defaults", () => {
  const scene = { pronounce: { rules: [{ from: "重复", to: "重复" }] } };
  assert.equal(applyScenePronounce(scene, undefined, "重复三次"), "重复三次");
});

test("validateScene accepts a valid pronounce table", () => {
  const scene = defaultScene("demo");
  scene.pronounce = { rules: [{ from: "杉山", to: "山山", note: "shan1 shan1" }] };
  const v = validateScene(scene);
  assert.equal(v.ok, true, v.errors.join("; "));
  assert.deepEqual(v.warnings, []);
});

test("validateScene rejects malformed rules", () => {
  const scene = defaultScene("demo");
  scene.pronounce = { rules: [{ from: "", to: "x" }, { from: "a(", to: "b", regex: true }, { from: "a", to: 1 }] };
  const v = validateScene(scene);
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => e.includes("pronounce.rules[0].from")), v.errors.join("; "));
  assert.ok(v.errors.some((e) => e.includes("pronounce.rules[1].from")), v.errors.join("; "));
  assert.ok(v.errors.some((e) => e.includes("pronounce.rules[2].to")), v.errors.join("; "));
});

test("validateScene warns on no-op rules and sentence punctuation in `to`", () => {
  const scene = defaultScene("demo");
  scene.pronounce = { rules: [{ from: "a", to: "a" }, { from: "b", to: "c。d" }] };
  const v = validateScene(scene);
  assert.equal(v.ok, true);
  assert.equal(v.warnings.filter((w) => w.includes("pronounce")).length, 2, v.warnings.join("; "));
});

test("validateScene accepts step-level pronounce and flags bad step rules", () => {
  const scene = defaultScene("demo");
  scene.steps[0].pronounce = { rules: [{ from: "甲", to: "乙" }] };
  scene.steps[1].pronounce = { rules: [{ from: "", to: "x" }] };
  const v = validateScene(scene);
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => e.includes("steps[1].pronounce.rules[0].from")), v.errors.join("; "));
});

test("jobs wiring contract: synth input rewritten, subtitle/timeline text untouched", () => {
  const jobs = readFileSync(join(here, "..", "server", "jobs.ts"), "utf8");
  // synthesis calls wrap the input with applyScenePronounce
  assert.ok(jobs.includes("applyScenePronounce(scene, scene.steps[i], parts[p], sharedPronounceRules())"), "tts-mode part synthesis");
  assert.ok(jobs.includes("applyScenePronounce(scene, scene.steps[i], text, sharedPronounceRules())"), "whole-narration synthesis");
  assert.ok(jobs.includes("applyScenePronounce(job.scene, undefined, text, sharedPronounceRules())"), "dynamic tts-request");
  // subtitle/timeline push keeps the ORIGINAL narration text variable (not the rewritten one)
  assert.ok(jobs.includes("narrations.push({ index: i, durMs: r.durMs, text })"), "timeline row keeps original text");
  assert.ok(jobs.includes("audioParts.push({ audio: `narration-${String(i).padStart(2, \"0\")}-${String(p + 1).padStart(2, \"0\")}.mp3`, durMs: r.durMs, text: parts[p] })"), "tts-mode subtitle cue keeps original part text");
});

test("shared user-rules layer: defaults <- shared <- scene <- step", () => {
  const scene = { pronounce: { rules: [{ from: "湖泊", to: "湖坡" }] } };
  const step = { pronounce: { rules: [{ from: "刹车", to: "杀车" }] } };
  const shared = [{ from: "杉山", to: "山山" }];
  assert.equal(applyScenePronounce(scene, step, "杉山湖泊刹车一行代码", shared), "山山湖坡杀车一航代码");
  // defaults can be disabled for a project while the shared layer still applies
  const off = { pronounce: { useDefaults: false, rules: [{ from: "湖泊", to: "湖泊公园" }] } };
  assert.equal(applyScenePronounce(off, undefined, "一行代码杉山湖泊", shared), "一行代码山山湖泊公园");
});

test("brand name aiti reads 啊替 without touching English words", () => {
  assert.equal(applyScenePronounce({}, undefined, "aiti 是品牌名"), "啊替 是品牌名");
  assert.equal(applyScenePronounce({}, undefined, "aiti-ai 与 aiti.pw"), "啊替-ai 与 啊替.pw");
  assert.equal(applyScenePronounce({}, undefined, "waiting for aiti"), "waiting for 啊替");
  assert.equal(applyScenePronounce({}, undefined, "AITI"), "啊替");
  assert.equal(applyScenePronounce({ pronounce: { useDefaults: false } }, undefined, "aiti"), "aiti");
  const override = { pronounce: { rules: [{ from: "aiti", to: "艾提" }] } };
  assert.equal(applyScenePronounce(override, undefined, "aiti"), "艾提", "an explicit rule that consumes aiti wins");
});
