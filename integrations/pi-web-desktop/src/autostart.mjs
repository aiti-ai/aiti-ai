// Per-user login autostart for the background pi-web server.
//
// The desktop window is not needed at login: the useful thing to start is the
// local server. Each platform gets its native, user-level mechanism (no admin):
// Linux XDG autostart, macOS LaunchAgent, Windows Startup folder script.
// File writing is injectable so tests can exercise all three on any machine.

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const APP_ID = "pi-web-desktop";
const HEADLESS_START = ["--serve", "start", "--no-window"];

export function autostartPath({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  if (platform === "win32") {
    return join(env.APPDATA || join(home, "AppData", "Roaming"), "Microsoft", "Windows", "Start Menu", "Programs", "Startup", `${APP_ID}.vbs`);
  }
  if (platform === "darwin") return join(home, "Library", "LaunchAgents", `ai.aiti.${APP_ID}.plist`);
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), "autostart", `${APP_ID}.desktop`);
}

/** Quote one Exec argument per the Desktop Entry spec. */
export function desktopExecArg(value) {
  const text = String(value);
  if (!/[\s"'\\$`<>~|&;*?#()]/.test(text)) return text;
  return `"${text.replace(/(["`$\\])/g, "\\$1")}"`;
}

function commandLine({ runtimeBin, launcherPath, extraArgs = [] }) {
  return [runtimeBin, launcherPath, ...HEADLESS_START, ...extraArgs].map(desktopExecArg).join(" ");
}

/** Quote a Windows command argument only when Run()'s parser needs it. */
function cmdArg(value) {
  const text = String(value);
  return /[\s"]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function xmlEscape(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[char]);
}

export function autostartContent({
  platform = process.platform,
  runtimeBin,
  launcherPath,
  logPath,
  extraArgs = [],
} = {}) {
  if (platform === "win32") {
    const command = [`"${runtimeBin}"`, `"${launcherPath}"`, ...HEADLESS_START, ...extraArgs.map(cmdArg)].join(" ");
    const literal = command.replace(/"/g, '""');
    return [
      "' Start the local pi-web server at login, with no console window.",
      "Set sh = CreateObject(\"WScript.Shell\")",
      `sh.Run "${literal}", 0, False`,
      "",
    ].join("\r\n");
  }
  if (platform === "darwin") {
    const args = [runtimeBin, launcherPath, ...HEADLESS_START, ...extraArgs]
      .map((arg) => `    <string>${xmlEscape(arg)}</string>`)
      .join("\n");
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>ai.aiti.${APP_ID}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>${xmlEscape(logPath || "/tmp/pi-web-desktop-autostart.log")}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(logPath || "/tmp/pi-web-desktop-autostart.log")}</string>
</dict>
</plist>
`;
  }
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Name=pi-web desktop server",
    `Exec=${commandLine({ runtimeBin, launcherPath, extraArgs })}`,
    "Terminal=false",
    "NoDisplay=true",
    "X-GNOME-Autostart-enabled=true",
    "",
  ].join("\n");
}

export function installAutostart({
  path,
  content,
  mkdir = mkdirSync,
  write = writeFileSync,
} = {}) {
  mkdir(dirname(path), { recursive: true });
  write(path, content, { mode: 0o644 });
  return path;
}

export function uninstallAutostart({ path, remove = rmSync } = {}) {
  remove(path, { force: true });
  return path;
}

export function autostartStatus({ path, exists = existsSync } = {}) {
  return { path, installed: exists(path) };
}
