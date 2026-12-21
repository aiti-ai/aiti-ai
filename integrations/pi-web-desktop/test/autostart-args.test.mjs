import assert from "node:assert/strict";
import test from "node:test";
import { autostartContent } from "../src/autostart.mjs";

// What --install-autostart pins so a desktop session (whose PATH is not the
// installing shell's) starts exactly what was resolved, and never installs.
const EXTRA = ["--pi-web-cli", "/home/u/.local/bin/pi-web", "--runtime", "/home/u/.bun/bin/bun", "--serve-port", "30141", "--install", "never"];

test("Linux autostart carries the pinned arguments after the headless start", () => {
  const text = autostartContent({ platform: "linux", runtimeBin: "/home/u/.bun/bin/bun", launcherPath: "/opt/pi-web-desktop.mjs", extraArgs: EXTRA });
  assert.match(
    text,
    /Exec=\/home\/u\/\.bun\/bin\/bun \/opt\/pi-web-desktop\.mjs --serve start --no-window --pi-web-cli \/home\/u\/\.local\/bin\/pi-web --runtime \/home\/u\/\.bun\/bin\/bun --serve-port 30141 --install never/,
  );
});

test("macOS LaunchAgent lists every pinned argument", () => {
  const text = autostartContent({ platform: "darwin", runtimeBin: "/usr/local/bin/bun", launcherPath: "/Applications/pi & web/launcher.mjs", extraArgs: EXTRA });
  assert.match(text, /<string>--pi-web-cli<\/string>\s*<string>\/home\/u\/\.local\/bin\/pi-web<\/string>/);
  assert.match(text, /<string>--install<\/string>\s*<string>never<\/string>/);
  assert.equal(text.match(/<string>/g).length, 2 + 4 + EXTRA.length + 2, "runtime, launcher, headless start, pinned args, plus the two log paths");
});

test("Windows startup script always quotes the two paths and only quotes pinned arguments that need it", () => {
  const text = autostartContent({
    platform: "win32",
    runtimeBin: "C:\\Program Files\\nodejs\\node.exe",
    launcherPath: "C:\\apps\\launcher.mjs",
    extraArgs: ["--pi-web-cli", "C:\\Users\\u\\AppData\\Roaming\\npm\\pi-web.cmd", "--runtime", "C:\\Program Files\\nodejs\\node.exe", "--install", "never"],
  });
  assert.match(
    text,
    /sh\.Run """C:\\Program Files\\nodejs\\node\.exe"" ""C:\\apps\\launcher\.mjs"" --serve start --no-window --pi-web-cli C:\\Users\\u\\AppData\\Roaming\\npm\\pi-web\.cmd --runtime ""C:\\Program Files\\nodejs\\node\.exe"" --install never", 0, False/,
  );
});
