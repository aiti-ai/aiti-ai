/**
 * Native platform input helpers for desktop recording.
 *
 * Linux keeps xdotool. Windows uses PowerShell + user32/SendKeys; macOS uses
 * osascript/System Events. These helpers return a command description so the
 * system-runner can keep one JSONL step pipeline; no polling.
 */
import { spawn } from "node:child_process";

const WINDOWS_PREFIX = String.raw`
$ErrorActionPreference = "Stop"
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class AitiInput {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, IntPtr extra);
}
"@
`;

const WINDOWS_MOUSE = (button, count) => {
  const down = button === "right" ? 0x0008 : 0x0002;
  const up = button === "right" ? 0x0010 : 0x0004;
  return `for ($i = 0; $i -lt ${Math.max(1, Math.min(5, count))}; $i++) {
  [AitiInput]::mouse_event(${down}, 0, 0, 0, [IntPtr]::Zero)
  [AitiInput]::mouse_event(${up}, 0, 0, 0, [IntPtr]::Zero)
  Start-Sleep -Milliseconds 80
}`;
};

const psQuote = (value) => `'${String(value).replace(/'/g, "''")}'`;

export function windowsClickScript(x, y, button = "left", count = 1) {
  return `${WINDOWS_PREFIX}
[AitiInput]::SetCursorPos(${Math.round(x)}, ${Math.round(y)})
${WINDOWS_MOUSE(button, count)}`;
}

export function windowsDragScript(from, to, button = "left") {
  const down = button === "right" ? 0x0008 : 0x0002;
  const up = button === "right" ? 0x0010 : 0x0004;
  return `${WINDOWS_PREFIX}
[AitiInput]::SetCursorPos(${Math.round(from.x)}, ${Math.round(from.y)})
[AitiInput]::mouse_event(${down}, 0, 0, 0, [IntPtr]::Zero)
Start-Sleep -Milliseconds 120
[AitiInput]::SetCursorPos(${Math.round(to.x)}, ${Math.round(to.y)})
Start-Sleep -Milliseconds 120
[AitiInput]::mouse_event(${up}, 0, 0, 0, [IntPtr]::Zero)`;
}

export function windowsScrollScript(x, y, dy = 0) {
  const notches = Math.max(1, Math.min(30, Math.round(Math.abs(Number(dy) || 120) / 120)));
  const delta = Number(dy) < 0 ? 120 : -120;
  return `${WINDOWS_PREFIX}
[AitiInput]::SetCursorPos(${Math.round(x)}, ${Math.round(y)})
for ($i = 0; $i -lt ${notches}; $i++) {
  [AitiInput]::mouse_event(0x0800, 0, 0, [uint32]${delta}, [IntPtr]::Zero)
  Start-Sleep -Milliseconds 50
}`;
}

/** Send text through the clipboard so CJK/emoji do not depend on keyboard layout. */
export function windowsTypeScript(text) {
  return `$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Windows.Forms
Set-Clipboard -Value ${psQuote(text)}
[System.Windows.Forms.SendKeys]::SendWait("^v")`;
}

export function windowsKeyScript(key) {
  const raw = String(key || "").trim();
  const aliases = {
    enter: "{ENTER}", return: "{ENTER}", tab: "{TAB}", escape: "{ESC}", esc: "{ESC}",
    backspace: "{BACKSPACE}", delete: "{DELETE}", space: " ",
    up: "{UP}", down: "{DOWN}", left: "{LEFT}", right: "{RIGHT}",
    home: "{HOME}", end: "{END}", pageup: "{PGUP}", pagedown: "{PGDN}",
  };
  const lower = raw.toLowerCase();
  let keys = aliases[lower] || raw;
  if (/^[a-z0-9]+$/i.test(raw) && raw.length > 1) keys = `{${raw.toUpperCase()}}`;
  if (/^ctrl\+/i.test(raw)) keys = `^${raw.slice(5)}`;
  else if (/^alt\+/i.test(raw)) keys = `%${raw.slice(4)}`;
  else if (/^shift\+/i.test(raw)) keys = `+${raw.slice(6)}`;
  return `$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait(${psQuote(keys)})`;
}

export function macTypeScript(text) {
  return `tell application "System Events" to keystroke ${JSON.stringify(String(text))}`;
}

export function macKeyScript(key) {
  const raw = String(key || "").trim().toLowerCase();
  const map = { enter: "return", return: "return", tab: "tab", escape: "escape", esc: "escape", backspace: "delete", delete: "delete", space: "space" };
  if (map[raw]) return `tell application "System Events" to key code ${({ return: 36, tab: 48, escape: 53, delete: 51, space: 49 }[map[raw]])}`;
  if (/^[a-z0-9]$/i.test(raw)) return `tell application "System Events" to keystroke ${JSON.stringify(raw)}`;
  return `tell application "System Events" to keystroke ${JSON.stringify(String(key || ""))}`;
}

