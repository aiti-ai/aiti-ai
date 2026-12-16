/**
 * notes-save server tests.
 * Run: node --experimental-strip-types --test extensions/aiti-editor/server/notes-save.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { NOTES_IMAGE_MAX_BYTES, saveNotesImage } = await import("./notes-save.ts");

// 1x1 transparent PNG
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const JPG_HEADER = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64");

async function cacheDir() {
  return mkdtemp(join(tmpdir(), "notes-save-"));
}

test("saves a PNG under media-notes and returns an absolute readable path", async () => {
  const dir = await cacheDir();
  const result = await saveNotesImage(dir, { data: PNG, mimeType: "image/png", name: "shot.png" });
  assert.equal(result.ok, true);
  assert.match(result.path, /media-notes/);
  assert.match(result.path, /shot\.png$/);
  const info = await stat(result.path);
  assert.ok(info.size > 0);
  assert.deepEqual(await readFile(result.path), Buffer.from(PNG, "base64"));
});

test("sanitizes the name and normalizes the extension", async () => {
  const dir = await cacheDir();
  const result = await saveNotesImage(dir, { data: PNG, mimeType: "image/png", name: "../../evil name!!.jpeg" });
  assert.equal(result.ok, true);
  assert.ok(!result.path.includes(".."));
  assert.match(result.path, /evil_name_.*\.png$/);
});

test("rejects unsupported mime, bad base64, mismatched magic and empty data", async () => {
  const dir = await cacheDir();
  assert.equal((await saveNotesImage(dir, { data: PNG, mimeType: "image/gif" })).ok, false);
  assert.equal((await saveNotesImage(dir, { data: "not base64!", mimeType: "image/png" })).ok, false);
  assert.equal((await saveNotesImage(dir, { data: JPG_HEADER, mimeType: "image/png" })).ok, false);
  assert.equal((await saveNotesImage(dir, { data: "", mimeType: "image/png" })).ok, false);
});

test("rejects images above the size cap", async () => {
  const dir = await cacheDir();
  const big = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(NOTES_IMAGE_MAX_BYTES)]);
  const result = await saveNotesImage(dir, { data: big.toString("base64"), mimeType: "image/png" });
  assert.equal(result.ok, false);
  assert.match(result.error, /too large/);
});
