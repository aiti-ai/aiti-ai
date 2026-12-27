import test from "node:test";
import assert from "node:assert/strict";
import {
  buildNativeInput, macClickScript, macFocusScript, macKeyScript, macTypeScript, macWindowScript,
  windowsClickScript, windowsDragScript, windowsFocusScript, windowsKeyScript, windowsScrollScript, windowsTypeScript, windowsWindowScript, windowsWindowBoxScript, windowsScreenBoxScript, macWindowBoxScript, macScreenBoxScript, buildWindowBox, buildScreenBox,
} from "../runner/platform-input.mjs";

test("windows mouse scripts use user32 and coordinate values", () => {
  const click = windowsClickScript(120, 340, "left", 2);
  assert.match(click, /SetCursorPos\(120, 340\)/);
  assert.match(click, /mouse_event\(2/);
  assert.match(click, /mouse_event\(4/);
  assert.match(click, /\$i -lt 2/);
  const right = windowsClickScript(1, 2, "right");
  assert.match(right, /mouse_event\(8/);
  assert.match(right, /mouse_event\(16/);
  const drag = windowsDragScript({ x: 1, y: 2 }, { x: 3, y: 4 });
  assert.match(drag, /SetCursorPos\(1, 2\)/);
  assert.match(drag, /SetCursorPos\(3, 4\)/);
  const scroll = windowsScrollScript(5, 6, -240);
  assert.match(scroll, /SetCursorPos\(5, 6\)/);
  assert.match(scroll, /\$i -lt 2/);
  assert.match(scroll, /\[uint32\]120/);
});

test("windows type/key use clipboard and SendKeys safely", () => {
  const typed = windowsTypeScript("你好 'quoted'");
  assert.match(typed, /Set-Clipboard/);
  assert.match(typed, /''quoted''/);
  assert.match(typed, /SendWait\("\^v"\)/);
  assert.match(windowsKeyScript("ctrl+a"), /SendWait\('\^a'\)/);
  assert.match(windowsKeyScript("enter"), /SendWait\('\{ENTER\}'\)/);
  assert.match(windowsKeyScript("F5"), /SendWait\('\{F5\}'\)/);
});

test("windows focus/window scripts use FindWindow and MoveWindow", () => {
  const focus = windowsFocusScript("My Window");
  assert.match(focus, /FindWindow/);
  assert.match(focus, /SetForegroundWindow/);
  const move = windowsWindowScript("My Window", { x: 10, y: 20, width: 640, height: 480 });
  assert.match(move, /MoveWindow\(\$h, 10, 20, 640, 480/);
});

test("mac scripts use System Events", () => {
  assert.match(macTypeScript("hello"), /System Events.*keystroke/);
  assert.match(macKeyScript("return"), /key code 36/);
  assert.match(macClickScript(10, 20), /click at \{10, 20\}/);
});

test("native geometry queries return x,y,w,h shapes", () => {
  assert.match(windowsWindowBoxScript("My Window"), /GetWindowRect/);
  assert.match(windowsWindowBoxScript("My Window"), /FindWindow/);
  assert.match(windowsScreenBoxScript(), /GetSystemMetrics/);
  assert.match(macWindowBoxScript("My Window"), /position of w/);
  assert.match(macScreenBoxScript(), /spdisplays_resolution/);
  assert.equal(buildWindowBox("win32", "x").win, true);
  assert.equal(buildScreenBox("darwin").file, "sh");
  assert.equal(buildWindowBox("linux", "x"), null);
});

test("mac focus/window scripts locate a window by title", () => {
  const focus = macFocusScript("My Window");
  assert.match(focus, /AXRaise/);
  assert.match(focus, /My Window/);
  const move = macWindowScript("My Window", { x: 1, y: 2, width: 640, height: 480 });
  assert.match(move, /set position of w to \{1, 2\}/);
  assert.match(move, /set size of w to \{640, 480\}/);
});

test("buildNativeInput selects commands per platform", () => {
  const win = buildNativeInput("win32", "os-click", {}, { x: 1, y: 2 });
  assert.equal(win.win, true);
  assert.match(win.script, /SetCursorPos/);
  const mac = buildNativeInput("darwin", "os-key", { key: "a" }, { x: 0, y: 0 });
  assert.equal(mac.file, "osascript");
  assert.equal(buildNativeInput("darwin", "os-drag", {}, { x: 1, y: 2 }), null);
  assert.equal(buildNativeInput("linux", "os-click", {}, { x: 1, y: 2 }), null);
});
