import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPlaywright } from "../runner/caption-server.mjs";

const has = (bin) => { try { execFileSync("which", [bin], { stdio: "ignore" }); return true; } catch { return false; } };
const DISPLAY = process.env.DISPLAY || "";
const displayAlive = (() => { try { execFileSync("xdpyinfo", [], { stdio: "ignore" }); return true; } catch { return false; } })();
const XAUTH = process.env.XAUTHORITY || "";
// Pass the display env explicitly: under a loaded suite process.env can be mutated
// by a spawned headed browser, and xdotool then reports "Can't open display: (null)".
const xenv = { ...process.env, ...(DISPLAY ? { DISPLAY } : {}), ...(XAUTH ? { XAUTHORITY: XAUTH } : {}) };
const ready = DISPLAY && displayAlive && has("xdotool");

test("hybrid visible browser: app window + click/type", { skip: !ready ? "needs reachable DISPLAY + xdotool" : false }, async () => {
  const profile = mkdtempSync(join(tmpdir(), "vs-hybrid-browser-"));
  let ctx;
  try {
    const { chromium } = await loadPlaywright();
    ctx = await chromium.launchPersistentContext(profile, {
      headless: false,
      args: ["--app=about:blank", "--window-size=700,520", "--window-position=20,20", "--no-first-run", "--no-default-browser-check"],
      viewport: { width: 700, height: 520 },
    });
    const page = ctx.pages()[0] || await ctx.newPage();
    await page.setContent(`<!doctype html><title>VS Hybrid Probe</title><input id="name"/><button id="go" onclick="document.getElementById('out').textContent='hello '+document.getElementById('name').value">Go</button><div id="out"></div>`);
    await page.click("#name");
    // fill is reliable under a loaded X server; page.type can drop keys when
    // another headed capturer/tests run in parallel.
    await page.fill("#name", "hybrid");
    await page.click("#go");
    assert.match(await page.textContent("#out"), /hello hybrid/);
    await new Promise((r) => setTimeout(r, 600));
    const ids = execFileSync("xdotool", ["search", "--name", "VS Hybrid Probe"], { encoding: "utf8", env: xenv }).trim().split("\n").filter(Boolean);
    assert.ok(ids.length > 0, "visible app window exists");
  } finally {
    try { await ctx?.close(); } catch { /* gone */ }
    rmSync(profile, { recursive: true, force: true });
  }
});
