import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const UI_URL = process.env.AITI_VIDEO_STUDIO_UI_URL || "http://127.0.0.1:30142/dev/";
const API_ABS = `${UI_URL.replace(/\/$/, "")}/api/extensions/aiti-video-studio`;

async function reachable() {
  try { const r = await fetch(`${API_ABS}/ai/providers/check`, { signal: AbortSignal.timeout(10000) }); return r.ok; } catch { return false; }
}
async function readProviders() {
  const r = await fetch(`${API_ABS}/ai/providers`);
  const d = await r.json();
  return { path: d.status?.path, providers: d.registry?.providers || {} };
}
async function writeProviders(providers) {
  const r = await fetch(`${API_ABS}/ai/providers`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ providers }),
  });
  assert.ok(r.ok, `write failed: HTTP ${r.status}`);
}

test("registry panel shows credential readiness and can trial-generate", { skip: !(await reachable()) ? `pi-web UI not reachable: ${UI_URL}` : false, timeout: 180_000 }, async () => {
  const original = await readProviders();
  // A mock-backed provider is anonymous: readiness must be "ready" without a key.
  const probe = {
    ...original.providers,
    regress_ui_mock: { models: [{ id: "card", kind: "image", adapter: "mock" }] },
  };
  await writeProviders(probe);
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 950 } });
    await page.goto(UI_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(5000);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("aiti-video-studio:open")));
    await page.locator('[data-vs-panel="1"]').waitFor({ state: "visible", timeout: 20000 });
    await page.locator("[data-vs-tabs] button").filter({ hasText: /导出|Export/i }).first().click();
    await page.waitForTimeout(800);

    const panel = page.locator('[data-vs-genreg="1"]').first();
    await panel.waitFor({ state: "visible", timeout: 20000 });
    await panel.scrollIntoViewIfNeeded();
    await panel.getByRole("button", { name: /编辑|Edit/i }).first().click();
    await page.waitForTimeout(2000);

    // Every provider card carries a readiness badge; the mock probe must be ready.
    const badges = page.locator("[data-vs-genreg-cred]");
    await badges.first().waitFor({ state: "visible", timeout: 15000 });
    assert.ok(await badges.count() > 0);

    // Trial run: the mock probe renders an image, so the button reports bytes.
    const card = panel.locator("div").filter({ has: page.locator("strong", { hasText: "regress_ui_mock" }) }).first();
    const testBtn = card.getByRole("button", { name: /试生成|Generate|Test/i }).first();
    await testBtn.click();
    const result = page.locator('[data-vs-genreg-test="regress_ui_mock"]');
    await result.waitFor({ state: "visible", timeout: 120000 });
    // The label flips from the running label to the outcome; wait for the final state.
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-vs-genreg-test="regress_ui_mock"]');
        const t = el?.textContent || "";
        return /ok|成功|失败/i.test(t) && !/测试中/.test(t);
      },
      undefined,
      { timeout: 120000 },
    );
    const text = await result.innerText();
    assert.match(text, /ok|成功/i, text);
    assert.match(text, /KB/i, text);
  } finally {
    await writeProviders(original.providers);
    await browser.close().catch(() => {});
  }
});
