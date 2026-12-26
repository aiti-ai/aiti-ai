import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateScene } from "../server/scene.ts";
import { expandIncludes, includeProjectDir, resolveIncludeProjectDir } from "../server/includes.ts";

function baseScene(steps, extra = {}) {
  return { name: "includes", target: { url: "https://example.com/", headless: true }, steps, ...extra };
}

test("include validates its fields", () => {
  let v = validateScene(baseScene([{ action: "include", project: "s1/e00-intro" }]));
  assert.equal(v.ok, true, v.errors.join("\n"));

  v = validateScene(baseScene([{ action: "include" }]));
  assert.equal(v.ok, false);
  assert.match(v.errors.join("\n"), /project: non-empty/);

  v = validateScene(baseScene([{ action: "include", project: "/abs/path" }]));
  assert.equal(v.ok, false);
  assert.match(v.errors.join("\n"), /project: relative/);

  v = validateScene(baseScene([{ action: "include", project: "s1/x", run: "nope" }]));
  assert.equal(v.ok, false);
  assert.match(v.errors.join("\n"), /run: "latest" or a run id/);

  v = validateScene(baseScene([{ action: "include", project: "s1/x", audioVolume: 2 }]));
  assert.equal(v.ok, false);
  assert.match(v.errors.join("\n"), /audioVolume: 0\.\.1/);

  v = validateScene(baseScene([{ action: "include", project: "s1/x" }], { surface: "desktop", target: {} }));
  assert.equal(v.ok, false);
  assert.match(v.errors.join("\n"), /surface=desktop requires/);
});

test("includeProjectDir rejects traversal", () => {
  const root = "/tmp/vs-root";
  assert.equal(includeProjectDir(root, "ws/proj"), "/tmp/vs-root/ws/proj");
  assert.throws(() => includeProjectDir(root, "../etc"), /invalid project id/);
  assert.throws(() => includeProjectDir(root, "/abs"), /invalid project id/);
  assert.throws(() => includeProjectDir(root, "ws/../../x"), /invalid project id/);
});

function hasFfmpeg() {
  try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); return true; } catch { return false; }
}

test("resolveIncludeProjectDir resolves project-relative nested scenes before workspace keys", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-inc-rel-"));
  try {
    const master = join(root, "master");
    const nested = join(master, "film-src", "intro");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "scene.json"), "{}", "utf8");
    const single = join(master, "local-child");
    mkdirSync(single, { recursive: true });
    writeFileSync(join(single, "scene.json"), "{}", "utf8");
    let fallbackCalls = 0;
    const fallback = (id) => { fallbackCalls += 1; return join(root, "workspace", id); };
    assert.equal(resolveIncludeProjectDir(master, "film-src/intro", fallback), nested);
    assert.equal(resolveIncludeProjectDir(master, "local-child", fallback), single);
    assert.equal(fallbackCalls, 0);
    assert.equal(resolveIncludeProjectDir(master, "w-12345678/project", fallback), join(root, "workspace", "w-12345678/project"));
    assert.equal(resolveIncludeProjectDir(master, "managed-id", fallback), join(root, "workspace", "managed-id"));
    assert.equal(fallbackCalls, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("expandIncludes avoids carrying SRT for a child with burned captions (subtitles auto/none/always)", async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-inc-sub-"));
  try {
    const master = join(root, "master");
    mkdirSync(master, { recursive: true });
    const child = join(root, "studio", "s1", "film-child");
    const runId = "20261216-120000-sub1";
    const runDir = join(child, "runs", runId);
    mkdirSync(runDir, { recursive: true });
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=black:s=160x90:d=0.2", "-pix_fmt", "yuv420p", join(runDir, "final.mp4")]);
    writeFileSync(join(runDir, "final.srt"), "1\n00:00:00,000 --> 00:00:00,180\ncaptioned\n", "utf8");
    writeFileSync(join(child, "scene.json"), JSON.stringify({ surface: "film", subtitle: { style: "bottom-bar" }, steps: [] }), "utf8");
    const make = (step) => baseScene([{ action: "include", project: "s1/film-child", run: runId, ...step }]);
    const expand = (step) => expandIncludes({ resolveProjectDir: (id) => join(root, "studio", id), masterDir: master, runDir: master, scene: make(step), mode: "check", cliPath: "/nonexistent/cli.mjs" });
    const auto = await expand({});
    assert.equal(auto.included[0].subtitleFile, null);
    const always = await expand({ subtitles: "always" });
    assert.ok(always.included[0].subtitleFile && existsSync(always.included[0].absSubtitle));
    const none = await expand({ subtitles: "none" });
    assert.equal(none.included[0].subtitleFile, null);
    // A child that explicitly disabled burning carries its sidecar automatically.
    writeFileSync(join(child, "scene.json"), JSON.stringify({ surface: "browser", subtitle: { mode: "off" }, steps: [] }), "utf8");
    const off = await expand({});
    assert.ok(off.included[0].subtitleFile && existsSync(off.included[0].absSubtitle));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("expandIncludes turns a recorded sub-scene into a media step", { skip: !hasFfmpeg() && "ffmpeg not on PATH" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-inc-"));
  const master = join(root, "master");
  mkdirSync(master, { recursive: true });
  const child = join(root, "studio", "s1", "child");
  const runId = "20261216-120000-abcd";
  const runDir = join(child, "runs", runId);
  mkdirSync(runDir, { recursive: true });
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=black:s=160x90:d=0.5", "-pix_fmt", "yuv420p", join(runDir, "final.mp4")]);
  writeFileSync(join(runDir, "final.srt"), "1\n00:00:00,000 --> 00:00:00,400\nhello\n", "utf8");
  writeFileSync(join(runDir, "meta.json"), JSON.stringify({ language: "zh-CN" }), "utf8");

  const scene = baseScene([
    { action: "goto", url: "https://example.com/" },
    { action: "include", project: "s1/child", run: "latest", id: "seg" },
  ]);
  const res = await expandIncludes({ resolveProjectDir: (id) => join(root, "studio", id), masterDir: master, runDir: master, scene, mode: "check", cliPath: "/nonexistent/cli.mjs" });
  const step = res.scene.steps[1];
  assert.equal(step.action, "media");
  assert.equal(step.kind, "video");
  assert.equal(step.src, "assets/includes/s1__child-20261216-120000-abcd.mp4");
  assert.ok(step.durationMs >= 400 && step.durationMs <= 700, `duration ${step.durationMs}`);
  assert.equal(step.audioVolume, 1);
  assert.ok(existsSync(join(master, step.src)));
  assert.equal(res.included.length, 1);
  assert.equal(res.included[0].runId, runId);
  assert.equal(res.included[0].language, "zh-CN");
  assert.equal(res.included[0].subtitleFile, "assets/includes/s1__child-20261216-120000-abcd.srt");

  // missing run -> explicit error, not a silent skip
  await assert.rejects(
    expandIncludes({ resolveProjectDir: (id) => join(root, "studio", id), masterDir: master, runDir: master, scene: baseScene([{ action: "include", project: "s1/child", run: "20261216-000000-zzzz" }]), mode: "check", cliPath: "/nonexistent/cli.mjs" }),
    /run 20261216-000000-zzzz not found/,
  );
  rmSync(root, { recursive: true, force: true });
});
