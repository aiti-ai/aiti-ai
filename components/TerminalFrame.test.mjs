import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { clampTerminalFontSize } = await jiti.import("./TerminalFrame.tsx");

test("clampTerminalFontSize keeps the frame's default 9-13px range", () => {
  assert.equal(clampTerminalFontSize(9), 9);
  assert.equal(clampTerminalFontSize(13), 13);
  assert.equal(clampTerminalFontSize(6), 9);
  assert.equal(clampTerminalFontSize(20), 13);
  assert.equal(clampTerminalFontSize(11.5), 11.5);
});

test("clampTerminalFontSize honors the sheet's raised floor", () => {
  assert.equal(clampTerminalFontSize(9, 11), 11);
  assert.equal(clampTerminalFontSize(10.4, 11, 13), 11);
  assert.equal(clampTerminalFontSize(12.3, 11, 13), 12.3);
  assert.equal(clampTerminalFontSize(15, 11, 13), 13);
});
