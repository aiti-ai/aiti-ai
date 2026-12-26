/**
 * file-name shared abbreviation tests.
 * Run: node --experimental-strip-types --test extensions/_shared/file-name.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { extOf, middleEllipsisName, middleEllipsisPath, middleEllipsisNameToFit, middleEllipsisPathToFit } = await import("./file-name.ts");

test("extOf: plain / dotfile / trailing dot / multi-dot", () => {
  assert.equal(extOf("a.tsx"), ".tsx");
  assert.equal(extOf(".gitignore"), "");
  assert.equal(extOf("name."), "");
  assert.equal(extOf("archive.tar.gz"), ".gz");
  assert.equal(extOf("noext"), "");
});

test("middleEllipsisName: short names unchanged", () => {
  assert.equal(middleEllipsisName("a.ts", 24), "a.ts");
  assert.equal(middleEllipsisName("exactly-24-chars-ok.tsx", 24), "exactly-24-chars-ok.tsx");
  assert.equal(middleEllipsisName("", 24), "");
});

test("middleEllipsisName: long name keeps head, tail and extension, respects max", () => {
  const out = middleEllipsisName("component-list-item-view.spec.tsx", 24);
  assert.equal(out.length, 24);
  assert.ok(out.startsWith("component-"));
  assert.ok(out.endsWith(".tsx"));
  assert.ok(out.includes("…"));
  assert.equal(out, "component-li…ew.spec.tsx");
});

test("middleEllipsisName: dir name without extension keeps head and tail", () => {
  const out = middleEllipsisName(".gitignore-config-very-long", 24);
  assert.equal(out.length, 24);
  assert.ok(out.startsWith(".gitignore"));
  assert.ok(out.endsWith("very-long"));
});

test("middleEllipsisName: multi-dot keeps only last extension", () => {
  const out = middleEllipsisName("release-v0.20.1.tar.gz", 16);
  assert.ok(out.length <= 16);
  assert.ok(out.endsWith(".gz"));
  assert.ok(out.startsWith("releas"));
});

test("middleEllipsisName: degenerate budgets degrade gracefully", () => {
  assert.equal(middleEllipsisName("abcdefg.tar.gz", 4), "….gz");
  const headCut = middleEllipsisName("abcdefg.tar.gz", 3);
  assert.equal(headCut, "ab…");
  const tiny = middleEllipsisName("abcdefg.tar.gz", 6);
  assert.equal(tiny.length, 6);
  assert.ok(tiny.endsWith(".gz"));
});

test("middleEllipsisName: CJK counts per char", () => {
  const out = middleEllipsisName("中文文件名超长测试用例集合数据.md", 12);
  assert.ok(out.length <= 12);
  assert.ok(out.endsWith(".md"));
  assert.ok(out.includes("…"));
});

test("middleEllipsisPath: keeps first segment and abbreviated filename", () => {
  const out = middleEllipsisPath("a/b/c/component-list-item-view.spec.tsx", 28);
  assert.ok(out.startsWith("a/"));
  assert.ok(out.includes("/…"));
  assert.ok(out.endsWith(".tsx"));
  assert.ok(out.length <= 28);
});

test("middleEllipsisPath: short path unchanged, single segment degrades to name form", () => {
  assert.equal(middleEllipsisPath("src/app.ts", 28), "src/app.ts");
  const single = middleEllipsisPath("very-long-file-name-without-dirs.tsx", 12);
  assert.ok(single.length <= 12);
  assert.ok(single.endsWith(".tsx"));
});

test("middleEllipsisPath: long first segment still fits max", () => {
  const out = middleEllipsisPath("very-long-directory-name/components/Item.tsx", 28);
  assert.ok(out.length <= 28);
  assert.ok(out.includes("…"));
  assert.ok(out.endsWith(".tsx"));
});

// ── pixel-fitting variants (fitByBudget) ──
const px6 = (s) => s.length * 6;

test("middleEllipsisNameToFit: full name kept when it measures within the width", () => {
  assert.equal(middleEllipsisNameToFit("short.ts", 200, px6), "short.ts");
  assert.equal(middleEllipsisNameToFit("exactly-fits-30-chars-ok.tsx", 29 * 6, px6), "exactly-fits-30-chars-ok.tsx");
});

test("middleEllipsisNameToFit: abbreviates only as much as the width demands", () => {
  const name = "component-list-item-view.spec.tsx"; // 33 chars, fixed budget 24 would cut harder
  const out = middleEllipsisNameToFit(name, 180, px6); // 180px = 30 chars at 6px/char
  assert.ok(px6(out) <= 180, "fitted output must measure within maxWidthPx");
  assert.ok(out.length > 24, "pixel fitting keeps more characters than the fixed 24 budget");
  assert.ok(out.startsWith("component-"));
  assert.ok(out.endsWith(".tsx"));
  assert.ok(out.includes("…"));
});

test("middleEllipsisNameToFit: ultra-narrow width degrades to the floor budget", () => {
  const out = middleEllipsisNameToFit("component-list-item-view.spec.tsx", 20, px6);
  assert.ok(px6(out) <= 20 + px6("…"), "floor-budget output still bounded (monotonic search may include the ellipsis char)");
  assert.ok(out.length <= 8);
});

test("middleEllipsisPathToFit: fits the path form to width", () => {
  const path = "a/b/component-list-item-view.spec.tsx";
  const out = middleEllipsisPathToFit(path, 24 * 6, px6);
  assert.ok(px6(out) <= 24 * 6);
  assert.ok(out.startsWith("a/"));
  assert.ok(out.endsWith(".tsx"));
});

test("fit helpers: zero/invalid width and empty text pass through untouched", () => {
  assert.equal(middleEllipsisNameToFit("anything.bin", 0, px6), "anything.bin");
  assert.equal(middleEllipsisNameToFit("", 100, px6), "");
  assert.equal(middleEllipsisPathToFit("a/b.ts", -5, px6), "a/b.ts");
});

test("fit helpers: dead measure (no canvas) keeps the text untouched", () => {
  const dead = () => 0;
  assert.equal(middleEllipsisNameToFit("very-long-name.ts", 100, dead), "very-long-name.ts");
  assert.equal(middleEllipsisPathToFit("a/very-long-name.ts", 100, dead), "a/very-long-name.ts");
});
