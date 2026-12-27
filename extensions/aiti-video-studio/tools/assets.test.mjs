import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assetUsageByStep, deleteProjectAsset, listProjectAssets, renderAssetThumb,
  replaceProjectAsset, trimProjectAsset,
} from "../server/assets.ts";

const hasFfmpeg = (() => { try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); return true; } catch { return false; } })();

function project() {
  const root = mkdtempSync(join(tmpdir(), "vs-assets-"));
  mkdirSync(join(root, "assets", "sub"), { recursive: true });
  mkdirSync(join(root, "assets", ".trash"), { recursive: true });
  writeFileSync(join(root, "assets", "cover.png"), Buffer.from("89504e470d0a1a0a", "hex"));
  writeFileSync(join(root, "assets", "voice.mp3"), Buffer.alloc(1024));
  writeFileSync(join(root, "assets", "sub", "captions.srt"), "1\n00:00:00,000 --> 00:00:01,000\nhi\n");
  writeFileSync(join(root, "assets", ".trash", "old.png"), Buffer.from("89504e470d0a1a0a", "hex"));
  return root;
}

test("asset usage maps scene steps and ignores non-assets", () => {
  const usage = assetUsageByStep({
    steps: [
      { action: "media", src: "assets/cover.png" },
      { action: "media", src: "./assets/sub/captions.srt", poster: "https://example.test/a.png" },
      { action: "click", target: "assets/cover.png" },
    ],
  });
  assert.deepEqual(usage.get("assets/cover.png"), [0, 2]);
  assert.deepEqual(usage.get("assets/sub/captions.srt"), [1]);
});

test("listProjectAssets reports metadata, kind and usage; skips dot dirs", () => {
  const root = project();
  try {
    const rows = listProjectAssets(root, { steps: [{ action: "media", src: "assets/cover.png" }] });
    assert.deepEqual(rows.map((r) => r.path), ["assets/cover.png", "assets/sub/captions.srt", "assets/voice.mp3"]);
    assert.equal(rows[0].kind, "image");
    assert.equal(rows[0].usage[0], 0);
    assert.equal(rows[1].kind, "subtitle");
    assert.equal(rows[2].kind, "audio");
    assert.ok(rows.every((r) => !r.path.includes(".trash")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("listProjectAssets ignores symlinks", () => {
  const root = project();
  try {
    const outside = join(root, "outside.png");
    writeFileSync(outside, Buffer.from("89504e470d0a1a0a", "hex"));
    symlinkSync(outside, join(root, "assets", "link.png"));
    const rows = listProjectAssets(root);
    assert.ok(!rows.some((r) => r.path.endsWith("link.png")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("trimProjectAsset cuts audio into a new asset", { skip: !hasFfmpeg ? "needs ffmpeg" : false }, async () => {
  const root = project();
  try {
    const src = join(root, "assets", "tone.wav");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", src], { stdio: "ignore" });
    const out = await trimProjectAsset(root, "assets/tone.wav", 500, 1500);
    assert.match(out.path, /^assets\/tone-trim-500-1500\.wav$/);
    assert.ok(existsSync(join(root, out.path)));
    const dur = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", join(root, out.path)], { encoding: "utf8" }).trim());
    assert.ok(dur > 0.8 && dur < 1.3, `trimmed duration ${dur}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("renderAssetThumb caches a jpeg for an image", { skip: !hasFfmpeg ? "needs ffmpeg" : false }, async () => {
  const root = project();
  try {
    const png = join(root, "assets", "real.png");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=320x180:d=1", "-frames:v", "1", png], { stdio: "ignore" });
    const out = await renderAssetThumb(root, "assets/real.png", join(root, ".cache"), 160);
    assert.ok(existsSync(out));
    assert.equal(await renderAssetThumb(root, "assets/real.png", join(root, ".cache"), 160), out);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("replaceProjectAsset keeps the path and overwrites bytes", () => {
  const root = project();
  try {
    const before = listProjectAssets(root).find((r) => r.path === "assets/cover.png");
    const out = replaceProjectAsset(root, "assets/cover.png", Buffer.alloc(64, 7));
    assert.equal(out.path, "assets/cover.png");
    assert.equal(out.size, 64);
    const after = listProjectAssets(root).find((r) => r.path === "assets/cover.png");
    assert.ok(after.mtimeMs >= before.mtimeMs);
    assert.throws(() => replaceProjectAsset(root, "../outside.png", Buffer.alloc(1)), /asset not found/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("deleteProjectAsset falls back to assets/.trash when trash CLIs are missing", async () => {
  const root = project();
  const oldPath = process.env.PATH;
  try {
    process.env.PATH = "/nonexistent-vs-test-bin";
    const out = await deleteProjectAsset(root, "assets/cover.png");
    assert.equal(out.trashedTo, "assets/.trash/" + out.trashedTo.split("/").pop());
    assert.ok(existsSync(join(root, out.trashedTo)));
    assert.ok(!existsSync(join(root, "assets", "cover.png")));
  } finally {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    rmSync(root, { recursive: true, force: true });
  }
});
