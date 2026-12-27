import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeProjectBundle, importProjectBundle } from "../server/bundle.ts";

test("bundle keeps generated assets and ASR sidecars", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-bundle-gen-src-"));
  const project = join(root, "demo");
  mkdirSync(join(project, "assets", "gen", "clip"), { recursive: true });
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "bundle gen",
    target: { url: "http://127.0.0.1/", viewport: { width: 640, height: 360 } },
    steps: [{ action: "media", kind: "video", src: "assets/gen/clip/c1.mp4", durationMs: 2000 }],
  }, null, 2));
  writeFileSync(join(project, "assets", "gen", "clip", "c1.mp4"), Buffer.from("fake-mp4-bytes"));
  writeFileSync(join(project, "assets", "gen", "clip", "c1.srt"), "1\n00:00:00,000 --> 00:00:01,000\nhi\n");
  writeFileSync(join(project, "assets", "gen", "clip", "asr.json"), JSON.stringify({ key: "abc", segments: [] }));
  const zip = await writeProjectBundle(project, join(root, "cache"), "demo");
  const outRoot = mkdtempSync(join(tmpdir(), "vs-bundle-gen-dst-"));
  const imported = await importProjectBundle(outRoot, zip, "restored");
  assert.ok(existsSync(join(imported.dir, "assets", "gen", "clip", "c1.mp4")));
  assert.ok(existsSync(join(imported.dir, "assets", "gen", "clip", "c1.srt")));
  assert.ok(existsSync(join(imported.dir, "assets", "gen", "clip", "asr.json")));
  assert.equal(readFileSync(join(imported.dir, "assets", "gen", "clip", "c1.srt"), "utf8").includes("hi"), true);
});
