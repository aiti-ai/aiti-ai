import assert from "node:assert/strict";

export async function checkComposerFocus(page, { base, sessionId }) {
  await page.goto(`${base}/?session=${sessionId}`, { waitUntil: "domcontentloaded" });
  const input = page.locator(".chat-input-textarea");
  await input.waitFor();
  // A page load puts the caret in the composer on a desktop, never on a phone (#1973).
  if (page.viewportSize().width > 640) {
    await page.waitForFunction(() => document.activeElement?.classList.contains("chat-input-textarea"));
  } else {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await input.evaluate(el => document.activeElement === el), false, "A phone's composer must not take focus on load");
  }
  const agentUrl = `${base}/api/agent/${encodeURIComponent(sessionId)}`;
  let finishCompaction;
  const compactResult = new Promise(resolve => { finishCompaction = resolve; });
  // Hold only the compaction POST. The production slash-command handler and
  // composer still run; no model is called or session history changed.
  const intercept = async route => {
    const request = route.request();
    if (request.method() !== "POST" || request.postDataJSON()?.type !== "compact") {
      await route.continue();
      return;
    }
    await compactResult;
    await route.fulfill({ json: { success: true, data: { tokensBefore: 100 } } });
  };
  await page.route(agentUrl, intercept);
  try {
    await input.fill("/compact");
    const originalInput = await input.elementHandle();
    await Promise.all([
      page.waitForRequest(request => request.url() === agentUrl
        && request.method() === "POST" && request.postDataJSON()?.type === "compact"),
      // Ctrl+Enter submits on phones too, without changing their Enter setting.
      input.press("Control+Enter"),
    ]);
    await page.waitForFunction(() => {
      const input = document.querySelector(".chat-input-textarea");
      return input?.value === "" && !input.matches(":disabled");
    });
    assert.equal(await input.evaluate(el => document.activeElement === el), true,
      "/compact must leave the caret in the enabled composer");
    // keyboard.type, not locator.fill: filling would refocus and hide the bug.
    await page.keyboard.type("next prompt");
    assert.equal(await input.inputValue(), "next prompt");
    await input.evaluate(el => el.setSelectionRange(4, 4));
    const refreshed = page.waitForResponse(response =>
      new URL(response.url()).pathname === `/api/sessions/${encodeURIComponent(sessionId)}`);
    finishCompaction();
    await (await refreshed).finished();
    await page.getByRole("button", { name: "Stop compaction", exact: true }).waitFor({ state: "hidden" });
    await input.waitFor();
    assert.equal(await originalInput.evaluate(el => el.isConnected), true,
      "the history refresh must keep the original composer mounted");
    assert.equal(await input.evaluate(el => document.activeElement === el), true);
    assert.equal(await input.evaluate(el => el.selectionStart), 4);
    assert.equal(await input.inputValue(), "next prompt");
    await input.fill("");
    console.log("PASS: /compact keeps composer focus and accepts the next draft while compacting");
  } finally {
    finishCompaction();
    await page.unroute(agentUrl, intercept);
  }
}

// Fast key events (automation, Linux dictation) must reach the draft whole. An
// effect that set state after every keystroke once left a normal-priority
// render waiting that such input never lets finish; after 50 keystrokes React
// threw "Maximum update depth exceeded" from the next onChange and that
// character was lost, about 1 in 80.
export async function checkComposerFastTyping(page, { base, sessionId }) {
  await page.goto(`${base}/?session=${sessionId}`, { waitUntil: "domcontentloaded" });
  const input = page.locator(".chat-input-textarea");
  await input.waitFor();
  const errors = [];
  const onConsole = (event) => { if (/Maximum update depth/.test(event.text())) errors.push(event.text()); };
  page.on("console", onConsole);
  try {
    const text = "please load sales.csv and summarise revenue by region and month ".repeat(10);
    for (let round = 0; round < 3; round++) {
      await input.fill("");
      await input.focus();
      await page.keyboard.type(text);
      assert.equal(await input.inputValue(), text, "fast typing must not lose characters");
    }
    assert.deepEqual(errors, []);
    await input.fill("");
    console.log("PASS: fast typing reaches the composer without losing characters");
  } finally {
    page.off("console", onConsole);
  }
}

