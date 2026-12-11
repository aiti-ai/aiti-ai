/**
 * Message-image gallery tests: transcript flattening (user / custom / toolResult
 * images, skipped messages, within-message order) and click resolution
 * (entryId-first, src fallback, -1 when absent).
 *
 * Run: node --experimental-strip-types --test lib/message-image-gallery.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { collectMessageImages, resolveGalleryIndex, LOCATE_MESSAGE_EVENT } = await import("./message-image-gallery.ts");

const inline = (data = "AAAA") => ({ type: "image", data, mimeType: "image/png" });
const urlImage = (url) => ({ type: "image", source: { type: "url", media_type: "image/png", url } });
const user = (content, extra = {}) => ({ role: "user", content, ...extra });
const custom = (content, extra = {}) => ({ role: "custom", customType: "notice", display: true, content, ...extra });
const toolResult = (content) => ({ role: "toolResult", toolCallId: "t1", toolName: "read", content });

test("collectMessageImages: message order, block order, message coordinates", () => {
  const messages = [
    user([{ type: "text", text: "look" }, inline("AAA"), inline("BBB")]),
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    toolResult([{ type: "text", text: "read" }, urlImage("/api/x/a.png")]),
    custom([inline("CCC")]),
  ];
  const items = collectMessageImages(messages, ["e1", undefined, "e3", "e4"]);
  assert.deepEqual(items.map((i) => i.key), ["e1:0", "e1:1", "e3:0", "e4:0"]);
  assert.deepEqual(items.map((i) => i.messageIndex), [0, 0, 2, 3]);
  assert.deepEqual(items.map((i) => i.imageIndex), [0, 1, 0, 0]);
  assert.deepEqual(items.map((i) => i.imageCount), [2, 2, 1, 1]);
  assert.deepEqual(items.map((i) => i.role), ["user", "user", "toolResult", "custom"]);
  assert.equal(items[2].src, "/api/x/a.png");
  assert.equal(items[0].entryId, "e1");
});

test("collectMessageImages: skips hidden custom, compaction, assistant text and empty srcs", () => {
  const messages = [
    { role: "custom", customType: "notice", display: false, content: [inline("HIDDEN")] },
    { role: "custom", customType: "compaction", display: true, content: "summary" },
    { role: "assistant", content: [inline("ASST")] },
    user([urlImage(""), { type: "image", source: { type: "url" } }, inline("KEEP")]),
    { role: "bashExecution", command: "ls", output: "" },
  ];
  const items = collectMessageImages(messages);
  assert.equal(items.length, 1);
  assert.equal(items[0].src, "data:image/png;base64,KEEP");
  assert.equal(items[0].messageIndex, 3);
  assert.equal(items[0].imageCount, 3, "empty srcs still count toward the message image total");
  assert.equal(items[0].key, "#3:2");
});

test("collectMessageImages: string content and image-free transcripts produce nothing", () => {
  assert.deepEqual(collectMessageImages([user("plain text"), { role: "toolResult", toolCallId: "t", content: [{ type: "text", text: "x" }] }]), []);
  assert.deepEqual(collectMessageImages([]), []);
});

test("resolveGalleryIndex: entryId + src wins over a later duplicate src", () => {
  const items = collectMessageImages(
    [user([inline("SAME")]), custom([inline("SAME")])],
    ["e1", "e2"],
  );
  assert.equal(resolveGalleryIndex(items, { entryId: "e2", src: items[1].src }), 1);
  assert.equal(resolveGalleryIndex(items, { entryId: "e1", src: items[0].src }), 0);
});

test("resolveGalleryIndex: src fallback (tool result, no entryId) and -1 on a miss", () => {
  const items = collectMessageImages([user([inline("A")]), toolResult([inline("B")])], ["e1", "e2"]);
  assert.equal(resolveGalleryIndex(items, { src: items[1].src }), 1);
  assert.equal(resolveGalleryIndex(items, { entryId: "unknown", src: items[0].src }), 0);
  assert.equal(resolveGalleryIndex(items, { entryId: "e1", src: "data:image/png;base64,NOPE" }), -1);
  assert.equal(resolveGalleryIndex(items, { src: "" }), -1);
  assert.equal(resolveGalleryIndex([], { src: items[0].src }), -1);
});

test("locate event name is the cross-bundle contract shared with the viewer", () => {
  assert.equal(LOCATE_MESSAGE_EVENT, "aiti-editor:locate-message");
});
