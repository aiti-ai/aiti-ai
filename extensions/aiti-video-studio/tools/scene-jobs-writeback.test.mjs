/**
 * scene-jobs-writeback.test — P2-A: ai-fix write-back patches the scene file
 * the run actually loaded (variant *.json), not a hardcoded scene.json.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeBackPatch } from "../server/jobs.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "video-studio-writeback-"));
  const project = join(dir, "proj");
  const runs = join(project, "runs", "run-1");
  mkdirSync(runs, { recursive: true });
  const scene = { name: "variant", target: { url: "https://example.com" }, steps: [{ action: "goto", url: "https://example.com", selector: "#old" }] };
  writeFileSync(join(project, "scene-e2e.json"), JSON.stringify(scene, null, 2), "utf8");
  writeFileSync(join(project, "scene.json"), JSON.stringify({ name: "main", target: { url: "https://example.com" }, steps: [{ action: "goto", url: "https://example.com", selector: "#main" }] }, null, 2), "utf8");
  return { project, runs };
}

test("write-back patches the variant scene file the run loaded", () => {
  const { project, runs } = fixture();
  try {
    const ok = writeBackPatch({ runDir: runs, sceneFile: "scene-e2e.json" }, 0, { selector: "#patched" });
    assert.equal(ok, true);
    const variant = JSON.parse(readFileSync(join(project, "scene-e2e.json"), "utf8"));
    assert.equal(variant.steps[0].selector, "#patched");
    // main scene.json untouched
    const main = JSON.parse(readFileSync(join(project, "scene.json"), "utf8"));
    assert.equal(main.steps[0].selector, "#main");
  } finally { rmSync(join(project, ".."), { recursive: true, force: true }); }
});

test("write-back defaults to scene.json when the job has no sceneFile", () => {
  const { project, runs } = fixture();
  try {
    const ok = writeBackPatch({ runDir: runs }, 0, { selector: "#main-patched" });
    assert.equal(ok, true);
    const main = JSON.parse(readFileSync(join(project, "scene.json"), "utf8"));
    assert.equal(main.steps[0].selector, "#main-patched");
    const variant = JSON.parse(readFileSync(join(project, "scene-e2e.json"), "utf8"));
    assert.equal(variant.steps[0].selector, "#old");
  } finally { rmSync(join(project, ".."), { recursive: true, force: true }); }
});

test("write-back rejects out-of-range steps and invalid results", () => {
  const { project, runs } = fixture();
  try {
    assert.equal(writeBackPatch({ runDir: runs, sceneFile: "scene-e2e.json" }, 99, { selector: "#x" }), false);
    // a patch that would break the scene schema is refused (validateScene gate)
    assert.equal(writeBackPatch({ runDir: runs, sceneFile: "scene-e2e.json" }, 0, { action: "no-such-action" }), false);
    assert.equal(writeBackPatch({ runDir: "" }, 0, {}), false);
  } finally { rmSync(join(project, ".."), { recursive: true, force: true }); }
});
