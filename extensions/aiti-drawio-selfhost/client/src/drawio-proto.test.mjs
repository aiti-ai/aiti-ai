/**
 * aiti-drawio-selfhost pure helper tests.
 * Run: node --test extensions/aiti-drawio-selfhost/client/src/drawio-proto.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const {
  EXT_ID,
  PROVIDER_ID,
  decodeDrawioBytes,
  hasVisibleXml,
  makeState,
  isDirty,
  applyBuffer,
  markSaved,
  resetFromDisk,
  rememberState,
  carriedState,
  forgetState,
  clearCarriedStatesForTest,
  drawioBase,
  statusUrl,
  previewPageUrl,
  embedEditorUrl,
  buildEmbedLoad,
  buildPreviewLoad,
  parseEmbedMessage,
  parsePreviewMessage,
} = await import("./drawio-proto.ts");

test("decodeDrawioBytes decodes UTF-8 and strips a BOM", () => {
  const xml = "<mxfile><diagram>中文</diagram></mxfile>";
  const plain = new TextEncoder().encode(xml);
  assert.equal(decodeDrawioBytes(plain.buffer.slice(plain.byteOffset, plain.byteOffset + plain.byteLength)), xml);
  const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...plain]);
  assert.equal(decodeDrawioBytes(bom), xml);
});

test("hasVisibleXml treats empty / whitespace / null as empty", () => {
  assert.equal(hasVisibleXml("<mxfile/>"), true);
  assert.equal(hasVisibleXml("   "), false);
  assert.equal(hasVisibleXml(""), false);
});

test("edit state transitions: apply / save / concurrent change / reload", () => {
  const disk = "<mxfile>v1</mxfile>";
  let s = makeState(disk);
  assert.equal(isDirty(s), false);

  s = applyBuffer(s, "<mxfile>v2</mxfile>");
  assert.equal(isDirty(s), true);

  // Save v2; nothing changed in between → clean.
  s = markSaved(s, "<mxfile>v2</mxfile>");
  assert.equal(isDirty(s), false);

  // Buffer changes while a save of v2 is still in flight → stays dirty.
  let s2 = applyBuffer(makeState(disk), "<mxfile>v2</mxfile>");
  s2 = applyBuffer(s2, "<mxfile>v3</mxfile>");
  const saved = markSaved(s2, "<mxfile>v2</mxfile>");
  assert.equal(saved.savedXml, "<mxfile>v2</mxfile>");
  assert.equal(saved.bufferXml, "<mxfile>v3</mxfile>");
  assert.equal(isDirty(saved), true);

  const fresh = resetFromDisk("<mxfile>disk</mxfile>");
  assert.equal(isDirty(fresh), false);
  assert.equal(fresh.bufferXml, "<mxfile>disk</mxfile>");
});

test("carried state remembers only dirty buffers and forgets them on explicit reset", () => {
  clearCarriedStatesForTest();
  const clean = makeState("<mxfile>a</mxfile>");
  rememberState("/p/a.drawio", clean);
  assert.equal(carriedState("/p/a.drawio"), null);

  const dirty = applyBuffer(clean, "<mxfile>b</mxfile>");
  rememberState("/p/a.drawio", dirty);
  assert.deepEqual(carriedState("/p/a.drawio"), dirty);

  forgetState("/p/a.drawio");
  assert.equal(carriedState("/p/a.drawio"), null);

  rememberState("/p/a.drawio", dirty);
  rememberState("/p/a.drawio", resetFromDisk("<mxfile>a</mxfile>"));
  assert.equal(carriedState("/p/a.drawio"), null);
});

test("URL builders keep the api base path and enable offline embed mode", () => {
  const base = "/dev/api/extensions/" + EXT_ID;
  assert.equal(drawioBase(base + "/"), base + "/drawio");
  assert.equal(statusUrl(base), base + "/drawio/status");
  assert.equal(previewPageUrl(base), base + "/drawio/preview.html");
  const light = embedEditorUrl(base, false);
  assert.match(light, /\/drawio\/index\.html\?embed=1&proto=json&spin=1&offline=1&pwa=0&noSaveBtn=1&noExitBtn=1$/);
  assert.doesNotMatch(light, /dark=1/);
  assert.match(embedEditorUrl(base, true), /&dark=1$/);
  assert.equal(PROVIDER_ID, EXT_ID + ".drawio");
});

test("embed load message requests autosave and carries the XML/title", () => {
  const msg = JSON.parse(buildEmbedLoad("<mxfile>hi</mxfile>", "demo.drawio"));
  assert.deepEqual(msg, { action: "load", xml: "<mxfile>hi</mxfile>", autosave: 1, title: "demo.drawio", modified: false });
});

test("preview load message carries xml and dark flag", () => {
  const msg = JSON.parse(buildPreviewLoad("<mxfile/>", true));
  assert.deepEqual(msg, { type: "drawio-preview-load", xml: "<mxfile/>", dark: true });
});

test("parseEmbedMessage handles string / object / invalid payloads", () => {
  assert.deepEqual(parseEmbedMessage('{"event":"init"}'), { event: "init" });
  assert.deepEqual(parseEmbedMessage({ event: "autosave", xml: "<mxfile/>" }), { event: "autosave", xml: "<mxfile/>" });
  assert.deepEqual(parseEmbedMessage('{"event":"save","xml":"x","exit":true}'), { event: "save", xml: "x", exit: true });
  assert.equal(parseEmbedMessage("ready"), null);
  assert.equal(parseEmbedMessage({ xml: "no-event" }), null);
  assert.equal(parseEmbedMessage(null), null);
  assert.equal(parseEmbedMessage(42), null);
});

test("parsePreviewMessage validates type and optional fields", () => {
  assert.deepEqual(parsePreviewMessage('{"type":"drawio-preview-ready"}'), { type: "drawio-preview-ready" });
  assert.deepEqual(parsePreviewMessage({ type: "drawio-preview-error", message: "boom" }), { type: "drawio-preview-error", message: "boom" });
  assert.equal(parsePreviewMessage('{"message":"no-type"}'), null);
  assert.equal(parsePreviewMessage({ type: 123 }), null);
});