export function macClickScript(x, y) {
  return `tell application "System Events" to click at {${Math.round(x)}, ${Math.round(y)}}`;
}


const WINDOWS_WINDOW = String.raw`
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class AitiWindow {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string win);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int ht, bool repaint);
}
"@
`;

/** PowerShell one-liner that prints the foreground window's title (Windows). */
export function windowsForegroundTitleScript() {
  // PowerShell does not treat \" as an escape inside double quotes — the DllImport
  // attribute must sit in single quotes or Add-Type silently fails.
  return "Add-Type -Namespace W -Name N -MemberDefinition '[DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); [DllImport(\"user32.dll\")] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n);'; "
    + "$h=[W.N]::GetForegroundWindow(); $sb=New-Object System.Text.StringBuilder 512; "
    + "[void][W.N]::GetWindowText($h,$sb,512); $sb.ToString()";
}

/** Command that prints the focused window title on the given platform. */
export function foregroundWindowCommand(platform = process.platform) {
  if (platform === "linux") return { file: "xdotool", args: ["getactivewindow", "getwindowname"] };
  if (platform === "darwin") return { file: "osascript", args: ["-e", 'tell application "System Events" to get name of first application process whose frontmost is true'] };
  return { file: "powershell", args: ["-NoProfile", "-Command", windowsForegroundTitleScript()] };
}

export function windowsFocusScript(title) {
  return `$ErrorActionPreference = "Stop"
${WINDOWS_WINDOW}
$h = [AitiWindow]::FindWindow($null, ${psQuote(title)})
if ($h -eq [IntPtr]::Zero) { throw "window not found: ${String(title).replace(/"/g, '')}" }
[AitiWindow]::ShowWindow($h, 9) | Out-Null
[AitiWindow]::SetForegroundWindow($h) | Out-Null`;
}

export function windowsWindowScript(title, box = {}) {
  const x = Math.round(Number(box.x) || 0), y = Math.round(Number(box.y) || 0);
  const w = Math.max(100, Math.round(Number(box.width) || 800));
  const h = Math.max(100, Math.round(Number(box.height) || 600));
  return `$ErrorActionPreference = "Stop"
${WINDOWS_WINDOW}
$h = [AitiWindow]::FindWindow($null, ${psQuote(title)})
if ($h -eq [IntPtr]::Zero) { throw "window not found: ${String(title).replace(/"/g, '')}" }
[AitiWindow]::MoveWindow($h, ${x}, ${y}, ${w}, ${h}, $true) | Out-Null`;
}


export function macFocusScript(title) {
  const t = JSON.stringify(String(title || ""));
  return `tell application "System Events"
  repeat with p in application processes
    repeat with w in windows of p
      if name of w is ${t} then
        set frontmost of p to true
        perform action "AXRaise" of w
        return
      end if
    end repeat
  end repeat
  error "window not found: " & ${t}
end tell`;
}

export function macWindowScript(title, box = {}) {
  const t = JSON.stringify(String(title || ""));
  const x = Math.round(Number(box.x) || 0), y = Math.round(Number(box.y) || 0);
  const w = Math.max(100, Math.round(Number(box.width) || 800));
  const h = Math.max(100, Math.round(Number(box.height) || 600));
  return `tell application "System Events"
  repeat with p in application processes
    repeat with w in windows of p
      if name of w is ${t} then
        set position of w to {${x}, ${y}}
        set size of w to {${w}, ${h}}
        return
      end if
    end repeat
  end repeat
  error "window not found: " & ${t}
end tell`;
}


const WINDOWS_GEOMETRY = String.raw`
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class AitiGeometry {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string win);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT rect);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
}
"@
`;

export function windowsWindowBoxScript(title) {
  return `$ErrorActionPreference = "Stop"
${WINDOWS_GEOMETRY}
$h = [AitiGeometry]::FindWindow($null, ${psQuote(title)})
if ($h -eq [IntPtr]::Zero) { throw "window not found: ${String(title).replace(/"/g, '')}" }
$r = New-Object AitiGeometry+RECT
[AitiGeometry]::GetWindowRect($h, [ref]$r) | Out-Null
Write-Output "$($r.Left),$($r.Top),$($r.Right - $r.Left),$($r.Bottom - $r.Top)"`;
}

export function windowsScreenBoxScript() {
  return `$ErrorActionPreference = "Stop"
${WINDOWS_GEOMETRY}
$w = [AitiGeometry]::GetSystemMetrics(0)
$h = [AitiGeometry]::GetSystemMetrics(1)
Write-Output "0,0,$w,$h"`;
}

