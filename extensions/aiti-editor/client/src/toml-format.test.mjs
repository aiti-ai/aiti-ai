/**
 * TOML formatter tests — the line-based formatter must never rewrite comments,
 * multi-line string content or indentation. A load/dump formatter would drop
 * comments (the exact corruption format-on-save must never cause).
 *
 * Run: node --test client/src/toml-format.test.mjs
 * (node 24 native TS strip-types: imports neighboring .ts sources directly)
 */
import assert from "node:assert/strict";
import test from "node:test";

const { formatToml } = await import("./lib.ts");

test("normalizes key = value spacing; comments / blanks / table headers verbatim", () => {
  const src = [
    "# top comment",
    "",
    "[server]",
    "port=8080",
    "host   =   'localhost'",
    "  # indented comment stays raw",
    "enabled =true",
  ].join("\n");
  const out = formatToml(src);
  assert.deepEqual(out.split("\n"), [
    "# top comment",
    "",
    "[server]",
    "port = 8080",
    "host = 'localhost'",
    "  # indented comment stays raw",
    "enabled = true",
  ]);
});

test("preserves leading indentation of key lines", () => {
  const src = "root = 1\n  nested=2\n";
  assert.equal(formatToml(src), "root = 1\n  nested = 2\n");
});

test("multi-line string content is never touched (even lines containing =)", () => {
  const src = [
    'desc = """',
    "formula: a = 1",
    "  keep   my = spaces",
    '"""',
    "after=1",
  ].join("\n");
  const out = formatToml(src);
  const lines = out.split("\n");
  // content lines byte-identical, only the opener's spacing normalized
  assert.equal(lines[0], 'desc = """');
  assert.equal(lines[1], "formula: a = 1");
  assert.equal(lines[2], "  keep   my = spaces");
  assert.equal(lines[3], '"""');
  assert.equal(lines[4], "after = 1");
});

test("single-line multi-line string does not swallow following lines", () => {
  const src = ['a = """x"""', "b=2", "c = '''y'''", "d=4"].join("\n");
  const out = formatToml(src);
  assert.deepEqual(out.split("\n"), ['a = """x"""', "b = 2", "c = '''y'''", "d = 4"]);
});

test("quoted keys containing = split at the real assignment", () => {
  const src = '"a=b" = 1';
  assert.equal(formatToml(src), '"a=b" = 1');
  const src2 = '"a=b"=  2';
  assert.equal(formatToml(src2), '"a=b" = 2');
});

test("values with quoted = and inline comments stay intact", () => {
  const src = 'url="http://x/?a=1" # comment = not an assignment';
  assert.equal(formatToml(src), 'url = "http://x/?a=1" # comment = not an assignment');
});

test("unparseable lines (no assignment) stay verbatim", () => {
  const src = "key = [\n  1, 2,  # array body\n  {a=1, b=2},\n]";
  const out = formatToml(src);
  const lines = out.split("\n");
  assert.equal(lines[0], "key = [");
  assert.equal(lines[1], "  1, 2,  # array body");
  // array continuation line: no leading [ / # but contains '=' inside an inline
  // table — only spacing around the first '=' is normalized, indentation kept
  assert.equal(lines[2], "  {a = 1, b=2},");
  assert.equal(lines[3], "]");
});

test("empty key or value lines stay verbatim", () => {
  assert.equal(formatToml("= 1\nkey =\n"), "= 1\nkey =\n");
});

test("idempotent", () => {
  const src = [
    "# c",
    "[t]",
    "a=1",
    's = """',
    "x = y",
    '"""',
  ].join("\n");
  const once = formatToml(src);
  assert.equal(formatToml(once), once);
});