// A programmatic write that only goes through React state ("edit from here" →
// replaceMessage, composer-contract writes) leaves the uncontrolled textarea's
// dirty value flag clear. React rewrites `defaultValue` on every commit, and
// while the flag is clear the browser re-applies it to `value` and collapses
// the selection to 0 — so a click's caret and any drag selection are wiped by
// the next commit (focus/blur, hover, a streaming tick) and the composer looks
// alive but ignores the mouse until one keystroke sets the flag.
export async function checkComposerProgrammaticCaret(page, { base, sessionId }) {
  await page.goto(`${base}/?session=${sessionId}`, { waitUntil: "domcontentloaded" });
  const input = page.locator(".chat-input-textarea");
  await input.waitFor();
  // A dormant session renders a full-page wake-up overlay over the composer.
  const dormant = page.locator("[aria-label*='dormant']");
  if (await dormant.count()) {
    await dormant.first().click();
    await page.waitForTimeout(300);
  }
  const called = await page.evaluate(() => {
    const el = document.querySelector(".chat-input-textarea");
    const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
    let fiber = key ? el[key] : null;
    while (fiber) {
      const handle = fiber.ref && fiber.ref.current;
      if (handle && typeof handle.replaceMessage === "function") {
        handle.replaceMessage({ role: "user", content: [{ type: "text", text: "Please summarise the composer report first." }] });
        return true;
      }
      fiber = fiber.return;
    }
    return false;
  });
  assert.ok(called, "ChatInput's handle must be reachable from the textarea fiber");
  await page.waitForFunction(() => (document.querySelector(".chat-input-textarea")?.value.length ?? 0) > 10);
  const value = await input.inputValue();
  const box = await input.boundingBox();
  const y = box.y + Math.min(10, box.height / 2);
  await page.mouse.click(box.x + 30, y);
  await page.waitForTimeout(100);
  const caret = await input.evaluate((el) => el.selectionStart);
  assert.ok(caret > 0 && caret < value.length, `a click must place the caret inside the text (got ${caret}/${value.length})`);
  await page.mouse.move(box.x + 6, y);
  await page.mouse.down();
  await page.mouse.move(box.x + 120, y, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(100);
  const [start, end] = await input.evaluate((el) => [el.selectionStart, el.selectionEnd]);
  assert.ok(end > start, `a drag must select text (got ${start}-${end})`);
  await input.fill("");
  console.log("PASS: a programmatic composer write keeps the caret and selection usable");
}

// PageUp and PageDown scroll the transcript while the composer has focus, as
// pi's fullscreen TUI does (#2351). A draft taller than its box keeps them.
export async function checkComposerPageKeys(page, { base, sessionId }) {
  await page.goto(`${base}/?session=${sessionId}`, { waitUntil: "domcontentloaded" });
  const input = page.locator(".chat-input-textarea");
  await input.waitFor();
  const scroll = () => page.evaluate(() => {
    const el = document.querySelector(".chat-transcript").parentElement.parentElement;
    return { top: el.scrollTop, height: el.clientHeight, tail: el.scrollHeight - el.clientHeight - el.scrollTop };
  });
  await page.waitForFunction(() => {
    const el = document.querySelector(".chat-transcript")?.parentElement.parentElement;
    return el && el.scrollHeight > el.clientHeight * 3 && el.scrollHeight - el.clientHeight - el.scrollTop < 2;
  });
  await input.fill("a draft");
  // The draft grows the composer; let its layout settle before measuring the transcript height.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const before = await scroll();
  await page.keyboard.press("PageUp");
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const up = await scroll();
  // [fork] transcript rows use content-visibility:auto, so scrollHeight changes while they lay out
  // and the scrollTop delta can exceed a page; the distance from the tail is what the key controls.
  assert.ok(up.tail > before.height / 2 && up.tail < before.height,
    `PageUp left ${up.tail}px of tail in a ${before.height}px transcript (top ${before.top} -> ${up.top})`);
  await page.keyboard.press("PageDown");
  assert.ok((await scroll()).tail < 2, "PageDown goes back to the end");
  assert.equal(await input.evaluate(el => document.activeElement === el), true);
  await page.keyboard.type("!");
  assert.equal(await input.inputValue(), "a draft!", "the caret stays where it was");

  await input.fill(Array.from({ length: 80 }, (_, i) => `line ${i}`).join("\n"));
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const longDraft = await scroll();
  await page.keyboard.press("PageUp");
  assert.equal((await scroll()).top, longDraft.top, "a draft that scrolls keeps the key");
  await input.fill("");
  console.log("PASS: PageUp and PageDown in the composer scroll the transcript");
}
