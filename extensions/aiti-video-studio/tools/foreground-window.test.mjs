import test from "node:test";
import assert from "node:assert/strict";
import { foregroundWindowCommand, windowsForegroundTitleScript } from "../runner/platform-input.mjs";

test("focused-window probe picks the native tool per platform", () => {
  const linux = foregroundWindowCommand("linux");
  assert.equal(linux.file, "xdotool");
  assert.deepEqual(linux.args, ["getactivewindow", "getwindowname"]);

  const mac = foregroundWindowCommand("darwin");
  assert.equal(mac.file, "osascript");
  assert.match(mac.args.join(" "), /System Events/);

  const win = foregroundWindowCommand("win32");
  assert.equal(win.file, "powershell");
  assert.ok(win.args.includes("-NoProfile"));
});

test("Windows foreground probe quotes the DllImport attribute correctly", () => {
  const ps = windowsForegroundTitleScript();
  // Regression: `\"` inside a PowerShell double-quoted string is NOT an escape — Add-Type
  // truncates the attribute and the probe silently returns nothing.
  assert.ok(ps.includes(`-MemberDefinition '[DllImport("user32.dll")]`), ps.slice(0, 160));
  assert.ok(!ps.includes('\\"user32.dll\\"'), "backslash-escaped quotes break Add-Type");
  assert.ok(ps.includes("GetForegroundWindow"));
  assert.ok(ps.includes("$sb.ToString()"));
  // the whole script must be a single -Command argument (no embedded newlines)
  assert.ok(!/[\r\n]/.test(ps), "script must stay on one line for execFile");
});
