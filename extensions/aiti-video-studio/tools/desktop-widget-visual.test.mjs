import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPTION_TITLE, desktopWidgetBin, openWidgetWindow, startCaptionServer } from "../runner/caption-server.mjs";

const has = (bin) => { try { execFileSync("which", [bin], { stdio: "ignore" }); return true; } catch { return false; } };
const bin = desktopWidgetBin();
const DISPLAY = process.env.DISPLAY || "";
const disabled = process.env.AITI_TEST_SKIP_DESKTOP_WIDGET_VISUAL === "1";
const ready = !disabled && DISPLAY && bin && existsSync(bin)
  && has("xdotool") && has("import") && has("convert") && has("tesseract");

test("desktop-widget caption is readable on the virtual/default desktop", { skip: !ready ? (disabled ? "disabled by AITI_TEST_SKIP_DESKTOP_WIDGET_VISUAL=1" : "needs DISPLAY + widget + ImageMagick + tesseract") : false }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "widget-visual-"));
  let srv = null, cap = null;
  try {
    srv = await startCaptionServer(dir);
    const url = `http://127.0.0.1:${srv.port}/caption-bar.html?bubble=1`;
    const args = { width: 700, height: 120, x: 100, y: 500, clickThrough: true, bin };
    // GTK init can fail transiently when the shared Xvfb is saturated by other
    // window/Chromium tests in the same run (`Failed to initialize GTK`, exit 101).
    // One retry keeps the assertion honest — a widget that never starts still fails.
    // Three attempts with growing back-off: GTK init failures come from Xvfb saturation
    // (other Chromium/ffmpeg tests in the same run), not from the widget itself.
    for (let attempt = 0; attempt < 3 && !cap; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 1500 * attempt * 2));
      cap = await openWidgetWindow(url, args);
    }
    assert.ok(cap, "widget window started (GTK init failed 3x — check DISPLAY/Xvfb load)");
    srv.broadcast({ kind: "subtitle", text: "DESKTOP WIDGET VISUAL TEST" });
    await new Promise((r) => setTimeout(r, 1200));
    const shot = join(dir, "screen.png");
    const crop = join(dir, "crop.png");
    const id = execFileSync("xdotool", ["search", "--sync", "--name", CAPTION_TITLE], { env: { ...process.env, DISPLAY }, encoding: "utf8", timeout: 10000 }).trim().split("\n")[0];
    execFileSync("xdotool", ["windowraise", id], { env: { ...process.env, DISPLAY }, stdio: "ignore" });
    await new Promise((r) => setTimeout(r, 300));
    const geoRaw = execFileSync("xdotool", ["getwindowgeometry", "--shell", id], { env: { ...process.env, DISPLAY }, encoding: "utf8" });
    const geo = Object.fromEntries(geoRaw.trim().split("\n").map((x) => x.split("=")));
    execFileSync("import", ["-window", "root", shot], { env: { ...process.env, DISPLAY }, stdio: "ignore" });
    execFileSync("convert", [shot, "-crop", `${geo.WIDTH}x${geo.HEIGHT}+${geo.X}+${geo.Y}`, crop]);
    const text = execFileSync("tesseract", [crop, "stdout", "--psm", "6"], { encoding: "utf8" });
    assert.match(text, /VISUAL\s+TEST/i);
  } finally {
    try { await cap?.browser.close(); } catch { /* gone */ }
    try { srv?.close(); } catch { /* gone */ }
    rmSync(dir, { recursive: true, force: true });
  }
});
