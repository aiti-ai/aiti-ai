/**
 * scene-map.test — shared scene.json text mapping: step ranges, line spans,
 * common prefix/suffix diff, ask-message assembly.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { findStepRanges, charLine, stepLineSpans, diffCommonSpan, buildSceneAskText } from "../shared/scene-map.ts";

const SCENE = `{
  "name": "demo",
  "steps": [
    {
      "action": "goto",
      "url": "https://example.com"
    },
    {
      "action": "click",
      "selector": "a[\\"go\\"]",
      "narration": "点击开始"
    },
    { "action": "wait", "ms": 500 },
  ],
  "overlays": []
}`;

test("findStepRanges locates direct members across formatting styles", () => {
  const ranges = findStepRanges(SCENE);
  assert.equal(ranges.length, 3);
  assert.deepEqual([ranges[0].index, ranges[1].index, ranges[2].index], [0, 1, 2]);
  // each range slices to parseable JSON
  for (const r of ranges) {
    const obj = JSON.parse(SCENE.slice(r.from, r.to));
    assert.ok(obj.action);
  }
});

test("findStepRanges skips strings containing braces/quotes", () => {
  const text = `{"steps":[{"action":"x","selector":"}{\\"[\\"]{}"},{"action":"y"}]}`;
  const ranges = findStepRanges(text);
  assert.equal(ranges.length, 2);
  assert.equal(JSON.parse(text.slice(ranges[1].from, ranges[1].to)).action, "y");
});

test("findStepRanges ignores \"steps\" occurrences inside strings and returns [] without steps", () => {
  assert.deepEqual(findStepRanges(`{"a":"the \\"steps\\" key","b":1}`), []);
  assert.deepEqual(findStepRanges(`{"name":"x"}`), []);
  assert.deepEqual(findStepRanges(`not json at all`), []);
});

test("charLine and stepLineSpans produce 1-based inclusive disk line numbers", () => {
  assert.equal(charLine("a\nb\nc", 0), 1);
  assert.equal(charLine("a\nb\nc", 2), 2);
  assert.equal(charLine("a\nb\nc", 5), 3);
  const spans = stepLineSpans(SCENE);
  assert.equal(spans.length, 3);
  // step 0 opens on the line after "steps": [
  assert.equal(spans[0].lineStart, 4);
  assert.equal(spans[0].lineEnd, 7);
  assert.equal(spans[1].lineStart, 8);
  assert.ok(spans[1].lineEnd >= spans[1].lineStart);
  // ranges and spans agree on indices
  assert.deepEqual(spans.map((s) => s.index), [0, 1, 2]);
});

test("diffCommonSpan finds minimal prefix/suffix split", () => {
  assert.deepEqual(diffCommonSpan("abc", "abc"), { prefixLen: 3, suffixLen: 0 });
  assert.deepEqual(diffCommonSpan("", ""), { prefixLen: 0, suffixLen: 0 });
  // middle-only change: prefix "hello " + suffix "world"
  assert.deepEqual(diffCommonSpan("hello world", "hello brave world"), { prefixLen: 6, suffixLen: 5 });
  // head change
  const h = diffCommonSpan("aaa bbb", "xxx bbb");
  assert.ok(h.prefixLen === 0 || h.prefixLen < 7);
  // reconstruct: a.slice(0,p) + a.slice(p, a.length-s) and b middle differ or equal
  const { prefixLen, suffixLen } = diffCommonSpan("one two three", "one TWO three");
  assert.equal("one two three".slice(0, prefixLen), "one ");
  assert.equal("one two three".slice("one two three".length - suffixLen), " three");
  // prefix/suffix never overlap: their sum cannot exceed the shorter text
  const o = diffCommonSpan("aaab", "ab");
  assert.ok(o.prefixLen + o.suffixLen <= Math.min("aaab".length, "ab".length));
});

test("diffCommonSpan middle extraction feeds a CodeMirror-style minimal replace", () => {
  const a = JSON.stringify({ x: 1, steps: [1, 2, 3] }, null, 2);
  const b = JSON.stringify({ x: 1, steps: [1, 2, 3, 4] }, null, 2);
  const { prefixLen, suffixLen } = diffCommonSpan(a, b);
  const removed = a.slice(prefixLen, a.length - suffixLen);
  const inserted = b.slice(prefixLen, b.length - suffixLen);
  const rebuilt = a.slice(0, prefixLen) + inserted + a.slice(a.length - suffixLen);
  assert.equal(rebuilt, b);
  assert.ok(removed.length < a.length && inserted.length > 0);
});

test("buildSceneAskText assembles reference header + note", () => {
  const text = buildSceneAskText({
    projectName: "signup-demo",
    scenePath: "/abs/path/signup-demo/scene.json",
    stepCount: 12,
    targetUrl: "https://example.com",
    stepIndex: 4,
    stepLabel: "click · 点击开始",
    lineStart: 42,
    lineEnd: 58,
    runId: "20261129-120000",
    position: "0:42",
    scenePos: "step #05/12",
  }, "把这一步的选择器换成按钮组第二个");
  const lines = text.split("\n");
  assert.equal(lines[0], "[Video Studio] signup-demo · 12 steps · https://example.com");
  assert.equal(lines[1], "scene.json: /abs/path/signup-demo/scene.json");
  assert.equal(lines[2], "@ scene.json:42-58 → step #04 click · 点击开始");
  assert.equal(lines[3], "run 20261129-120000 · pos 0:42 · step #05/12");
  assert.equal(lines[4], "---");
  assert.ok(text.endsWith("把这一步的选择器换成按钮组第二个"));
});

test("buildSceneAskText degrades to a file-level reference without a step", () => {
  const text = buildSceneAskText({ projectName: "p1", scenePath: "/x/scene.json" }, "");
  assert.ok(text.includes("[Video Studio] p1"));
  assert.ok(text.includes("scene.json: /x/scene.json"));
  assert.ok(!text.includes("@ scene.json:"));
  assert.ok(text.endsWith("(no note)"));
});

test("buildSceneAskText omits single-line ranges without dash", () => {
  const text = buildSceneAskText({ projectName: "p", stepIndex: 2, lineStart: 7, lineEnd: 7 }, "n");
  assert.ok(text.includes("@ scene.json:7 → step #02"));
  assert.ok(!text.includes("-7"));
});

test("buildSceneAskText carries the mode marker line (live hint)", () => {
  const text = buildSceneAskText({ projectName: "p", runId: "r1", mode: "live · edits apply on the next run" }, "n");
  assert.ok(text.includes("mode: live · edits apply on the next run"));
  const noMode = buildSceneAskText({ projectName: "p" }, "n");
  assert.ok(!noMode.includes("mode:"));
});

test("buildSceneAskText renders the editor selection (layer-3 @)", () => {
  const text = buildSceneAskText({ projectName: "p", scenePath: "/x/scene.json", selection: { lineStart: 42, lineEnd: 58, excerpt: "some json text" } }, "改这段");
  assert.ok(text.includes('@ scene.json:42-58 (selection) → "some json text"'));
  assert.ok(!text.includes("→ step #"));
  // single-line selection keeps one line number
  const one = buildSceneAskText({ projectName: "p", selection: { lineStart: 7, lineEnd: 7 } }, "n");
  assert.ok(one.includes("@ scene.json:7 (selection)"));
  // long excerpt is capped
  const long = buildSceneAskText({ projectName: "p", selection: { lineStart: 1, lineEnd: 2, excerpt: "x".repeat(200) } }, "n");
  assert.ok(long.includes("…"));
});

test("buildSceneAskText appends the fixed skills footer at the very end", () => {
  const text = buildSceneAskText({
    projectName: "p",
    selection: { lineStart: 2, lineEnd: 3 },
    skills: [
      { path: "/ext/skills/video-authoring/SKILL.md", name: "video-authoring", summary: "scene.json schema v2" },
      { path: "/ext/skills/extension-ui/SKILL.md", name: "extension-ui", summary: "" },
    ],
  }, "改一下");
  const lines = text.split("\n");
  // fixed section sits at the very end, after the note, behind its own separator
  assert.ok(lines[lines.length - 4] === "---");
  assert.equal(lines[lines.length - 3], "Related skills (read on demand):");
  assert.ok(lines[lines.length - 2].includes("@ /ext/skills/video-authoring/SKILL.md — scene.json schema v2"));
  assert.equal(lines[lines.length - 1], "- @ /ext/skills/extension-ui/SKILL.md");
  // note stays above the skills block
  assert.ok(text.indexOf("改一下") < text.indexOf("Related skills"));
  // no skills → no footer
  const none = buildSceneAskText({ projectName: "p" }, "n");
  assert.ok(!none.includes("Related skills"));
});
