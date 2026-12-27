import test from "node:test";
import assert from "node:assert/strict";
import { translateUiText } from "../client/src/ui-i18n.ts";

test("dynamic UI fragments translate to English", () => {
  assert.equal(translateUiText("4 个窗口 · :1"), "4 windows · :1");
  assert.equal(translateUiText("3 个显示器 · 1920×1080"), "3 monitors · 1920×1080");
  assert.equal(translateUiText("已连接 · 3 个音色"), "Connected · 3 voices");
  assert.equal(translateUiText("区域：0,0 640×480 · 已读取"), "Region: 0,0 640×480 · captured");
  assert.equal(translateUiText("1 个 · 4.2 KB · 未引用 0"), "1 asset · 4.2 KB · 0 unused");
  assert.equal(translateUiText("Image · 4.2 KB · 步骤 2"), "Image · 4.2 KB · step 2");
  assert.equal(translateUiText("全屏"), "Fullscreen");
  assert.equal(translateUiText("规划"), "Planning");
  assert.equal(translateUiText("导入工程 zip（scene/scripts/assets/blocks）"), "Import project bundle (scene/scripts/assets/blocks)");
});
