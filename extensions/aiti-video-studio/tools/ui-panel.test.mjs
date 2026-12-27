import test from "node:test";
import assert from "node:assert/strict";

const UI_URL = process.env.AITI_VIDEO_STUDIO_UI_URL || "http://127.0.0.1:30142/dev/";

async function reachable() {
  try {
    const r = await fetch(UI_URL, { signal: AbortSignal.timeout(3000) });
    return r.ok;
  } catch { return false; }
}

test("documented extension-ui panel opens with tabs and primary actions", { skip: !(await reachable()) ? `pi-web UI not reachable: ${UI_URL}` : false }, async () => {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(UI_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
    // The extension subscribes to the open event after its client bundle mounts.
    await page.waitForTimeout(5000);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("aiti-video-studio:open")));
    await page.locator('[data-vs-panel="1"]').waitFor({ state: "visible", timeout: 15000 });
    const tabs = await page.locator("[data-vs-tabs] button").allTextContents();
    for (const [zh, en] of [["概览", "Overview"], ["场景", "Scene"], ["资产", "Assets"], ["导出", "Export"], ["产物", "Runs"]]) assert.ok(tabs.some((x) => x.includes(zh) || x.includes(en)), `missing tab ${zh}/${en}: ${tabs.join(",")}`);
    await page.locator("[data-vs-checks-off]").first().waitFor({ state: "visible", timeout: 10000 });
    const actions = await page.locator("[data-vs-actions] button").allTextContents();
    assert.ok(actions.some((x) => /预演|Dry\s*run/i.test(x)), `missing dryrun: ${actions.join(",")}`);
    assert.ok(actions.some((x) => /录制|Record/i.test(x)), `missing record: ${actions.join(",")}`);
    assert.ok(actions.some((x) => /仅合成|Recompose/i.test(x)), `missing recompose: ${actions.join(",")}`);
    // Exercise the documented tabs so the skill's navigation contract is real,
    // not just a static label list.
    for (const [zh, en] of [["场景", "Scene"], ["资产", "Assets"], ["导出", "Export"], ["产物", "Runs"], ["概览", "Overview"]]) {
      const tab = page.locator("[data-vs-tabs] button").filter({ hasText: new RegExp(`${zh}|${en}`, "i") }).first();
      await tab.click();
      await page.waitForTimeout(250);
      assert.ok(await page.locator('[data-vs-panel="1"]').isVisible(), `panel disappeared after ${zh}/${en}`);
    }
    // Step inspector: the annotation editor is part of the documented scene tab.
    const sceneTab = page.locator("[data-vs-tabs] button").filter({ hasText: /场景|Scene/i }).first();
    await sceneTab.click();
    const firstStep = page.locator("[data-vs-step-index]").first();
    if (await firstStep.count()) {
      await firstStep.click();
      const add = page.getByRole("button", { name: /添加打标层|Add annotation layer/ }).first();
      await add.waitFor({ state: "visible", timeout: 10000 });
      await add.click();
      await page.locator('input[placeholder="#save / .toolbar"]').first().waitFor({ state: "visible", timeout: 5000 });
      await page.getByRole("button", { name: /移除打标层|Remove annotation layer/ }).first().click();
      // guard/expect gates editor is part of every step inspector.
      const gates = page.locator("[data-vs-gates]").first();
      await gates.waitFor({ state: "visible", timeout: 10000 });
      const gatesText = await gates.innerText();
      assert.match(gatesText, /guard/);
      assert.match(gatesText, /expect/);
      assert.match(gatesText, /隐式\/必需闸门/);
    }
  } finally {
    await browser.close().catch(() => {});
  }
});
