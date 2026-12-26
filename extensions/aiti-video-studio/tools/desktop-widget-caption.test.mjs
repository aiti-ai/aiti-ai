import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPTION_TITLE, desktopWidgetBin, openWidgetWindow, startCaptionServer } from "../runner/caption-server.mjs";
import { ANNOTATE_WINDOW_TITLE, annotatePageHtml, planAnnotateLayout } from "../runner/annotate.mjs";

const has = (bin) => { try { execFileSync("which", [bin], { stdio: "ignore" }); return true; } catch { return false; } };
const bin = desktopWidgetBin();
const Xvfb = has("Xvfb"), xdotool = has("xdotool");
const DISPLAY = ":96";

async function waitDisplay(display = DISPLAY) {
  for (let i = 0; i < 60; i++) {
    try { execFileSync("xdpyinfo", [], { env: { ...process.env, DISPLAY: display }, timeout: 1000, stdio: "ignore" }); return; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  throw new Error(`Xvfb ${display} did not start`);
}

test("desktop-widget command is discoverable and caption scene validates", async () => {
  assert.ok(bin && existsSync(bin), "aiti-desktop-widget should be installed");
  const { validateScene } = await import("../server/scene.ts");
  const result = validateScene({
    version: 1, name: "desktop-widget schema", surface: "desktop",
    target: { display: "host" },
    system: { caption: { backend: "widget", desktopWidgetBin: bin } },
    steps: [{ action: "os-wait", ms: 100 }],
  });
  assert.equal(result.ok, true, result.errors?.join("; "));
});

test("aiti-desktop-widget opens the caption URL shell", { skip: !Xvfb || !xdotool || !bin || !existsSync(bin) ? "needs aiti-desktop-widget + Xvfb + xdotool" : false }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-desktop-widget-"));
  const oldDisplay = process.env.DISPLAY;
  const xvfb = spawn("Xvfb", [DISPLAY, "-screen", "0", "640x480x24", "-nolisten", "tcp"], { stdio: "ignore" });
  let srv = null, cap = null;
  try {
    await waitDisplay();
    process.env.DISPLAY = DISPLAY;
    srv = await startCaptionServer(dir);
    cap = await openWidgetWindow(`http://127.0.0.1:${srv.port}/caption-bar.html?bubble=1`, {
      width: 600, height: 100, x: 20, y: 300, clickThrough: true, bin,
    });
    assert.ok(cap, "desktop-widget window started");
    srv.broadcast({ kind: "subtitle", text: "desktop widget automated test" });
    const out = execFileSync("xdotool", ["search", "--sync", "--name", CAPTION_TITLE], {
      env: { ...process.env, DISPLAY }, encoding: "utf8", timeout: 15000,
    });
    assert.ok(out.trim().length > 0, "caption window exists");
  } finally {
    try { await cap?.browser.close(); } catch { /* gone */ }
    try { srv?.close(); } catch { /* gone */ }
    try { if (oldDisplay === undefined) delete process.env.DISPLAY; else process.env.DISPLAY = oldDisplay; } catch { /* restore */ }
    try { xvfb.kill("SIGTERM"); } catch { /* gone */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("aiti-desktop-widget renders a served annotation page", { skip: !Xvfb || !xdotool || !bin || !existsSync(bin) ? "needs aiti-desktop-widget + Xvfb + xdotool" : false }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-desktop-annotate-"));
  const oldDisplay = process.env.DISPLAY;
  const ANN_DISPLAY = ":97"; // keep clear of the caption test's :96
  const xvfb = spawn("Xvfb", [ANN_DISPLAY, "-screen", "0", "640x480x24", "-nolisten", "tcp"], { stdio: "ignore" });
  let srv = null, cap = null;
  try {
    await waitDisplay(ANN_DISPLAY);
    process.env.DISPLAY = ANN_DISPLAY;
    srv = await startCaptionServer(dir, { projectDir: dir });
    const layout = planAnnotateLayout({
      marks: [{ n: 1, box: { x: 40, y: 40, width: 200, height: 80 }, label: "LIVE", color: "#ef4444" }],
      viewport: { width: 600, height: 300 }, legend: { enabled: true, title: "Legend" }, style: {},
    });
    writeFileSync(join(dir, "annotate-widget-0.html"), annotatePageHtml({ layout, style: {}, width: 600, height: 300 }));
    cap = await openWidgetWindow(`http://127.0.0.1:${srv.port}/run/annotate-widget-0.html`, {
      width: 600, height: 300, x: 10, y: 10, clickThrough: true, bin, title: ANNOTATE_WINDOW_TITLE,
    });
    assert.ok(cap, "annotation widget window started");
    const out = execFileSync("xdotool", ["search", "--sync", "--name", ANNOTATE_WINDOW_TITLE], {
      env: { ...process.env, DISPLAY: ANN_DISPLAY }, encoding: "utf8", timeout: 15000,
    });
    assert.ok(out.trim().length > 0, "annotation window exists");
  } finally {
    try { await cap?.browser.close(); } catch { /* gone */ }
    try { srv?.close(); } catch { /* gone */ }
    try { if (oldDisplay === undefined) delete process.env.DISPLAY; else process.env.DISPLAY = oldDisplay; } catch { /* restore */ }
    try { xvfb.kill("SIGTERM"); } catch { /* gone */ }
    rmSync(dir, { recursive: true, force: true });
  }
});
