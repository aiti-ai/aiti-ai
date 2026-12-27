import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireProjectLock } from "../cli/lock.mjs";

test("CLI project lock prevents concurrent claims and releases", () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-lock-"));
  const a = acquireProjectLock(dir, "first");
  assert.equal(a.ok, true);
  const b = acquireProjectLock(dir, "second");
  assert.equal(b.ok, false);
  assert.match(b.error, /already claimed/);
  a.release();
  const c = acquireProjectLock(dir, "third");
  assert.equal(c.ok, true);
  c.release();
});
