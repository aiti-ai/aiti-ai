/**
 * Windows reserved device-name helpers tests.
 * Real-file cases only run on win32 (reserved names behave differently elsewhere).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isWindowsReservedPath,
  toExtendedWindowsPath,
  lstatReserved,
  renameReservedToSafe,
  deleteReservedEntry,
} from "./win-reserved.ts";

const SKIP_NOT_WIN = process.platform !== "win32" ? "reserved device-name file behavior is win32-only" : false;

test("isWindowsReservedPath: reserved names and segments", () => {
  for (const p of ["nul", "NUL", "nul.txt", "nul ", "dir/nul", "dir\\NUL.TXT", "con .txt", "D:\\a\\con\\b.txt", "com1", "LPT9.log", "aux", "prn."]) {
    assert.equal(isWindowsReservedPath(p), true, `${p} should be reserved`);
  }
  for (const p of ["null", "null.txt", "column", "conx", "com0", "lpt0", "src/auxiliary/a.ts", ""]) {
    assert.equal(isWindowsReservedPath(p), false, `${p} should not be reserved`);
  }
});

test("toExtendedWindowsPath: local, UNC and already-extended paths", () => {
  assert.equal(toExtendedWindowsPath("D:\\workspace\\proj\\nul"), "\\\\?\\D:\\workspace\\proj\\nul");
  assert.equal(toExtendedWindowsPath("D:/workspace/proj/nul"), "\\\\?\\D:\\workspace\\proj\\nul");
  assert.equal(toExtendedWindowsPath("\\\\server\\share\\nul"), "\\\\?\\UNC\\server\\share\\nul");
  assert.equal(toExtendedWindowsPath("\\\\?\\C:\\x\\nul"), "\\\\?\\C:\\x\\nul");
});

test("win reserved: rename to safe sibling then delete through extended path", { skip: SKIP_NOT_WIN }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiti-folder-winres-"));
  try {
    const reserved = path.join(dir, "nul");
    fs.writeFileSync("\\\\?\\" + reserved, "junk");
    assert.equal(isWindowsReservedPath(reserved), true);
    assert.equal(lstatReserved(reserved).size, 4);

    const safe = path.join(dir, "_aiti-trash_1_nul");
    const renamed = renameReservedToSafe(reserved, safe);
    assert.equal(renamed.ok, true, renamed.error);
    assert.deepEqual(fs.readdirSync(dir), ["_aiti-trash_1_nul"]);
    assert.equal(fs.readFileSync(safe, "utf8"), "junk");

    const removed = deleteReservedEntry(safe);
    assert.equal(removed.ok, true, removed.error);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

test("win reserved: direct delete fallback for file and directory", { skip: SKIP_NOT_WIN }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiti-folder-winres-del-"));
  try {
    const file = path.join(dir, "con");
    fs.writeFileSync("\\\\?\\" + file, "x");
    assert.equal(deleteReservedEntry(file).ok, true);

    const sub = path.join(dir, "aux");
    fs.mkdirSync("\\\\?\\" + sub);
    fs.writeFileSync("\\\\?\\" + path.join(sub, "inner.txt"), "y");
    assert.equal(deleteReservedEntry(sub).ok, true);

    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});
