import assert from "node:assert/strict";
import test from "node:test";
import { expandHomePath } from "./home-dir.ts";

test("expands a leading ~ with the given home directory", () => {
  assert.equal(expandHomePath("~", "/home/alex"), "/home/alex");
  assert.equal(expandHomePath("~/repo/file.ts", "/home/alex"), "/home/alex/repo/file.ts");
  assert.equal(expandHomePath("~\\repo", "C:\\Users\\alex"), "C:\\Users\\alex\\repo");
  assert.equal(expandHomePath("~/repo", "/home/alex/"), "/home/alex/repo");
});

test("leaves absolute, non-home and unresolved paths unchanged", () => {
  assert.equal(expandHomePath("/abs/path", "/home/alex"), "/abs/path");
  assert.equal(expandHomePath("relative/path", "/home/alex"), "relative/path");
  assert.equal(expandHomePath("~user/path", "/home/alex"), "~user/path");
  assert.equal(expandHomePath("~/repo", null), "~/repo");
});
