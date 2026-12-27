import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const has = (bin) => { try { execFileSync("which", [bin], { stdio: "ignore" }); return true; } catch { return false; } };
const Xvfb = has("Xvfb"), xdotool = has("xdotool"), py = has("python3");
const DISPLAY = ":97";

test("caption overlay opens a titled always-on-top window", { skip: !Xvfb || !xdotool || !py ? "needs Xvfb/xdotool/python3" : false }, async () => {
  const xvfb = spawn("Xvfb", [DISPLAY, "-screen", "0", "640x480x24", "-nolisten", "tcp"], { stdio: "ignore" });
  try {
    await new Promise((r) => setTimeout(r, 700));
    const child = spawn("python3", [join(import.meta.dirname, "..", "runner", "caption-overlay.py"), "--x", "20", "--y", "300", "--width", "600", "--height", "100"], {
      env: { ...process.env, DISPLAY, PYTHONUNBUFFERED: "1" }, stdio: ["pipe", "ignore", "pipe"],
    });
    try {
      await new Promise((r) => setTimeout(r, 600));
      child.stdin.write(JSON.stringify({ text: "caption automated test" }) + "\n");
      await new Promise((r) => setTimeout(r, 400));
      const out = execFileSync("xdotool", ["search", "--name", "aiti-video-caption"], { env: { ...process.env, DISPLAY }, encoding: "utf8" });
      assert.ok(out.trim().length > 0, "window id");
    } finally { child.kill("SIGTERM"); }
  } finally { xvfb.kill("SIGTERM"); }
});
