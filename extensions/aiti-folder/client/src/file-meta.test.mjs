import assert from "node:assert/strict";
import test from "node:test";

import { buildRowMeta, formatFileSize, formatFullModified, formatShortModified } from "./file-meta.ts";

test("formatFileSize matches the file info dialog's 1024-based units", () => {
  assert.equal(formatFileSize(0), "0 B");
  assert.equal(formatFileSize(512), "512 B");
  assert.equal(formatFileSize(1024), "1.0 KB");
  assert.equal(formatFileSize(1536), "1.5 KB");
  assert.equal(formatFileSize(1024 * 1024), "1.0 MB");
  assert.equal(formatFileSize(1024 * 1024 * 150), "150 MB");
  assert.equal(formatFileSize(null), "—");
  assert.equal(formatFileSize(-1), "—");
});

test("formatShortModified: HH:mm today, MM-DD this year, YYYY-MM-DD older", () => {
  const now = new Date(2026, 11, 15, 14, 30, 0);
  const today = new Date(2026, 11, 15, 9, 5, 0).toISOString();
  const thisYear = new Date(2026, 2, 4, 8, 0, 0).toISOString();
  const older = new Date(2025, 10, 3, 23, 59, 0).toISOString();
  assert.equal(formatShortModified(today, now), "09:05");
  assert.equal(formatShortModified(thisYear, now), "03-04");
  assert.equal(formatShortModified(older, now), "2025-11-03");
  assert.equal(formatShortModified("", now), "");
  assert.equal(formatShortModified("not-a-date", now), "");
});

test("formatFullModified uses local YYYY-MM-DD HH:mm:ss", () => {
  const local = new Date(2026, 0, 2, 3, 4, 5);
  assert.equal(formatFullModified(local), "2026-01-02 03:04:05");
  assert.equal(formatFullModified(undefined), "");
});

test("buildRowMeta: file has size + date + exact-byte tip; directory has date only", () => {
  const now = new Date(2026, 11, 15, 14, 30, 0);
  const modified = new Date(2026, 11, 15, 13, 59, 0).toISOString();
  const file = buildRowMeta({ isDir: false, size: 2048, modified }, now);
  assert.deepEqual(file, {
    size: "2.0 KB",
    date: "13:59",
    tip: "2026-12-15 13:59:00 · 2048 bytes",
  });
  const dir = buildRowMeta({ isDir: true, size: 4096, modified }, now);
  assert.equal(dir.size, "");
  assert.equal(dir.date, "13:59");
  assert.equal(dir.tip, "2026-12-15 13:59:00");
  // Old host ignored meta=1: no modified time, so no metadata is rendered.
  assert.equal(buildRowMeta({ isDir: false, size: 0, modified: "" }, now), null);
  // A genuinely empty file still shows 0 B because it carries a modified time.
  const empty = buildRowMeta({ isDir: false, size: 0, modified }, now);
  assert.equal(empty.size, "0 B");
  assert.equal(empty.tip, "2026-12-15 13:59:00 · 0 bytes");
});
