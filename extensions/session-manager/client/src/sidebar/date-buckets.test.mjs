/**
 * dateBucket / groupSessionsByDate tests (sidebar "sort by date" view).
 *
 * Run: node --experimental-strip-types --test client/src/sidebar/date-buckets.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { DATE_BUCKET_ORDER, dateBucket, groupSessionsByDate } = await import("./date-buckets.ts");

const NOW = new Date(2026, 10, 29, 15, 30, 0); // local 2026-11-29 15:30
const at = (daysAgo, hour = 12) => {
  const d = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() - daysAgo, hour, 0, 0);
  return d.toISOString();
};

test("today starts at the viewer's local midnight", () => {
  assert.equal(dateBucket(at(0, 0), NOW), "today");
  assert.equal(dateBucket(at(0, 23), NOW), "today");
  assert.equal(dateBucket(at(1, 23), NOW), "yesterday");
});

test("buckets yesterday, previous 7 days and earlier", () => {
  assert.equal(dateBucket(at(1, 8), NOW), "yesterday");
  assert.equal(dateBucket(at(2), NOW), "previous7");
  assert.equal(dateBucket(at(7, 0), NOW), "previous7");
  assert.equal(dateBucket(at(8), NOW), "earlier");
});

test("an unparsable timestamp falls into earlier instead of vanishing", () => {
  assert.equal(dateBucket("not-a-date", NOW), "earlier");
  assert.equal(dateBucket("", NOW), "earlier");
  assert.equal(dateBucket(new Date(NaN), NOW), "earlier");
});

test("groups keep order inside a bucket and drop empty buckets", () => {
  const sessions = [
    { id: "a", modified: at(0, 9) },
    { id: "b", modified: at(0, 14) },
    { id: "c", modified: at(2) },
    { id: "d", modified: at(30) },
  ];
  const groups = groupSessionsByDate(sessions, (s) => s.modified, NOW);
  assert.deepEqual(groups.map((g) => g.bucket), ["today", "previous7", "earlier"]);
  assert.deepEqual(groups[0].sessions.map((s) => s.id), ["a", "b"]);
  assert.deepEqual(groups[1].sessions.map((s) => s.id), ["c"]);
  assert.deepEqual(groups[2].sessions.map((s) => s.id), ["d"]);
});

test("an empty list has no groups", () => {
  assert.deepEqual(groupSessionsByDate([], () => "", NOW), []);
});

test("the bucket order is the display order", () => {
  assert.deepEqual([...DATE_BUCKET_ORDER], ["today", "yesterday", "previous7", "earlier"]);
});
