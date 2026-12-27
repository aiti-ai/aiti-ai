import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCaptionServer, openCaptionWindow, loadPlaywright, CAPTION_TITLE, captionStyleQuery, captionUrl } from "../runner/caption-server.mjs";

/**
 * Shared live caption bar: loopback SSE page + frameless Chromium `--app` window.
 * These tests are environment-gated (need DISPLAY + playwright Chromium + xdotool)
 * and are the cross-machine check for the desktop `subtitle.mode:"overlay"` path.
 */
const has = (bin) => { try { execFileSync("which", [bin], { stdio: "ignore" }); return true; } catch { return false; } };
const DISPLAY = process.env.DISPLAY || "";
const env = { ...process.env, DISPLAY };
const displayAlive = (() => { try { execFileSync("xdpyinfo", [], { env, stdio: "ignore" }); return true; } catch { return false; } })();
const ready = DISPLAY && displayAlive && has("xdotool");

function windowIds() {
  try {
    return execFileSync("xdotool", ["search", "--name", CAPTION_TITLE], { env, encoding: "utf8" }).trim().split("\n").filter(Boolean);
  } catch { return []; }
}

function wmStateAbove(id) {
  try {
    const out = execFileSync("xprop", ["-id", id, "_NET_WM_STATE"], { env, encoding: "utf8" });
    return out.includes("_NET_WM_STATE_ABOVE");
  } catch { return null; }
}

test("caption style query clamps numbers and encodes CSS colors", () => {
  assert.equal(
    captionStyleQuery({ fontSize: 42, fontWeight: 900, radius: 6, color: "#ff0", background: "transparent" }),
    "fontSize=42&weight=900&radius=6&color=%23ff0&bg=transparent",
  );
  // Out-of-range numbers clamp; long/invalid color strings are dropped.
  assert.equal(captionStyleQuery({ fontSize: 999, fontWeight: 1, radius: -5, color: "x".repeat(80) }), "fontSize=120&weight=100&radius=0");
  assert.equal(captionStyleQuery({}), "");
  assert.equal(
    captionUrl("http://127.0.0.1:1/caption-bar.html", { bubble: true, style: { fontSize: 42, background: "rgba(1,2,3,.5)" } }),
    "http://127.0.0.1:1/caption-bar.html?fontSize=42&bg=rgba%281%2C2%2C3%2C.5%29&bubble=1",
  );
  assert.equal(captionUrl("http://127.0.0.1:1/caption-bar.html"), "http://127.0.0.1:1/caption-bar.html");
});

test("caption page applies style query params", async (t) => {
  let chromium;
  try {
    ({ chromium } = await loadPlaywright());
  } catch (e) {
    t.skip(`playwright unavailable: ${e.message}`);
    return;
  }
  let srv = null, browser = null;
  const dir = mkdtempSync(join(tmpdir(), "vs-caption-style-"));
  try {
    srv = await startCaptionServer(dir);
    try {
      browser = await chromium.launch({ headless: true });
    } catch (e) {
      t.skip(`chromium unavailable: ${e.message}`);
      return;
    }
    const page = await browser.newPage({ viewport: { width: 800, height: 160 } });
    const url = captionUrl(`http://127.0.0.1:${srv.port}/caption-bar.html`, {
      bubble: true,
      style: { fontSize: 42, fontWeight: 800, color: "#ff0000", background: "transparent", radius: 8 },
    });
    await page.goto(url);
    srv.broadcast({ kind: "subtitle", text: "STYLE TEST" });
    await page.waitForFunction(() => document.getElementById("text")?.textContent === "STYLE TEST");
    const css = await page.evaluate(() => {
      const s = getComputedStyle(document.getElementById("bar"));
      return {
        fontSize: s.fontSize,
        fontWeight: s.fontWeight,
        color: s.color,
        background: s.backgroundColor,
        radius: s.borderTopLeftRadius,
        border: s.borderTopStyle,
      };
    });
    assert.equal(css.fontSize, "42px");
    assert.equal(css.fontWeight, "800");
    assert.equal(css.color, "rgb(255, 0, 0)");
    assert.equal(css.background, "rgba(0, 0, 0, 0)");
    assert.equal(css.radius, "8px");
    assert.equal(css.border, "none");

    // Defaults stay intact when no style query is present.
    await page.goto(`http://127.0.0.1:${srv.port}/caption-bar.html?bubble=1`);
    srv.broadcast({ kind: "subtitle", text: "DEFAULTS" });
    await page.waitForFunction(() => document.getElementById("text")?.textContent === "DEFAULTS");
    const fallback = await page.evaluate(() => {
      const s = getComputedStyle(document.getElementById("bar"));
      return { fontSize: s.fontSize, background: s.backgroundColor, radius: s.borderTopLeftRadius, border: s.borderTopStyle };
    });
    assert.equal(fallback.fontSize, "30px");
    assert.equal(fallback.background, "rgba(12, 14, 18, 0.92)");
    assert.equal(fallback.radius, "14px");
    assert.equal(fallback.border, "solid");
  } finally {
    try { await browser?.close(); } catch { /* gone */ }
    try { srv?.close(); } catch { /* gone */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("caption bar opens a frameless window and pushes subtitles", { skip: !ready ? "needs a reachable DISPLAY + xdotool" : false }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-caption-bar-"));
  let srv = null, cap = null;
  try {
    srv = await startCaptionServer(dir);
    const { chromium } = await loadPlaywright();
    cap = await openCaptionWindow(chromium, `http://127.0.0.1:${srv.port}/caption-bar.html`, {
      width: 700, height: 100, x: 200, y: 500, onTop: true,
    });
    await new Promise((r) => setTimeout(r, 1200));
    srv.broadcast({ kind: "subtitle", text: "CAPTION BAR TEST" });
    await new Promise((r) => setTimeout(r, 800));
    const ids = windowIds();
    assert.ok(ids.length > 0, "caption window exists");
    // Always-on-top is best-effort (needs a WM); report but do not fail without one.
    const above = wmStateAbove(ids[0]);
    if (above === false) console.log("note: caption window is not ABOVE (no WM / WM ignores _NET_WM_STATE)");
  } finally {
    try { await cap?.browser.close(); } catch { /* gone */ }
    srv?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("caption bar coexists with a second browser window (demo page)", { skip: !ready ? "needs a reachable DISPLAY + xdotool" : false }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-caption-two-"));
  let srv = null, cap = null, demo = null;
  try {
    srv = await startCaptionServer(dir);
    const { chromium } = await loadPlaywright();
    cap = await openCaptionWindow(chromium, `http://127.0.0.1:${srv.port}/caption-bar.html`, {
      width: 700, height: 100, x: 200, y: 500, onTop: true,
    });
    // A second, independent browser stands in for the automated demo page.
    demo = await chromium.launch({ headless: false, args: ["--app=http://127.0.0.1:9/", "--window-size=900,600", "--window-position=100,80"] });
    await new Promise((r) => setTimeout(r, 1500));
    assert.ok(windowIds().length > 0, "caption window still up alongside the demo browser");
    assert.ok(demo.isConnected(), "demo browser alive");
  } finally {
    try { await cap?.browser.close(); } catch { /* gone */ }
    try { await demo?.close(); } catch { /* gone */ }
    srv?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
