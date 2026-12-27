import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { writeProjectBundle, importProjectBundle } from "../server/bundle.ts";
import { defaultScene } from "../server/scene.ts";

test("project bundle round-trips scene/scripts/assets/blocks and excludes runs/auth", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "vs-bundle-"));
  const src = join(tmp, "src");
  mkdirSync(join(src, "scripts"), { recursive: true });
  mkdirSync(join(src, "assets"), { recursive: true });
  mkdirSync(join(src, "blocks"), { recursive: true });
  mkdirSync(join(src, "runs", "r1"), { recursive: true });
  mkdirSync(join(src, "auth"), { recursive: true });
  writeFileSync(join(src, "scene.json"), JSON.stringify(defaultScene("Bundle Demo")), "utf8");
  writeFileSync(join(src, "scripts", "hello.mjs"), "export const x = 1;\n");
  writeFileSync(join(src, "assets", "logo.svg"), "<svg/>");
  writeFileSync(join(src, "blocks", "custom.html"), "<div>hi</div>");
  writeFileSync(join(src, "runs", "r1", "raw.webm"), "no");
  writeFileSync(join(src, "auth", "state.json"), "secret");
  const zip = await writeProjectBundle(src, join(tmp, "cache"), "bundle-demo");
  const destRoot = join(tmp, "dest");
  mkdirSync(destRoot, { recursive: true });
  const r = await importProjectBundle(destRoot, zip, "Imported");
  try {
    assert.equal(existsSync(join(r.dir, "scene.json")), true);
    assert.equal(existsSync(join(r.dir, "scripts", "hello.mjs")), true);
    assert.equal(existsSync(join(r.dir, "assets", "logo.svg")), true);
    assert.equal(existsSync(join(r.dir, "blocks", "custom.html")), true);
    assert.equal(existsSync(join(r.dir, "runs", "r1", "raw.webm")), false);
    assert.equal(existsSync(join(r.dir, "auth", "state.json")), false);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});
