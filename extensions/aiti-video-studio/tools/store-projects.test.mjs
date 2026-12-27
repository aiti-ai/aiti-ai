/**
 * store-projects — rename / duplicate / templates / cleanup / system trash.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createProject, createProjectFromTemplate, renameProject, duplicateProject,
  deleteProject, listProjects, projectDir, cleanupTemp, cleanupRuns, listRuns, loadValidatedScene,
} from "../server/store.ts";
import { validateScene } from "../server/scene.ts";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "demo-store-"));
  const state = join(root, "state");
  const xdg = join(root, "xdg");
  process.env.XDG_DATA_HOME = xdg;
  return { root, state, xdg };
}

test("createProject dedupes ids instead of reusing a directory", () => {
  const { state } = setup();
  const a = createProject(state, "My Demo");
  const b = createProject(state, "My Demo");
  assert.notEqual(a.id, b.id);
  assert.equal(a.id, "my-demo");
  assert.equal(b.id, "my-demo-2");
  assert.equal(listProjects(state).length, 2);
});

test("renameProject updates name and optionally migrates the id (runs included)", () => {
  const { state } = setup();
  const { id } = createProject(state, "Rename Me");
  mkdirSync(join(projectDir(state, id), "runs", "20260101-000000-aaaa"), { recursive: true });
  const r = renameProject(state, id, { name: "Renamed", newId: "renamed-id" });
  assert.equal(r.id, "renamed-id");
  assert.equal(r.name, "Renamed");
  assert.ok(existsSync(join(projectDir(state, "renamed-id"), "runs", "20260101-000000-aaaa")));
  assert.ok(!existsSync(projectDir(state, id)));
  assert.throws(() => renameProject(state, "renamed-id", { newId: "bad id!" }), /newId/);
});

test("duplicateProject copies scene/auth/assets/blocks but not runs", () => {
  const { state } = setup();
  const { id } = createProject(state, "Source Demo");
  const dir = projectDir(state, id);
  mkdirSync(join(dir, "auth"), { recursive: true });
  writeFileSync(join(dir, "auth", "state.json"), "{}");
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "assets", "bgm.mp3"), "x");
  mkdirSync(join(dir, "blocks"), { recursive: true });
  writeFileSync(join(dir, "blocks", "card.html"), "<div>hi</div>");
  mkdirSync(join(dir, "runs", "r1"), { recursive: true });
  const copy = duplicateProject(state, id, "Source Copy");
  const cdir = projectDir(state, copy.id);
  assert.ok(existsSync(join(cdir, "auth", "state.json")));
  assert.ok(existsSync(join(cdir, "assets", "bgm.mp3")));
  assert.ok(existsSync(join(cdir, "blocks", "card.html")));
  assert.equal(listRuns(cdir).length, 0);
});

test("templates produce valid scenes (all template ids)", () => {
  for (const [tpl, expect] of [["landing", "steps"], ["tour", "steps"], ["mobile", "isMobile"], ["decide", "vars"], ["guide", "interaction"]]) {
    const { state } = setup();
    const { id, dir } = createProjectFromTemplate(state, `Tpl ${tpl}`, tpl, "http://127.0.0.1:9/");
    const raw = JSON.parse(readFileSync(join(dir, "scene.json"), "utf8"));
    const v = validateScene(raw);
    assert.equal(v.ok, true, `${tpl}: ${v.errors.join("; ")}`);
    if (expect === "isMobile") assert.equal(raw.target.isMobile, true);
    if (expect === "vars") assert.ok(raw.vars && "appName" in raw.vars);
    if (expect === "interaction") assert.equal(raw.interaction.pauseCapture, false);
    assert.equal(listProjects(state)[0].id, id);
  }
});

test("cleanupTemp removes regenerable files; cleanupRuns trashes old runs", () => {
  const { state, xdg } = setup();
  const { id } = createProject(state, "Cleanup Demo");
  const run = join(projectDir(state, id), "runs", "r1");
  mkdirSync(join(run, "shots"), { recursive: true });
  writeFileSync(join(run, "pass-a.mp4"), "x".repeat(100));
  writeFileSync(join(run, "frame.png"), "x".repeat(50));
  writeFileSync(join(run, "final.mp4"), "keep");
  writeFileSync(join(run, "timeline.json"), "{}");
  writeFileSync(join(run, "shots", "a.png"), "x");
  const r = cleanupTemp(state, id, "r1", true);
  assert.ok(r.bytes >= 150);
  assert.ok(!existsSync(join(run, "pass-a.mp4")));
  assert.ok(!existsSync(join(run, "frame.png")));
  assert.ok(!existsSync(join(run, "shots")));
  assert.ok(existsSync(join(run, "final.mp4")));

  mkdirSync(join(projectDir(state, id), "runs", "r2"), { recursive: true });
  mkdirSync(join(projectDir(state, id), "runs", "r3"), { recursive: true });
  const moved = cleanupRuns(state, id, 1);
  assert.equal(moved.moved.length, 2);
  assert.equal(listRuns(projectDir(state, id)).length, 1);
  assert.ok(existsSync(join(xdg, "Trash", "files")));
});

test("deleteProject moves the whole project into the system trash", () => {
  const { state, xdg } = setup();
  const { id } = createProject(state, "Trash Me");
  const r = deleteProject(state, id);
  assert.equal(r.ok, true);
  assert.ok(!existsSync(projectDir(state, id)));
  const files = readdirSync(join(xdg, "Trash", "files"));
  assert.ok(files.some((f) => f.startsWith(`${id}-`)));
  assert.ok(readdirSync(join(xdg, "Trash", "info")).some((f) => f.endsWith(".trashinfo")));
});

test("store accepts an Argo scenes manifest as scene.json (normalized)", () => {
  const { state } = setup();
  const { id } = createProject(state, "Argo Drop");
  const dir = projectDir(state, id);
  writeFileSync(join(dir, "scene.json"), JSON.stringify([
    { scene: "intro", text: "欢迎", overlay: { type: "callout", text: "hi" } },
    { scene: "outro", text: "结束" },
  ]), "utf8");
  const scene = loadValidatedScene(dir);
  assert.equal(scene.steps.length, 2);
  assert.equal(scene.steps[0].action, "wait");
  assert.equal(scene.steps[0].narration, "欢迎");
});

test("project id path safety (traversal rejected)", () => {
  const { state } = setup();
  for (const bad of ["../etc", "a/b", "", ".", "a b"]) {
    assert.throws(() => projectDir(state, bad), /invalid project id/);
  }
  assert.ok(projectDir(state, "good-id").endsWith("/video-studio/good-id"));
  // stray invalid directory names are ignored by the project list
  const root = join(state, "video-studio");
  mkdirSync(join(root, "bad id"), { recursive: true });
  writeFileSync(join(root, "bad id", "scene.json"), "{}");
  assert.ok(!listProjects(state).some((p) => p.id === "bad id"));
});
