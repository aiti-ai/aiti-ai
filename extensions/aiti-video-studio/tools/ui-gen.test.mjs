import test from "node:test";
import assert from "node:assert/strict";

const UI_URL = process.env.AITI_VIDEO_STUDIO_UI_URL || "http://127.0.0.1:30142/dev/";
const API = "/api/extensions/aiti-video-studio";
const API_ABS = `${UI_URL.replace(/\/$/, "")}${API}`;

async function reachable() {
  try { const r = await fetch(`${UI_URL}api/extensions/aiti-video-studio/projects`, { signal: AbortSignal.timeout(3000) }); return r.ok; } catch { return false; }
}

test("scene inspector shows ai-gen candidate wall", { skip: !(await reachable()) ? `pi-web UI not reachable: ${UI_URL}` : false, timeout: 90_000 }, async () => {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  const name = `gen-ui-${Date.now()}`;
  let projectId = "";
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(UI_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(3000);
    projectId = await page.evaluate(async ({ name, API }) => {
      const created = await fetch(API + "/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, template: "blank" }) }).then((r) => r.json());
      if (!created.ok) throw new Error(created.error || "create failed");
      const exp = await fetch(API + "/projects/export?project=" + encodeURIComponent(created.id)).then((r) => r.json());
      if (!exp?.scene) throw new Error(`export failed for ${created.id}: ${exp?.error || "no scene"}`);
      exp.scene.steps = [{ action: "ai-gen-image", id: "hero", prompt: "blue sky", count: 2, pick: "c1", durationMs: 800 }];
      const saved = await fetch(API + "/scene", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: created.id, scene: exp.scene }) }).then((r) => r.json());
      if (!saved.ok) throw new Error((saved.errors || [saved.error]).join("; "));
      // A reload right before the suite runs can leave a handler half-initialised;
      // one retry keeps the check about behaviour instead of reload timing.
      let generated = await fetch(API + "/gen/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: created.id, id: "hero" }) }).then((r) => r.json());
      if (!generated.ok) {
        await new Promise((r) => setTimeout(r, 1500));
        generated = await fetch(API + "/gen/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: created.id, id: "hero" }) }).then((r) => r.json());
      }
      if (!generated.ok) throw new Error(generated.error || "gen/run failed");
      return created.id;
    }, { name, API: API_ABS });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForTimeout(4000);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("aiti-video-studio:open")));
    await page.locator('[data-vs-panel="1"]').waitFor({ state: "visible", timeout: 30000 });
    // Deterministic switch: the sidebar list is populated asynchronously right after a
    // reload, so clicking a row can load another project's scene (the reason gen/run
    // returned 404 intermittently). The panel exposes an id-based entry point instead.
    // The panel refreshes its project list on mount, so the hook must be retried
    // until the id is actually loaded (a fixed sleep is racy on a loaded host).
    await page.waitForFunction((id) => window.__aitiVideoStudio?.projectId === id, projectId, { timeout: 20000 }).catch(async () => {
      await page.evaluate(async (id) => {
        const w = window;
        if (!w.__aitiVideoStudio?.openProject) throw new Error("panel hook missing");
        w.__aitiVideoStudio.openProject(id);
      }, projectId);
      await page.waitForFunction((id) => window.__aitiVideoStudio?.sceneProjectId === id, projectId, { timeout: 30000 });
    });
    const shown = await page.evaluate(() => window.__aitiVideoStudio?.projectId || "");
    assert.equal(shown, projectId, `panel is showing "${shown}" instead of "${projectId}"`);
    await page.waitForTimeout(1200);
    // The panel may still be mounting after the programmatic project switch; wait for
    // the tab strip itself before clicking (a bare click timeout hides the cause).
    await page.locator("[data-vs-tabs] button").first().waitFor({ state: "visible", timeout: 30000 });
    const sceneTab = page.locator("[data-vs-tabs] button").filter({ hasText: /场景|Scene/i }).first();
    await sceneTab.waitFor({ state: "visible", timeout: 30000 });
    await sceneTab.click();
    await page.waitForTimeout(1800);
    // Select the first step in the scene list so the inspector renders.
    await page.locator('[data-vs-step-index="0"]').first().waitFor({ state: "visible", timeout: 20000 });
    await page.locator('[data-vs-step-index="0"]').first().click();
    await page.waitForTimeout(800);
    // The panel mounts a lot of editor UI; under full-suite load (dev server also
    // compiling for other tests) 8s was not enough.
    await page.locator("[data-vs-gen]").first().waitFor({ state: "visible", timeout: 25000 });
    const generate = page.locator("[data-vs-gen-run]").first();
    assert.ok(await generate.isVisible());
    const apiResponse = page.waitForResponse((r) => r.url().includes("/gen/run"), { timeout: 60000 });
    await generate.click();
    const response = await apiResponse;
    const body = await response.text();
    assert.ok(response.ok(), `gen/run failed: HTTP ${response.status()} ${body.slice(0, 300)}`);
    assert.ok(body.includes('"candidates"'), `gen/run response: ${body.slice(0, 300)}`);
    await page.locator('img[alt="c1"]').first().waitFor({ state: "visible", timeout: 30000 });
    await page.locator('img[alt="c2"]').first().waitFor({ state: "visible", timeout: 30000 });
  } finally {
    try {
      await fetch(`${API_ABS}/projects/delete`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: projectId }) });
    } catch { /* best effort */ }
    await browser.close().catch(() => {});
  }
});
