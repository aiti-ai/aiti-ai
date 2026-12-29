/**
 * store.test — project layout, scene persistence, path-safety (tmp dir sandbox).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, existsSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  studioRoot, projectDir, slugify, listProjects, createProject,
  readSceneFile, writeSceneFile, loadValidatedScene, listRuns, resolveRunDir,
} from "../server/store.ts";
import { cacheKeyFor, cleanupCache } from "../server/tts.ts";

function sandbox() {
  return mkdtempSync(join(tmpdir(), "video-studio-test-"));
}

test("slugify keeps ids path-safe", () => {
  assert.equal(slugify("My Demo! 场景一"), "my-demo");
  assert.equal(slugify("///"), "demo");
  assert.equal(slugify("a_b.c"), "a-b-c");
});

test("createProject writes a validating scene template", () => {
  const root = sandbox();
  try {
    const { id } = createProject(root, "Happy Path");
    assert.ok(existsSync(join(studioRoot(root), id, "scene.json")));
    const raw = JSON.parse(readFileSync(join(studioRoot(root), id, "scene.json"), "utf8"));
    assert.equal(raw.aitiFormat, "video-studio-scene@2");
    const scene = loadValidatedScene(projectDir(root, id));
    assert.equal(scene.name, "Happy Path");
    const list = listProjects(root);
    assert.equal(list.length, 1);
    assert.equal(list[0].id, id);
    assert.equal(list[0].name, "Happy Path");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("writeSceneFile rejects invalid scenes; accepts good ones", () => {
  const root = sandbox();
  try {
    const { id } = createProject(root, "s");
    const dir = projectDir(root, id);
    assert.throws(() => writeSceneFile(dir, { name: "broken" }), /steps/);
    // legacy input without aitiFormat gains the marker on write
    writeSceneFile(dir, { name: "legacy", target: { url: "https://example.com/", viewport: { width: 1280, height: 720 } }, steps: [{ action: "wait", ms: 50 }] });
    const raw = JSON.parse(readFileSync(join(dir, "scene.json"), "utf8"));
    assert.equal(raw.aitiFormat, "video-studio-scene@2");
    assert.equal(raw.name, "legacy");
    assert.equal(loadValidatedScene(dir).steps.length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("resolveRunDir blocks traversal and unknown runs", () => {
  const root = sandbox();
  try {
    const { id } = createProject(root, "s");
    const dir = projectDir(root, id);
    mkdirSync(join(dir, "runs", "r1"), { recursive: true });
    assert.equal(resolveRunDir(dir, "r1"), join(dir, "runs", "r1"));
    assert.equal(resolveRunDir(dir, "../scene.json"), null);
    assert.equal(resolveRunDir(dir, "a/b"), null);
    assert.equal(resolveRunDir(dir, "nope"), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("listRuns reports artifact presence", () => {
  const root = sandbox();
  try {
    const { id } = createProject(root, "s");
    const rd = join(projectDir(root, id), "runs", "20260101-000000-ab");
    mkdirSync(rd, { recursive: true });
    writeFileSync(join(rd, "raw.webm"), "v");
    writeFileSync(join(rd, "final.srt"), "");
    const runs = listRuns(projectDir(root, id));
    assert.equal(runs.length, 1);
    assert.equal(runs[0].hasVideo, true);
    assert.equal(runs[0].hasMp4, false);
    assert.equal(runs[0].hasTimeline, false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("readSceneFile throws on missing project", () => {
  const root = sandbox();
  try {
    assert.throws(() => readSceneFile(projectDir(root, "ghost")), /not found/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("tts cache key deterministic + cleanup drops expired and empty files", () => {
  const k1 = cacheKeyFor("hello", "zh-CN-XiaoxiaoNeural", "+0%", "+0Hz");
  const k2 = cacheKeyFor("hello", "zh-CN-XiaoxiaoNeural", "+0%", "+0Hz");
  const k3 = cacheKeyFor("hello", "zh-CN-XiaoxiaoNeural", "+10%", "+0Hz");
  assert.equal(k1, k2);
  assert.notEqual(k1, k3);

  const dir = mkdtempSync(join(tmpdir(), "demo-tts-test-"));
  try {
    const old = join(dir, "a.mp3");
    writeFileSync(old, "old");
    utimesSync(old, new Date(Date.now() - 31 * 24 * 3600 * 1000), new Date(Date.now() - 31 * 24 * 3600 * 1000));
    const empty = join(dir, "b.mp3");
    writeFileSync(empty, "");
    const fresh = join(dir, "c.mp3");
    writeFileSync(fresh, "fresh");
    const junk = join(dir, "notes.txt");
    writeFileSync(junk, "keep me");
    const r = cleanupCache(dir);
    assert.equal(r.cleaned, 2); // expired + empty
    assert.ok(!existsSync(old));
    assert.ok(!existsSync(empty));
    assert.ok(existsSync(fresh));
    assert.ok(existsSync(junk)); // non-mp3 untouched
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
