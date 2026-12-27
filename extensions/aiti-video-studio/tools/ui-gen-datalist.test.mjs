import test from "node:test";
import assert from "node:assert/strict";

const UI_URL = process.env.AITI_VIDEO_STUDIO_UI_URL || "http://127.0.0.1:30142/dev/";
const API_ABS = `${UI_URL.replace(/\/$/, "")}/api/extensions/aiti-video-studio`;

async function reachable() {
  try { const r = await fetch(`${API_ABS}/ai/models?kind=image`, { signal: AbortSignal.timeout(10000) }); return r.ok; } catch { return false; }
}

test("Export panel suggests registry and host models for generation.model", { skip: !(await reachable()) ? `pi-web UI not reachable: ${UI_URL}` : false, timeout: 120_000 }, async () => {
  const list = await fetch(`${API_ABS}/ai/models?kind=image`).then((r) => r.json());
  const registryRefs = (list.models || []).filter((m) => m.source !== "core").map((m) => m.ref);
  if (registryRefs.length === 0) { return; }

  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(UI_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(5000);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("aiti-video-studio:open")));
    await page.locator('[data-vs-panel="1"]').waitFor({ state: "visible", timeout: 20000 });
    await page.locator("[data-vs-tabs] button").filter({ hasText: /导出|Export/i }).first().click();
    await page.waitForTimeout(1500);

    const options = page.locator("#vs-gen-models option");
    await options.first().waitFor({ state: "attached", timeout: 20000 });
    const values = await options.evaluateAll((els) => els.map((e) => e.getAttribute("value")));
    assert.ok(values.length >= registryRefs.length, `expected >= ${registryRefs.length} suggestions, got ${values.length}`);
    for (const ref of registryRefs.slice(0, 3)) assert.ok(values.includes(ref), `missing suggestion ${ref}`);

    // The input is bound to the same field the runner reads.
    const input = page.locator('input[list="vs-gen-models"]').first();
    assert.ok(await input.isVisible());
    assert.equal(await input.getAttribute("placeholder"), "zhipu/cogview-3-flash");

    // The registry summary must not dump every host model into the collapsed line.
    const summary = page.locator('[data-vs-genreg-summary="1"]');
    if (await summary.count()) {
      const text = await summary.first().innerText();
      assert.ok(text.length < 600, `summary too long: ${text.length} chars`);
      if (list.hostImage === true) assert.match(text, /宿主模型|host model/i);
    }
  } finally {
    await browser.close().catch(() => {});
  }
});
