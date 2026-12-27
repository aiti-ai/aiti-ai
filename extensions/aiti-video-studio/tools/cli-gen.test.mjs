import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = new URL("../cli/aiti-video-studio.mjs", import.meta.url).pathname;

function run(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("CLI gen-run/gen-list/gen-pick work on a project", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-cli-gen-"));
  const project = join(root, "demo");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "CLI gen",
    target: { url: "http://127.0.0.1/", viewport: { width: 640, height: 360 }, headless: true },
    capture: { mode: "jpeg-stitch", fps: 10 },
    steps: [{ action: "ai-gen-image", id: "hero", prompt: "blue", count: 2, pick: "c1", durationMs: 800 }],
  }, null, 2));
  const env = { AITI_VS_DATA_ROOT: join(root, "data") };
  const run1 = await run(["gen-run", project, "hero", "--json"], env);
  assert.equal(run1.code, 0, run1.stderr);
  const meta = JSON.parse(run1.stdout.trim());
  assert.equal(meta.meta.candidates.length, 2);
  const list = await run(["gen-list", project, "hero", "--json"], env);
  assert.equal(list.code, 0, list.stderr);
  assert.equal(JSON.parse(list.stdout.trim()).meta.candidates.length, 2);
  const pick = await run(["gen-pick", project, "hero", "c2", "--json"], env);
  assert.equal(pick.code, 0, pick.stderr);
  assert.equal(JSON.parse(pick.stdout.trim()).meta.pick, "c2");
});
