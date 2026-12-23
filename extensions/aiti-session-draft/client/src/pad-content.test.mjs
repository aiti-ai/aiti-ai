import assert from "node:assert/strict";
import test from "node:test";
import { insertAtSelection, isTextLikeFile, mergePadImages } from "./pad-content.ts";

test("isTextLikeFile: text MIME, structured MIME, text extension, binaries", () => {
  assert.equal(isTextLikeFile({ name: "notes.unknown", type: "text/plain" }), true);
  assert.equal(isTextLikeFile({ name: "package.json", type: "application/json" }), true);
  assert.equal(isTextLikeFile({ name: "README.md", type: "" }), true);
  assert.equal(isTextLikeFile({ name: "main.ts", type: "application/octet-stream" }), true);
  assert.equal(isTextLikeFile({ name: "photo.png", type: "image/png" }), false);
  assert.equal(isTextLikeFile({ name: "manual.pdf", type: "application/pdf" }), false);
  assert.equal(isTextLikeFile({ name: "archive.bin", type: "application/octet-stream" }), false);
});

test("mergePadImages: content de-dup, cap, and identity when nothing is new", () => {
  const a = { data: "aaa", mimeType: "image/png" };
  const b = { data: "bbb", mimeType: "image/png" };
  const c = { data: "ccc", mimeType: "image/jpeg" };
  const current = [a];

  assert.equal(mergePadImages(current, [a], 10), current);
  assert.deepEqual(mergePadImages(current, [a, b, c], 10), [a, b, c]);
  assert.deepEqual(mergePadImages(current, [b, c], 2), [a, b]);
  assert.deepEqual(mergePadImages([a, b], [c], 1), [a]);
});

test("insertAtSelection: replaces the selection, clamps out-of-range offsets, moves the caret", () => {
  assert.deepEqual(insertAtSelection("hello world", 6, 11, "there"), { text: "hello there", caret: 11 });
  assert.deepEqual(insertAtSelection("abc", 1, 2, "XY"), { text: "aXYc", caret: 3 });
  assert.deepEqual(insertAtSelection("abc", 99, 120, "!"), { text: "abc!", caret: 4 });
  assert.deepEqual(insertAtSelection("abc", -4, 2, "!"), { text: "!c", caret: 1 });
  assert.deepEqual(insertAtSelection("abc", 2, 1, "!"), { text: "ab!c", caret: 3 });
});
