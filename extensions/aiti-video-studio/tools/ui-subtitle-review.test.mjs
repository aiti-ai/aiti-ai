import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const UI_URL = process.env.AITI_VIDEO_STUDIO_UI_URL || "http://127.0.0.1:30142/dev/";
const API_ABS = `${UI_URL.replace(/\/$/, "")}/api/extensions/aiti-video-studio`;

async function reachable() {
  try { const r = await fetch(`${API_ABS}/health`, { signal: AbortSignal.timeout(3000) }); return r.ok; } catch { return false; }
}
async function json(path, init) {
  const r = await fetch(`${API_ABS}${path}`, init);
  const d = await r.json().catch(() => ({}));
  assert.ok(r.ok && d.ok !== false, `${path}: HTTP ${r.status} ${d.error || ""}`);
  return d;
}

/**
 * Small deterministic clip for the review player. WebM/VP9 on purpose: the bundled
 * Playwright Chromium cannot decode H.264, so an mp4 never reaches readyState 2 in
 * tests (real Chrome does).
 */
function tinyClip(dir) {
  const file = join(dir, "clip.webm");
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x112233:s=320x180:d=2:r=12", "-c:v", "libvpx-vp9", "-b:v", "200k", file], { timeout: 60_000 });
  return readFileSync(file);
}

test("subtitle review plays a media step, seeks by cue and imports segments", { skip: !(await reachable()) ? `pi-web UI not reachable: ${UI_URL}` : false, timeout: 180_000 }, async () => {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  const tmp = mkdtempSync(join(tmpdir(), "vs-subreview-"));
  let projectId = "";
  try {
    const clip = tinyClip(tmp);
    const created = await json("/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: `subreview-${Date.now()}`, template: "blank" }) });
    projectId = created.id;
    const upload = await fetch(`${API_ABS}/projects/assets?project=${encodeURIComponent(projectId)}&name=clip.webm`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: clip,
    });
    const up = await upload.json();
    assert.ok(upload.ok && up.ok !== false, `asset upload: HTTP ${upload.status} ${up.error || ""}`);
    const exp = await json(`/projects/export?project=${encodeURIComponent(projectId)}`);
    exp.scene.steps = [{
      action: "media", kind: "video", src: up.path || "assets/clip.webm", durationMs: 2000,
      subtitle: { mode: "explicit", position: "bottom", segments: [
        { text: "ONE", startMs: 0, endMs: 900 },
        { text: "TWO", startMs: 1000, endMs: 1900 },
      ] },
    }];
    await json("/scene", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: projectId, scene: exp.scene }) });

    const page = await browser.newPage({ viewport: { width: 1280, height: 880 } });
    await page.goto(UI_URL, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForTimeout(2500);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("aiti-video-studio:open")));
    await page.locator('[data-vs-panel="1"]').waitFor({ state: "visible", timeout: 30000 });
    await page.evaluate((id) => window.__aitiVideoStudio?.openProject?.(id), projectId);
    await page.waitForFunction((id) => window.__aitiVideoStudio?.sceneProjectId === id, projectId, { timeout: 30000 });
    await page.locator("[data-vs-tabs] button").filter({ hasText: /场景|Scene/i }).first().click();
    await page.locator('[data-vs-step-index="0"]').first().waitFor({ state: "visible", timeout: 20000 });
    await page.locator('[data-vs-step-index="0"]').first().click();

    const review = page.locator("[data-vs-subreview]").first();
    await review.waitFor({ state: "visible", timeout: 25000 });
    assert.equal(await page.locator("[data-vs-subcue]").count(), 2);

    // clicking the second cue seeks the player (wait for metadata: a seek before
    // loadedmetadata is dropped by the browser, which made this flaky)
    await page.waitForFunction(() => {
      const v = document.querySelector("[data-vs-subreview] video");
      return !!v && v.readyState >= 2;
    }, undefined, { timeout: 20000 });
    await page.locator('[data-vs-subcue="1"]').click();
    await page.waitForFunction(() => {
      const v = document.querySelector("[data-vs-subreview] video");
      return !!v && v.currentTime >= 0.9;
    }, undefined, { timeout: 10000 });
    const time = await page.locator("[data-vs-subreview] video").evaluate((v) => v.currentTime);
    assert.ok(time >= 0.9, `expected seek to >=0.9s, got ${time}`);

    // cue import replaces the segment list (single cue → one row + one editor row)
    const importFile = join(tmp, "segments.json");
    writeFileSync(importFile, JSON.stringify([{ text: "IMPORTED", startMs: 0, endMs: 1200 }]));
    await page.locator("[data-vs-sub-import-file]").first().setInputFiles(importFile);
    await page.locator("[data-vs-sub-msg]").first().waitFor({ state: "visible", timeout: 10000 });
    await page.waitForFunction(() => {
      const rows = Array.from(document.querySelectorAll("[data-vs-subcue]"));
      return rows.length === 1 && /IMPORTED/.test(rows[0]?.textContent || "");
    }, undefined, { timeout: 15000 });
  } finally {
    try { await fetch(`${API_ABS}/projects/delete`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: projectId }) }); } catch { /* best effort */ }
    await browser.close().catch(() => {});
  }
});
