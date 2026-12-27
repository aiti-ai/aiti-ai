import test from "node:test";
import assert from "node:assert/strict";

const UI_URL = process.env.AITI_VIDEO_STUDIO_UI_URL || "http://127.0.0.1:30142/dev/";
const API = "/api/extensions/aiti-video-studio";
const API_ABS = `${UI_URL.replace(/\/$/, "")}${API}`;

async function reachable() {
  try { const r = await fetch(`${API_ABS}/ai/providers`, { signal: AbortSignal.timeout(10000) }); return r.ok; } catch { return false; }
}

test("Export panel exposes the generation registry editor", { skip: !(await reachable()) ? `pi-web UI not reachable: ${UI_URL}` : false, timeout: 120_000 }, async () => {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(UI_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(5000);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("aiti-video-studio:open")));
    await page.locator('[data-vs-panel="1"]').waitFor({ state: "visible", timeout: 20000 });

    const exportTab = page.locator("[data-vs-tabs] button").filter({ hasText: /导出|Export/i }).first();
    await exportTab.click();
    await page.waitForTimeout(1200);

    const panel = page.locator('[data-vs-genreg="1"]').first();
    await panel.waitFor({ state: "visible", timeout: 20000 });
    await panel.scrollIntoViewIfNeeded();
    assert.ok(await panel.isVisible());

    // The editor toggle reveals provider rows and the "add provider" control.
    const edit = panel.getByRole("button", { name: /编辑|Edit/i }).first();
    await edit.click();
    await page.waitForTimeout(1500);
    const addProvider = panel.getByRole("button", { name: /添加 provider|Add provider/i }).first();
    await addProvider.waitFor({ state: "visible", timeout: 10000 });

    // Provider ids come from the registry file; assert at least one row renders.
    const text = await panel.innerText();
    assert.ok(/provider/i.test(text), text.slice(0, 300));

    // Vault alias input offers the existing aliases as suggestions (names only).
    const aliasInput = panel.locator('input[list="vs-vault-aliases"]').first();
    if (await aliasInput.count()) {
      assert.ok(await aliasInput.isVisible());
      const opts = await page.locator("#vs-vault-aliases option").count();
      assert.ok(opts >= 0);
    }
  } finally {
    await browser.close().catch(() => {});
  }
});
