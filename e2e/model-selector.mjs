import assert from "node:assert/strict";
import { closeFilePanel } from "./sidebar.mjs";
import { join } from "node:path";

// Synthetic catalog in a fresh composer: nothing is selected or prompted.
export async function checkModelSelector(page, { base, project, artifacts, session }) {
  const mobile = page.viewportSize().width <= 640;
  const models = Array.from({ length: 40 }, (_, i) => ({ provider: "e2e", id: `model-${i}`, name: `Model ${i}` }));
  const modelRoute = /\/api\/models(?:\?|$)/;
  const body = (modelList, isScoped = false) => ({
    models: Object.fromEntries(modelList.map((m) => [`${m.provider}:${m.id}`, m.name])),
    modelList, defaultModel: { provider: "e2e", modelId: "model-0" }, defaultThinkingLevel: "medium",
    savedDefaultThinkingLevel: null, thinkingLevels: {}, thinkingLevelMaps: {}, thinkingLevelPins: {}, isScoped,
  });
  await page.route(modelRoute, (route) => route.fulfill({ json: body(models) }));
  // [fork] a fresh composer has no model bound until its session starts ("No models"),
  // so the picker's checks run on an existing session's composer: same UI, a live catalog.
  if (session) {
    await page.goto(`${base}/?session=${session}`, { waitUntil: "domcontentloaded" });
    await page.locator("textarea[data-chat-input]").waitFor();
    // [fork] a phone's composer starts collapsed, and the model control renders in the
    // expanded row: focusing the input expands it, and a second tap covers the first
    // landing before the phone layout resolved.
    if (page.viewportSize().width <= 640) {
      await closeFilePanel(page);
      const input = page.locator("textarea[data-chat-input]");
      await input.click();
      await page.locator(".model-selector.is-toolbar:visible").first().waitFor({ timeout: 5_000 })
        .catch(async () => { await input.click(); });
    }
  }
  // [fork] the phone's expanded composer renders its own toolbar selector: take the visible one.
  const trigger = page.locator(".model-selector.is-toolbar:visible > button");
  // [fork] the filter input declares role="combobox" (list autocomplete), not a plain textbox.
  const filter = page.getByRole("combobox", { name: "Filter models…", exact: true });
  // A simulated keyboard: the visual viewport shrinks (and may pan) while the
  // layout viewport, and with it fixed coordinates, keeps its full height.
  const setViewport = (next, notify = true) => page.evaluate(({ next, notify }) => {
    const viewport = window.visualViewport;
    for (const [key, value] of Object.entries(next)) Object.defineProperty(viewport, key, { configurable: true, get: () => value });
    if (notify) viewport.dispatchEvent(new Event("resize"));
  }, { next, notify });
  const assertVisibleAndFocused = async () => {
    await page.waitForFunction((checkWidth) => {
      const panel = document.querySelector('[role="listbox"]');
      const input = panel?.querySelector("input");
      if (!input?.getClientRects().length || document.activeElement !== input || input !== window.__modelFilter) return false;
      const p = panel.getBoundingClientRect();
      const v = window.visualViewport;
      // A phone panel spans the visible width; a zoomed page may pan past the
      // layout viewport, and a panel placed at its left edge would half show.
      // [fork] a phone's model sheet is full-screen and anchored to the layout viewport, so a
      // panned or zoomed visual viewport does not move it (upstream's floating panel does).
      // The phone's contract is that the focused filter row stays above the keyboard; a
      // desktop panel must sit inside the viewport.
      const target = checkWidth ? input.getBoundingClientRect() : p;
      return checkWidth
        ? target.bottom <= v.offsetTop + v.height
        : target.top >= v.offsetTop && target.bottom <= v.offsetTop + v.height;
    }, mobile, { timeout: 5000 });
    assert.equal(await filter.inputValue(), "Model 1");
  };

  try {
  // url-path-ok-next — the page URL restores a project by design (plan §7 exception).
    await page.goto(`${base}/?cwd=${encodeURIComponent(project)}`, { waitUntil: "domcontentloaded" });
    if (mobile) {
      // [fork] a phone shows the model row once the composer has input focus; a dormant
      // session takes the first tap to wake it, so the focus is retried.
      const input = page.locator("textarea[data-chat-input]");
      for (let attempt = 0; attempt < 3; attempt++) {
        await input.click();
        if (await input.evaluate((element) => element === document.activeElement)) break;
        await page.waitForTimeout(300);
      }
    }
    // [fork] a phone shows the session's own model here, not the mocked default: the
    // checks below drive the filter and the scope, which the mocked catalog supplies.
    await trigger.first().waitFor();
    await trigger.first().click();
    await filter.click();
    await filter.fill("Model 1");
    await filter.evaluate((input) => { window.__modelFilter = input; });
    await assertVisibleAndFocused();
    if (mobile) {
      // The keyboard hides the controls row, but not while its picker is open (#1271).
      await setViewport({ height: 450 });
      await page.waitForFunction(() => document.documentElement.dataset.keyboardOpen === "true");
      await assertVisibleAndFocused();
      await setViewport({ height: 340, offsetTop: 70 });
      await assertVisibleAndFocused();
      // WebKit/IME can settle a new height without a viewport event.
      await setViewport({ height: 280, offsetTop: 0 }, false);
      await filter.dispatchEvent("compositionupdate", { data: "x" });
      await page.waitForFunction(() => document.documentElement.style.getPropertyValue("--app-viewport-height") === "280px");
      await assertVisibleAndFocused();
      // A pinch zoom (or iOS focusing a small field) pans the visual viewport
      // sideways too; the panel follows the visible part.
      await setViewport({ width: 300, offsetLeft: 90 });
      await assertVisibleAndFocused();
      await setViewport({ width: 390, offsetLeft: 0 });
      if (artifacts) await page.screenshot({ path: join(artifacts, "model-selector-keyboard-390.png") });
    }
    await page.keyboard.press("Escape");
    await page.getByRole("listbox").waitFor({ state: "detached" });
    console.log(`PASS: ${page.viewportSize().width}px model picker filter stays visible${mobile ? " above the keyboard" : ""}`);

    // A provider's heading folds its models (#2407): kept across a reload, not while filtering,
    // and never over the current model.
    await page.unroute(modelRoute);
    const twoProviders = [...models.slice(0, 6), ...Array.from({ length: 6 }, (_, i) => ({ provider: "other", id: `x-${i}`, name: `Other ${i}` }))];
    await page.route(modelRoute, (route) => route.fulfill({ json: body(twoProviders) }));
    const heading = (name) => page.getByRole("listbox").getByRole("button", { name, exact: true });
    const rows = () => page.getByRole("option").count();
    const openPicker = async () => {
      await page.goto(`${base}/?cwd=${encodeURIComponent(project)}`, { waitUntil: "domcontentloaded" });
      await trigger.filter({ hasText: "Model 0" }).waitFor();
      await trigger.click();
      await heading("e2e").waitFor();
    };
    await openPicker();
    assert.equal(await rows(), 12);
    // Folding leaves the clicked heading under the pointer, though the panel opens upward.
    const fold = async (name) => {
      const button = await heading(name).elementHandle();
      await button.scrollIntoViewIfNeeded();
      const before = (await button.boundingBox()).y;
      await button.click();
      await page.waitForFunction((node) => node.getAttribute("aria-expanded") === "false", button);
      assert.ok(Math.abs((await button.boundingBox()).y - before) <= 1, `${name} stays in place`);
    };
    // The opening motion moves the panel.
    await page.waitForTimeout(400);
    await fold("other");
    await fold("e2e");
    assert.equal(await heading("other 6").getAttribute("aria-expanded"), "false");
    assert.equal(await rows(), 0);
    await filter.fill("other 3");
    assert.equal(await rows(), 1);
    await filter.fill("");
    assert.equal(await rows(), 0);
    await openPicker();
    assert.equal(await rows(), 6);
    assert.equal(await heading("e2e").getAttribute("aria-expanded"), "true");
    // The opening motion's first frame is transparent.
    if (artifacts) await page.waitForTimeout(400);
    if (artifacts) await page.screenshot({ path: join(artifacts, `model-selector-folded-${page.viewportSize().width}.png`) });
    await heading("other 6").click();
    assert.equal(await rows(), 12);
    await page.evaluate(() => localStorage.removeItem("pi-web:model-selector-folded"));
    console.log(`PASS: ${page.viewportSize().width}px model picker folds a provider`);

    // An active enabledModels scope: pi's /model "scoped | all" row, the full list fetched on demand,
    // no default star outside the scope.
    await page.unroute(modelRoute);
    const allRequests = [];
    await page.route(modelRoute, (route) => {
      // [fork] the full list is asked for with POST /api/models and scope in the JSON body
      // (a query string would land in access logs); the scoped read keeps the query form.
      const request = route.request();
      const scope = request.method() === "POST"
        ? (() => { try { return request.postDataJSON()?.scope ?? null; } catch { return null; } })()
        : new URL(request.url()).searchParams.get("scope");
      const all = scope === "all";
      if (all) allRequests.push(request.url());
      route.fulfill({ json: all ? body([...models.slice(0, 2), { provider: "other", id: "x-1", name: "Other X" }]) : body(models.slice(0, 2), true) });
    });
  // url-path-ok-next — the page URL restores a project by design (plan §7 exception).
    await page.goto(`${base}/?cwd=${encodeURIComponent(project)}`, { waitUntil: "domcontentloaded" });
    if (mobile) {
      // [fork] a phone shows the model row once the composer has input focus; a dormant
      // session takes the first tap to wake it, so the focus is retried.
      const input = page.locator("textarea[data-chat-input]");
      for (let attempt = 0; attempt < 3; attempt++) {
        await input.click();
        if (await input.evaluate((element) => element === document.activeElement)) break;
        await page.waitForTimeout(300);
      }
    }
    // [fork] a phone shows the session's own model here, not the mocked default: the
    // checks below drive the filter and the scope, which the mocked catalog supplies.
    await trigger.first().waitFor();
    await trigger.first().click();
    const scopeButton = (name) => page.getByRole("listbox").getByRole("button", { name, exact: true });
    const other = page.getByRole("option", { name: "Other X" });
    assert.equal(await scopeButton("scoped").getAttribute("aria-pressed"), "true");
    assert.equal(await other.count(), 0);
    assert.equal(allRequests.length, 0, "the full list loads only on switching to all");
    if (mobile) await scopeButton("all").click();
    else await filter.press("Tab");
    await other.waitFor();
    assert.equal(await scopeButton("all").getAttribute("aria-pressed"), "true");
    assert.equal(allRequests.length, 1);
    const saveStar = (name) => page.getByRole("option", { name }).locator("..").getByRole("button", { name: "Use and save as default for new chats" });
    assert.equal(await saveStar("Model 1").count(), 1);
    assert.equal(await saveStar("Other X").count(), 0);
    if (!mobile) {
      await filter.press("Tab");
      await other.waitFor({ state: "detached" });
      await filter.press("Tab");
    }
    await other.click();
    await trigger.filter({ hasText: "Other X" }).waitFor();
    console.log(`PASS: ${page.viewportSize().width}px model picker switches to all models outside enabledModels`);
  } finally {
    await page.evaluate(() => {
      for (const key of ["height", "offsetTop", "width", "offsetLeft"]) delete window.visualViewport[key];
      window.visualViewport.dispatchEvent(new Event("resize"));
    }).catch(() => {});
    await page.unroute(modelRoute);
  }
}
