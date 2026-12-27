/**
 * step-sheet — xlsx/csv step-description export/parse + AI conversion helpers.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  SHEET_HEADERS, sceneToSheetRows, rowsToCsv, parseSheetCsv, writeSheetXlsx,
  parseSheetXlsx, sniffSheetFormat, buildSheetAiPrompt, extractStepsFromAiText, applySheetSteps,
} from "../server/step-sheet.ts";
import { defaultScene, validateScene } from "../server/scene.ts";

function demoScene() {
  const scene = defaultScene("Sheet Demo");
  scene.steps = [
    { action: "goto", url: "https://example.com/", narration: "打开首页", name: "首页" },
    { action: "click", selector: "#login", narration: "点击登录按钮", overlay: { type: "callout", placement: "bottom-center", motion: "fade-in", text: "点击登录" } },
    { action: "type", selector: "#user", text: "demo@example.com", fx: [{ type: "spotlight", selector: "#user" }], camera: { selector: "#user", scale: 1.2 } },
    { action: "wait", ms: 1500, playbackSpeed: 2, narration: "等待加载" },
  ];
  return scene;
}

test("sceneToSheetRows emits header + one row per step", () => {
  const rows = sceneToSheetRows(demoScene());
  assert.deepEqual(rows[0], [...SHEET_HEADERS]);
  assert.equal(rows.length, 5);
  assert.equal(rows[1][1], "goto");
  assert.equal(rows[1][4], "https://example.com/");
  assert.equal(rows[1][3], "打开首页");
  assert.equal(rows[2][4], "#login");
  assert.ok(rows[2][5].includes("callout"));
  assert.ok(rows[2][5].includes("点击登录"));
  assert.equal(rows[3][7], "spotlight");
  assert.ok(rows[3][6].includes("1.2"));
  assert.equal(rows[4][8], "1500");
  // leftover per-action fields land in notes (type text / playbackSpeed)
  assert.ok(rows[4][9].includes("playbackSpeed"));
  assert.ok(rows[4][9].includes("2"));
  assert.ok(rows[3][9].includes("text"));
});

test("csv round-trips quotes, commas, newlines and CJK (with BOM)", () => {
  const rows = [["步骤", "旁白"], ["1", '他说"你好", 然后\n换行']];
  const csv = rowsToCsv(rows);
  const parsed = parseSheetCsv("\uFEFF" + csv);
  assert.deepEqual(parsed, rows);
  const empty = parseSheetCsv("a,b\r\n\r\n1,2\r\n");
  assert.deepEqual(empty, [["a", "b"], ["1", "2"]]);
});

test("xlsx round-trips CJK cells and keeps empty-column gaps", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "vs-sheet-"));
  try {
    const rows = [
      [...SHEET_HEADERS],
      ["1", "click", "登录", "点击登录按钮", "#login .btn", 'callout @bottom-center: 注意"引号", 逗号', "", "spotlight", "", ""],
      ["2", "wait", "", "等待", "", "", "", "", "1500", '{"playbackSpeed":2}'],
    ];
    const out = join(tmp, "sheet.xlsx");
    await writeSheetXlsx(rows, out);
    const parsed = await parseSheetXlsx(await (await import("node:fs")).promises.readFile(out));
    assert.equal(parsed.length, 3);
    assert.deepEqual(parsed[0], rows[0]);
    assert.deepEqual(parsed[1], rows[1]);
    assert.deepEqual(parsed[2], rows[2]);
    assert.equal(sniffSheetFormat(Buffer.from([0x50, 0x4b, 0x03, 0x04])), "xlsx");
    assert.equal(sniffSheetFormat(Buffer.from("a,b", "utf8")), "csv");
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("buildSheetAiPrompt lists actions, column legend and mode instruction", () => {
  const scene = demoScene();
  const p = buildSheetAiPrompt([[...SHEET_HEADERS], ["1", "click", "x", "", "#a", "", "", "", "", ""]], scene, "merge");
  assert.ok(p.system.includes("click"));
  assert.ok(p.system.includes("旁白=voice-over text"));
  assert.ok(p.system.includes("spotlight"));
  assert.ok(p.user.includes("Mode: merge"));
  assert.ok(p.user.includes("Existing steps (4)"));
  assert.ok(p.user.includes("点击登录按钮"));
  const replace = buildSheetAiPrompt([[...SHEET_HEADERS], ["1", "wait", "", "", "", "", "", "", "800", ""]], scene, "replace");
  assert.ok(replace.user.includes("Mode: replace"));
  assert.ok(!replace.user.includes("Existing steps"));
});

test("extractStepsFromAiText tolerates fences, prose and bare arrays", () => {
  const steps = [{ action: "wait", ms: 500 }, { action: "click", selector: "#a" }];
  assert.deepEqual(extractStepsFromAiText(JSON.stringify({ steps }))?.steps, steps);
  assert.deepEqual(extractStepsFromAiText("```json\n" + JSON.stringify({ steps }) + "\n```")?.steps, steps);
  assert.deepEqual(extractStepsFromAiText("Sure! Here is the plan:\n" + JSON.stringify({ steps }) + "\nDone.")?.steps, steps);
  assert.deepEqual(extractStepsFromAiText(JSON.stringify(steps))?.steps, steps);
  assert.equal(extractStepsFromAiText("no json here"), null);
  assert.equal(extractStepsFromAiText('{"foo":1}'), null);
});

test("applySheetSteps replaces steps and keeps scene-level fields", () => {
  const scene = demoScene();
  const next = applySheetSteps(scene, [{ action: "wait", ms: 800 }]);
  assert.equal(next.steps.length, 1);
  assert.equal(next.name, scene.name);
  assert.deepEqual(next.target, scene.target);
  const v = validateScene(next);
  assert.equal(v.ok, true);
});
