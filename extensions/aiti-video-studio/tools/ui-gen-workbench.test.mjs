import test from "node:test";
import assert from "node:assert/strict";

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

/** Open the panel and switch to a project deterministically (id-based hook). */
async function openProject(page, projectId) {
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("aiti-video-studio:open")));
  await page.locator('[data-vs-panel="1"]').waitFor({ state: "visible", timeout: 30000 });
  await page.evaluate((id) => window.__aitiVideoStudio?.openProject?.(id), projectId);
  await page.waitForFunction((id) => window.__aitiVideoStudio?.sceneProjectId === id, projectId, { timeout: 30000 });
  await page.locator("[data-vs-tabs] button").filter({ hasText: /场景|Scene/i }).first().click();
  await page.waitForTimeout(1200);
}

/** Select a scene step deterministically by its index in the scene list. */
async function selectStep(page, index) {
  const row = page.locator(`[data-vs-step-index="${index}"]`).first();
  await row.waitFor({ state: "visible", timeout: 20000 });
  await row.click();
  await page.waitForFunction((i) => document.querySelector(`[data-vs-step-index="${i}"]`)?.getAttribute("data-vs-step-action"), index);
  await page.waitForTimeout(500);
}

test("generation workbench shows badges, refs editor and a contact sheet", { skip: !(await reachable()) ? `pi-web UI not reachable: ${UI_URL}` : false, timeout: 150_000 }, async () => {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  const name = `gen-workbench-${Date.now()}`;
  let projectId = "";
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    await page.goto(UI_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(2500);
    const created = await json("/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, template: "blank" }) });
    projectId = created.id;
    const exp = await json(`/projects/export?project=${encodeURIComponent(projectId)}`);
    exp.scene.steps = [
      { action: "ai-gen-image", id: "base", prompt: "base", count: 2, pick: "c1", durationMs: 700 },
      { action: "ai-gen-image", id: "hero", prompt: "hero", count: 2, refs: [{ from: "base", role: "reference" }], durationMs: 700 },
    ];
    await json("/scene", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: projectId, scene: exp.scene }) });
    // generate hero through the API so the wall has candidates on first paint
    await json("/gen/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: projectId, id: "hero", concurrency: 2 }) });

    await openProject(page, projectId);
    await selectStep(page, 1);
    await page.locator("[data-vs-gen]").first().waitFor({ state: "visible", timeout: 25000 });

    // badges reflect a ready candidate set (provider + count) without needing English text
    assert.ok(await page.locator("[data-vs-gen-badge]").first().isVisible());
    await page.locator('[data-vs-gen] img[alt="c1"]').first().waitFor({ state: "visible", timeout: 30000 });

    // local accounting badge (wall time of the last generation)
    await page.locator("[data-vs-gen-timing]").first().waitFor({ state: "visible", timeout: 15000 });
    assert.match(String(await page.locator("[data-vs-gen-timing]").first().textContent()), /^\d+\.\d+s$/);

    // refs editor lists the upstream step and offers the role selector
    const refsBox = page.locator("[data-vs-gen-refs]").first();
    assert.match(String(await refsBox.innerText()), /base/);
    assert.ok((await refsBox.locator("select").count()) >= 1);

    // contact sheet renders inline after the API call
    const sheetBtn = page.locator("[data-vs-gen-contact]").first();
    assert.ok(await sheetBtn.isVisible());
    const sheetResp = page.waitForResponse((r) => r.url().includes("/gen/contact-sheet"), { timeout: 60000 });
    await sheetBtn.click();
    const res = await sheetResp;
    assert.ok(res.ok(), `contact-sheet HTTP ${res.status()}`);
    await page.locator("[data-vs-gen-sheet] img").first().waitFor({ state: "visible", timeout: 20000 });

    // Export tab preflight lists both generated steps
    await page.locator("[data-vs-tabs] button").filter({ hasText: /Export|导出/i }).first().click();
    await page.locator("[data-vs-preflight]").first().waitFor({ state: "visible", timeout: 25000 });
    await page.locator('[data-vs-preflight-row="hero"]').first().waitFor({ state: "visible", timeout: 20000 });
    await page.locator('[data-vs-preflight-row="base"]').first().waitFor({ state: "visible", timeout: 20000 });
  } finally {
    try { await fetch(`${API_ABS}/projects/delete`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: projectId }) }); } catch { /* best effort */ }
    await browser.close().catch(() => {});
  }
});
