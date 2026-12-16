/**
 * media-notes shared pure-function tests.
 * Run: node --experimental-strip-types --test extensions/_shared/media-notes.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const {
  NOTES_TOTAL_MAX,
  NOTE_TEXT_MAX,
  appendNote,
  boxFromDrag,
  boxPixel,
  clamp01,
  describeAnchor,
  formatNotesBlock,
  formatTime,
  markerPixel,
  normalizeBox,
  normalizePoint,
  removeNote,
  renumber,
  updateNote
} = await import("./media-notes.ts");

test("clamp01: clamps and rejects non-finite", () => {
  assert.equal(clamp01(0.25), 0.25);
  assert.equal(clamp01(-1), 0);
  assert.equal(clamp01(2), 1);
  assert.equal(clamp01(Number.NaN), 0);
});

test("normalizePoint: divides by size and clamps", () => {
  assert.deepEqual(normalizePoint(50, 25, 200, 100), { x: 0.25, y: 0.25 });
  assert.deepEqual(normalizePoint(500, -5, 200, 100), { x: 1, y: 0 });
  assert.deepEqual(normalizePoint(10, 10, 0, 0), { x: 0, y: 0 });
});

test("normalizeBox: orders corners and keeps non-negative size", () => {
  const box = normalizeBox({ x: 0.6, y: 0.7 }, { x: 0.2, y: 0.3 });
  assert.ok(Math.abs(box.x - 0.2) < 1e-9 && Math.abs(box.y - 0.3) < 1e-9);
  assert.ok(Math.abs(box.w - 0.4) < 1e-9 && Math.abs(box.h - 0.4) < 1e-9);
});

test("boxFromDrag: tiny drags are clicks", () => {
  assert.equal(boxFromDrag({ x: 0.1, y: 0.1 }, { x: 0.105, y: 0.105 }), null);
  const box = boxFromDrag({ x: 0.1, y: 0.1 }, { x: 0.3, y: 0.3 });
  assert.ok(box && Math.abs(box.w - 0.2) < 1e-9 && Math.abs(box.h - 0.2) < 1e-9);
});

test("renumber: 1..n and keeps identity when already numbered", () => {
  const notes = [
    { id: "a", n: 3, anchor: { kind: "plain" }, text: "x" },
    { id: "b", n: 9, anchor: { kind: "plain" }, text: "y" }
  ];
  assert.deepEqual(renumber(notes).map((n) => n.n), [1, 2]);
  const stable = renumber([{ id: "a", n: 1, anchor: { kind: "plain" }, text: "" }]);
  assert.equal(stable[0].n, 1);
});

test("appendNote: numbers, caps, rejects empty, truncates", () => {
  let notes = [];
  notes = appendNote(notes, { kind: "plain" }, "", "a");
  assert.equal(notes.length, 0);
  notes = appendNote(notes, { kind: "plain" }, " first ", "a");
  notes = appendNote(notes, { kind: "plain" }, "second", "b");
  assert.deepEqual(notes.map((n) => n.n), [1, 2]);
  assert.equal(notes[0].text, " first ");

  const long = appendNote([], { kind: "plain" }, "x".repeat(NOTE_TEXT_MAX + 50), "c");
  assert.equal(long[0].text.length, NOTE_TEXT_MAX);

  let full = [];
  for (let i = 0; i < NOTES_TOTAL_MAX; i++) full = appendNote(full, { kind: "plain" }, `n${i}`, `id${i}`);
  assert.equal(appendNote(full, { kind: "plain" }, "overflow", "z").length, NOTES_TOTAL_MAX);
});

test("updateNote / removeNote: edit and renumber", () => {
  const notes = [
    { id: "a", n: 1, anchor: { kind: "plain" }, text: "one" },
    { id: "b", n: 2, anchor: { kind: "plain" }, text: "two" }
  ];
  assert.equal(updateNote(notes, "b", "TWO")[1].text, "TWO");
  assert.deepEqual(removeNote(notes, "a").map((n) => [n.id, n.n]), [["b", 1]]);
});

test("formatTime: mm:ss and h:mm:ss", () => {
  assert.equal(formatTime(0), "00:00");
  assert.equal(formatTime(12.9), "00:12");
  assert.equal(formatTime(65), "01:05");
  assert.equal(formatTime(3661), "1:01:01");
  assert.equal(formatTime(Number.NaN), "00:00");
});

test("describeAnchor: every kind", () => {
  assert.equal(describeAnchor({ kind: "image-point", x: 0.42, y: 0.18 }), "(42%, 18%)");
  assert.equal(
    describeAnchor({ kind: "image-box", x: 0.1, y: 0.6, w: 0.2, h: 0.15 }),
    "(box 10%,60% → 30%,75%)"
  );
  assert.equal(describeAnchor({ kind: "media-time", seconds: 72 }), "[01:12]");
  assert.equal(describeAnchor({ kind: "media-time", seconds: 72, x: 0.5, y: 0.5 }), "[01:12] (50%, 50%)");
  assert.equal(describeAnchor({ kind: "text-range", startLine: 10, endLine: 10 }), "L10");
  assert.equal(describeAnchor({ kind: "text-range", startLine: 10, endLine: 12 }), "L10-L12");
  assert.equal(describeAnchor({ kind: "page", page: 3 }), "p.3");
  assert.equal(describeAnchor({ kind: "plain" }), "");
});

test("formatNotesBlock: header, rows, empty", () => {
  const notes = [
    { id: "a", n: 1, anchor: { kind: "image-point", x: 0.42, y: 0.18 }, text: " button  off " },
    { id: "b", n: 2, anchor: { kind: "image-box", x: 0.1, y: 0.6, w: 0.2, h: 0.15 }, text: "overflow\nhere" }
  ];
  assert.equal(
    formatNotesBlock(notes, { kind: "image", title: "shot.png" }),
    [
      "[Image notes · shot.png · 2]",
      "1. (42%, 18%) button off",
      "2. (box 10%,60% → 30%,75%) overflow here"
    ].join("\n")
  );
  assert.equal(formatNotesBlock([], { kind: "image" }), "");
  assert.equal(
    formatNotesBlock(notes, { kind: "image", title: "shot.png", label: "图片批注" }),
    "[图片批注 · shot.png · 2]\n1. (42%, 18%) button off\n2. (box 10%,60% → 30%,75%) overflow here"
  );
});

test("markerPixel / boxPixel: normalized → natural pixels", () => {
  assert.deepEqual(markerPixel({ kind: "image-point", x: 0.5, y: 0.25 }, 200, 100), { x: 100, y: 25 });
  assert.deepEqual(
    markerPixel({ kind: "image-box", x: 0.1, y: 0.2, w: 0.2, h: 0.4 }, 200, 100),
    { x: 40, y: 40 }
  );
  assert.equal(markerPixel({ kind: "plain" }, 200, 100), null);
  assert.deepEqual(boxPixel({ kind: "image-box", x: 0.1, y: 0.2, w: 0.2, h: 0.4 }, 200, 100), {
    x: 20,
    y: 20,
    w: 40,
    h: 40
  });
  assert.equal(boxPixel({ kind: "image-point", x: 0.5, y: 0.5 }, 200, 100), null);
});
