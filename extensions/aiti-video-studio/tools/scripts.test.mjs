import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assertScriptsRunnable, getScriptTrust, listProjectScripts, resolveProjectScript, scriptsTreeHash, setScriptTrust,
  readProjectScript, writeProjectScript,
} from "../server/scripts.ts";
import { defaultScene, validateScene } from "../server/scene.ts";

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "video-script-test-"));
  mkdirSync(join(root, "scripts"), { recursive: true });
  return root;
}
function scriptScene(module = "scripts/hello.mjs") {
  const scene = defaultScene("x");
  scene.steps[0] = { action: "script", module, entry: "run", args: { name: "{{vars.name}}" } };
  return scene;
}

test("script action validates module/entry/args/timeout/check", () => {
  assert.deepEqual(validateScene(scriptScene()).errors, []);
  const bad = scriptScene("../outside.mjs");
  bad.steps[0] = { action: "script", module: "../outside.mjs" };
  assert.ok(validateScene(bad).errors.some((e) => e.includes("module")));
  const badTimeout = scriptScene();
  badTimeout.steps[0] = { action: "script", module: "scripts/a.mjs", timeoutMs: 100 };
  assert.ok(validateScene(badTimeout).errors.some((e) => e.includes("timeoutMs")));
});

test("project scripts list/hash/trust are content-bound", () => {
  const root = sandbox();
  try {
    writeFileSync(join(root, "scripts", "hello.mjs"), "export async function run() {}\n");
    const list = listProjectScripts(root);
    assert.deepEqual(list.map((s) => s.path), ["scripts/hello.mjs"]);
    const hash = scriptsTreeHash(root);
    assert.equal(getScriptTrust(root).trusted, false);
    setScriptTrust(root, true);
    assert.equal(getScriptTrust(root).trusted, true);
    writeFileSync(join(root, "scripts", "hello.mjs"), "export async function run() { return 1; }\n");
    const changed = getScriptTrust(root);
    assert.equal(changed.enabled, true);
    assert.equal(changed.trusted, false);
    assert.equal(changed.changed, true);
    assert.notEqual(hash, changed.currentHash);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("script path containment rejects traversal and escaping symlinks", () => {
  const root = sandbox();
  try {
    writeFileSync(join(root, "scripts", "hello.mjs"), "export default 1;\n");
    assert.ok(resolveProjectScript(root, "scripts/hello.mjs").endsWith("hello.mjs"));
    assert.throws(() => resolveProjectScript(root, "../scene.json"), /escapes|not found/);
    assert.throws(() => resolveProjectScript(root, "/etc/passwd"), /relative/);
    const outside = join(root, "outside.mjs");
    writeFileSync(outside, "x");
    symlinkSync(outside, join(root, "scripts", "link.mjs"));
    assert.throws(() => resolveProjectScript(root, "scripts/link.mjs"), /symlink/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("assertScriptsRunnable gates untrusted and missing scripts", () => {
  const root = sandbox();
  try {
    writeFileSync(join(root, "scripts", "hello.mjs"), "export async function run() {}\n");
    assert.throws(() => assertScriptsRunnable(root, scriptScene()), /not trusted/);
    setScriptTrust(root, true);
    assert.doesNotThrow(() => assertScriptsRunnable(root, scriptScene()));
    assert.throws(() => assertScriptsRunnable(root, scriptScene("scripts/missing.mjs")), /script not found/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("dynamic action validates resolver fields and is trust-gated", () => {
  const scene = defaultScene("dyn");
  scene.steps[0] = { action: "dynamic", module: "scripts/gen.mjs", entry: "run", maxSteps: 20 };
  assert.deepEqual(validateScene(scene).errors, []);
  scene.steps[0].maxSteps = 99;
  assert.ok(validateScene(scene).errors.some((e) => e.includes("maxSteps")));
  scene.steps[0] = { action: "dynamic", module: "../bad.mjs" };
  assert.ok(validateScene(scene).errors.some((e) => e.includes("module")));
  const root = sandbox();
  try {
    writeFileSync(join(root, "scripts", "gen.mjs"), "export async function run() { return { steps: [] }; }\n");
    const dynamicScene = defaultScene("dyn-trust");
    dynamicScene.steps[0] = { action: "dynamic", module: "scripts/gen.mjs", entry: "run" };
    assert.throws(() => assertScriptsRunnable(root, dynamicScene), /not trusted/);
    setScriptTrust(root, true);
    assert.doesNotThrow(() => assertScriptsRunnable(root, dynamicScene));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("script editor read/write invalidates trust", () => {
  const root = sandbox();
  try {
    writeFileSync(join(root, "scripts", "edit.mjs"), "export const x = 1;\n");
    setScriptTrust(root, true);
    assert.equal(getScriptTrust(root).trusted, true);
    const read = readProjectScript(root, "scripts/edit.mjs");
    assert.match(read.content, /export const x/);
    const w = writeProjectScript(root, "scripts/edit.mjs", "export const x = 2;\n");
    assert.equal(w.path, "scripts/edit.mjs");
    assert.equal(getScriptTrust(root).trusted, false);
    assert.match(readProjectScript(root, "scripts/edit.mjs").content, /x = 2/);
    assert.throws(() => writeProjectScript(root, "../escape.mjs", "x"), /escapes/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
