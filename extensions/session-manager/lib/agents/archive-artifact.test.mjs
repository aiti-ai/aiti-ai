import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { artifactPrimitives } from "./archive-artifact.ts";

function dirPack(files) {
  return Buffer.from(JSON.stringify({ v: 1, kind: "dir", files }));
}

test("putBack restores a dir snapshot inside its layout", () => {
  const layout = mkdtempSync(join(tmpdir(), "artifact-ok-"));
  try {
    artifactPrimitives().putBack("s", { layout, bytes: dirPack([{ rel: "a/b.txt", b64: Buffer.from("hi").toString("base64") }]) });
    assert.equal(readFileSync(join(layout, "a", "b.txt"), "utf8"), "hi");
  } finally {
    rmSync(layout, { recursive: true, force: true });
  }
});

test("putBack refuses entries that escape the layout", () => {
  const parent = mkdtempSync(join(tmpdir(), "artifact-evil-"));
  const layout = join(parent, "layout");
  mkdirSync(layout);
  try {
    for (const rel of ["../escape.txt", "/abs.txt", "a/../../escape2.txt", "C:/win.txt", "a\\..\\..\\escape3.txt"]) {
      assert.throws(
        () => artifactPrimitives().putBack("s", { layout, bytes: dirPack([{ rel, b64: "eA==" }]) }),
        /unsafe path/,
        rel,
      );
    }
    assert.equal(existsSync(join(parent, "escape.txt")), false);
    assert.equal(existsSync(join(parent, "escape2.txt")), false);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