export function macWindowBoxScript(title) {
  const t = JSON.stringify(String(title || ""));
  return `tell application "System Events"
  repeat with p in application processes
    repeat with w in windows of p
      if name of w is ${t} then
        set pos to position of w
        set sz to size of w
        return ((item 1 of pos) as string) & "," & ((item 2 of pos) as string) & "," & ((item 1 of sz) as string) & "," & ((item 2 of sz) as string)
      end if
    end repeat
  end repeat
  error "window not found: " & ${t}
end tell`;
}

export function macScreenBoxScript() {
  // system_profiler reports logical resolution (1440x900 on Retina, not 2880x1800).
  // Finder/System Events screen queries are blocked or hang over SSH/TCC.
  return `system_profiler SPDisplaysDataType -json 2>/dev/null | grep -m1 '"spdisplays_resolution"' | sed -E 's/.*"([0-9]+) x ([0-9]+)".*/0,0,\\1,\\2/'`;
}

export function buildWindowBox(platform, title) {
  if (platform === "win32") return { win: true, script: windowsWindowBoxScript(title) };
  if (platform === "darwin") return { file: "osascript", args: ["-e", macWindowBoxScript(title)] };
  return null;
}

export function buildScreenBox(platform) {
  if (platform === "win32") return { win: true, script: windowsScreenBoxScript() };
  if (platform === "darwin") return { file: "sh", args: ["-c", macScreenBoxScript()] };
  return null;
}

export function buildNativeInput(platform, action, step, point) {
  if (platform === "win32") {
    if (action === "os-click" || action === "os-dblclick" || action === "os-rightclick") {
      return { file: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", ""], win: true, script: windowsClickScript(point.x, point.y, action === "os-rightclick" ? "right" : "left", action === "os-dblclick" ? 2 : 1) };
    }
    if (action === "os-drag") return { win: true, script: windowsDragScript(step.fromPoint, step.toPoint) };
    if (action === "os-scroll") return { win: true, script: windowsScrollScript(point.x, point.y, step.dy) };
    if (action === "os-type") return { win: true, script: windowsTypeScript(step.text || "") };
    if (action === "os-key") return { win: true, script: windowsKeyScript(step.key || "") };
    if (action === "os-focus") return { win: true, script: windowsFocusScript(step.title || "") };
    if (action === "os-window") return { win: true, script: windowsWindowScript(step.title || "", step) };
  }
  if (platform === "darwin") {
    if (action === "os-click") return { file: "osascript", args: ["-e", macClickScript(point.x, point.y)] };
    if (action === "os-type") return { file: "osascript", args: ["-e", macTypeScript(step.text || "")] };
    if (action === "os-key") return { file: "osascript", args: ["-e", macKeyScript(step.key || "")] };
    if (action === "os-focus") return { file: "osascript", args: ["-e", macFocusScript(step.title || "")] };
    if (action === "os-window") return { file: "osascript", args: ["-e", macWindowScript(step.title || "", step)] };
  }
  return null;
}

/** Execute a native command and return stdout (window/screen geometry queries). */
export function runNativeQuery(desc, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const file = desc.file || (desc.win ? "powershell.exe" : "");
    if (!file) return reject(new Error("no native query command"));
    let args = desc.args || [];
    if (desc.win) {
      const encoded = Buffer.from(String(desc.script || ""), "utf16le").toString("base64");
      args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded];
    }
    const child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } reject(new Error("native query timed out")); }, timeoutMs);
    child.stdout?.on("data", (d) => { stdout = (stdout + d.toString()).slice(-4000); });
    child.stderr?.on("data", (d) => { stderr = (stderr + d.toString()).slice(-1200); });
    child.once("error", (e) => { clearTimeout(timer); reject(e); });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(`native query failed (${code}): ${stderr.trim()}`));
    });
  });
}

/** Execute a prepared native input command; Windows scripts are base64 encoded. */
export function runNativeInput(desc, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const file = desc.file || (desc.win ? "powershell.exe" : "");
    if (!file) return reject(new Error("no native input command"));
    let args = desc.args || [];
    if (desc.win) {
      const encoded = Buffer.from(String(desc.script || ""), "utf16le").toString("base64");
      args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded];
    }
    const child = spawn(file, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } reject(new Error("native input timed out")); }, timeoutMs);
    child.stderr?.on("data", (d) => { stderr = (stderr + d.toString()).slice(-1200); });
    child.once("error", (e) => { clearTimeout(timer); reject(e); });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`native input failed (${code}): ${stderr.trim()}`));
    });
  });
}
