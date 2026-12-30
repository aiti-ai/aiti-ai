import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_COMPOSER_IMAGE_BYTES,
  MAX_COMPOSER_IMAGES,
  atMentionText,
  attachmentMentionsFromUpload,
  composerEnterAction,
  dataUrlToImage,
  insertAtSelection,
  isImageFile,
  mergeComposerImages,
  uploadErrorsText,
} from "./ai-composer-utils.ts";

test("mergeComposerImages deduplicates and caps at the image limit", () => {
  const a = { data: "AAA", mimeType: "image/png" };
  const b = { data: "BBB", mimeType: "image/png" };
  const c = { data: "CCC", mimeType: "image/jpeg" };
  const same = [a];
  assert.equal(mergeComposerImages(same, [a]), same);
  assert.deepEqual(mergeComposerImages([a], [b]), [a, b]);
  assert.equal(MAX_COMPOSER_IMAGES, 10);
  assert.equal(MAX_COMPOSER_IMAGE_BYTES, 10 * 1024 * 1024);
  const full = Array.from({ length: 10 }, (_, i) => ({ data: `D${i}`, mimeType: "image/png" }));
  assert.equal(mergeComposerImages(full, [c]).length, 10);
  assert.deepEqual(mergeComposerImages([a], [b, c], 2), [a, b]);
});

test("insertAtSelection replaces selection and clamps bounds", () => {
  assert.deepEqual(insertAtSelection("hello world", 6, 11, "there"), { text: "hello there", caret: 11 });
  assert.deepEqual(insertAtSelection("abc", 99, 99, "!"), { text: "abc!", caret: 4 });
  assert.deepEqual(insertAtSelection("abc", -5, 2, "X"), { text: "Xc", caret: 1 });
});

test("atMentionText quotes paths with spaces or root-level paths", () => {
  assert.equal(atMentionText(".pi-attachments/report.pdf"), ".pi-attachments/report.pdf ");
  assert.equal(atMentionText(".pi-attachments/my report.pdf"), '".pi-attachments/my report.pdf" ');
  assert.equal(atMentionText("!/tmp/a.txt"), "./!/tmp/a.txt ");
  assert.equal(atMentionText("/name.pdf"), '"/name.pdf" ');
});

test("dataUrlToImage extracts base64 and mime type", () => {
  assert.deepEqual(dataUrlToImage("data:image/png;base64,AAAA", "image/jpeg"), { data: "AAAA", mimeType: "image/png" });
  assert.deepEqual(dataUrlToImage("data:;base64,BBBB", "image/webp"), { data: "BBBB", mimeType: "image/webp" });
  assert.equal(dataUrlToImage("not-a-data-url", "image/png"), null);
  assert.equal(dataUrlToImage("data:image/png;base64,", "image/png"), null);
  assert.equal(dataUrlToImage("data:text/plain;base64,AAAA", "text/plain"), null);
  assert.equal(isImageFile({ type: "image/png" }), true);
  assert.equal(isImageFile({ type: "application/pdf" }), false);
  assert.equal(isImageFile(null), false);
});

test("upload response summaries build @ mentions and error text", () => {
  const res = { uploaded: ["a.pdf"], skipped: ["b c.pdf"], errors: [{ name: "x", error: "too big" }] };
  assert.equal(attachmentMentionsFromUpload(res), ".pi-attachments/a.pdf \".pi-attachments/b c.pdf\" ");
  assert.equal(uploadErrorsText(res), "x: too big");
  assert.equal(uploadErrorsText({ uploaded: ["ok"], error: "boom" }), "boom");
  assert.equal(uploadErrorsText({ uploaded: ["ok"] }), "");
  assert.equal(attachmentMentionsFromUpload(null), "");
});

test("composerEnterAction follows IME, Shift+Enter and send semantics", () => {
  assert.equal(composerEnterAction({ key: "a" }), "ignore");
  assert.equal(composerEnterAction({ key: "Enter", composing: true }), "ignore");
  assert.equal(composerEnterAction({ key: "Enter", nativeComposing: true }), "ignore");
  assert.equal(composerEnterAction({ key: "Enter", keyCode: 229 }), "ignore");
  assert.equal(composerEnterAction({ key: "Enter", msSinceCompositionEnd: 50 }), "swallow");
  assert.equal(composerEnterAction({ key: "Enter", msSinceCompositionEnd: 100 }), "send");
  assert.equal(composerEnterAction({ key: "Enter", shiftKey: true }), "newline");
  assert.equal(composerEnterAction({ key: "Enter" }), "send");
});
