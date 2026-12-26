import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  captureDesktopPng, clampBox, listDesktopWindows, parseWmctrlList, parseXrandrMonitors, parseXdpyinfoScreen, resolveDesktopEnv, windowBox,
} from "../server/desktop-probe.ts";

const hasDisplay = (() => { try { execFileSync("xdpyinfo", [], { stdio: "ignore" }); return true; } catch { return false; } })();
const hasFfmpeg = (() => { try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); return true; } catch { return false; } })();

test("parseWmctrlList keeps positive windows and sorts by title", () => {
  const rows = parseWmctrlList([
    "0x03a00003  0 100 200 800 600 host Beta",
    "0x03a00004 -1 0 0 0 0 host Zero",
    "not a row",
    "0x03a00005  1 5 6 640 480 host Alpha",
  ].join("\n"));
  assert.deepEqual(rows.map((r) => r.title), ["Alpha", "Beta"]);
  assert.deepEqual(rows[1], { id: "0x03a00003", desktop: "0", x: 100, y: 200, width: 800, height: 600, title: "Beta" });
});

test("parseXrandrMonitors reads multiple monitor objects", () => {
  const rows = parseXrandrMonitors([
    "Monitors: 2",
    " 0: +*HDMI-A-0 1920/509x1080/286+0+0  HDMI-A-0",
    " 1: +DP-1 2560/600x1440/340+1920+0  DP-1",
  ].join("\n"));
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { index: 0, name: "HDMI-A-0", output: "HDMI-A-0", x: 0, y: 0, width: 1920, height: 1080, primary: true });
  assert.deepEqual(rows[1], { index: 1, name: "DP-1", output: "DP-1", x: 1920, y: 0, width: 2560, height: 1440, primary: false });
});

test("parseXdpyinfoScreen reads dimensions", () => {
  assert.deepEqual(parseXdpyinfoScreen("  dimensions:    1920x1080 pixels (508x285 millimeters)"), { width: 1920, height: 1080 });
  assert.equal(parseXdpyinfoScreen("no dimensions"), null);
});

test("clampBox clamps negatives and extremes", () => {
  assert.deepEqual(clampBox({ x: -5, y: -1, width: 1, height: 1 }), { x: 0, y: 0, width: 16, height: 16 });
  assert.deepEqual(clampBox({ x: 1.4, y: 2.6, width: 99999, height: 99999 }), { x: 1, y: 3, width: 7680, height: 4320 });
  assert.deepEqual(clampBox({}), { x: 0, y: 0, width: 1280, height: 720 });
});

test("desktop windows + capture preview", { skip: !hasDisplay || !hasFfmpeg ? "needs DISPLAY + ffmpeg" : false }, async (t) => {
  const env = await resolveDesktopEnv("host");
  const windows = await listDesktopWindows(env);
  assert.ok(Array.isArray(windows));
  if (!windows.length) { t.skip("virtual desktop has no X11 windows at this moment"); return; }
  const png = await captureDesktopPng(env, { x: 0, y: 0, width: 160, height: 120 });
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.ok(png.length > 100);
});

test("windowBox resolves an existing X11 window", { skip: !hasDisplay ? "needs DISPLAY" : false }, async () => {
  const env = await resolveDesktopEnv("host");
  const windows = (await listDesktopWindows(env)).filter((w) => w.width >= 64 && w.height >= 64);
  if (!windows.length) return; // CI can expose a desktop without windows
  const w = windows[0];
  const escaped = w.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const box = await windowBox(env, `^${escaped}$`);
  assert.equal(box.width, w.width);
  assert.equal(box.height, w.height);
});
