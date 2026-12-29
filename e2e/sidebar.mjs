import assert from "node:assert/strict";

/*
 * The sidebar's sessions and files in either layout: on a desktop the files
 * sit below the sessions by default (both in view; the files section may be
 * folded to its header row), phones and Settings › General › File browser
 * "Separate tab" show one tab at a time. Both panels keep their ids in both.
 */

/** Closes the file panel if an earlier check left it open: a phone shows it full-screen
 *  over the chat, where the composer and the Settings button are then out of reach. */
export async function closeFilePanel(page) {
  const panel = page.locator("#file-panel");
  // The panel stays mounted when closed (width 0, header clipped): the top-bar
  // toggle still reports a layout box then, and clicking it would just time out.
  const width = await panel.evaluate((element) => element.getBoundingClientRect().width).catch(() => 0);
  if (width <= 0) return;
  // On a phone the full-screen panel covers the top-bar toggle: dispatch the
  // click instead of aiming at covered coordinates.
  const hide = page.getByRole("button", { name: "Hide right panel", exact: true });
  if (await hide.isVisible().catch(() => false)) await hide.evaluate((el) => el.click());
}

/** Opens Settings on a section in either layout: the header tabs on a desktop, or the
 *  phone's own section list, one level up (a phone opens one section full-screen). */
export async function openSettingsSection(page, name) {
  await closeFilePanel(page);
  // The harness hides the phone's sidebar drawer; Settings lives in it.
  const restoreSidebar = await revealSidebar(page);
  try {
    const showSidebar = page.getByRole("button", { name: "Show sidebar", exact: true });
    if (await showSidebar.isVisible()) await showSidebar.click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("dialog", { name: "Settings", exact: true }).waitFor();
    const tab = page.locator(".settings-section-tabs").getByRole("button", { name, exact: true });
    if (await tab.isVisible().catch(() => false)) {
      await tab.click();
      return;
    }
    const back = page.locator("[aria-label^='Back to']");
    if (await back.count()) await back.first().click();
    await page.locator(".settings-phone-home-item").filter({ hasText: name }).first().click();
  } finally {
    await restoreSidebar();
  }
}

/** The harness hides the phone's sidebar drawer so it cannot cover what a check clicks; a
 *  check that drives the sidebar itself lifts that for its run and puts it back. */
export async function revealSidebar(page) {
  if (page.viewportSize().width > 640) return async () => {};
  const style = await page.addStyleTag({ content: "#session-sidebar { display: flex !important; }" });
  return async () => { await style.evaluate((element) => element.remove()).catch(() => {}); };
}

/** Shows the explorer: the Files tab, or the files section opened. */
export async function showSidebarFiles(page) {
  const files = page.locator("#session-sidebar-panel-files");
  const tab = page.getByRole("tab", { name: "Files", exact: true });
  const toggle = files.locator(".sidebar-files-section-toggle");
  await tab.or(toggle).first().waitFor();
  if (await tab.count()) {
    if (await tab.getAttribute("aria-selected") !== "true") await tab.click();
  } else if (await toggle.getAttribute("aria-expanded") !== "true") {
    await toggle.click();
  }
  await files.locator(".sidebar-files-body").waitFor({ state: "visible" });
}

/** Shows the session rows: the Sessions tab, or nothing to do below the files. */
export async function showSidebarSessions(page) {
  // [fork] the sessions region is rendered by the session-manager dock inside
  // #session-sidebar — the upstream tab/panel ids do not exist there. Wait for
  // the sidebar itself, then for at least one session row (by visible title).
  await page.locator("#session-sidebar").waitFor({ state: "visible" });
  await page.locator("#session-sidebar [data-session-row], #session-sidebar button").first().waitFor({ state: "visible" });
}

/**
 * [fork] Finds a session row by exact visible title inside #session-sidebar.
 * The dock renders plain buttons (no upstream .session-tree-* classes), so the
 * row is located by its title text and clicked directly.
 */
export function sessionRowLocator(page, title) {
  // A row's main control shows its title in `.session-tree-title`; match by that
  // text rather than by every sidebar descendant (tooltips repeat it).
  return page.locator("#session-sidebar-panel-sessions .session-tree-row").filter({
    has: page.locator(".session-tree-title", { hasText: title }),
  }).first();
}

/** A resize sets the starting size for fresh tabs, not for a reload of another tab (#2111). */
export async function checkPanelSizes({ browser, base, project }) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "en-US" });
  const handle = (page, name) => page.locator(`[data-resize-handle="${name}"]`);
  const sizes = (page) => Promise.all(["sidebar-files", "sidebar", "right-panel"].map(
    (name) => handle(page, name).getAttribute("aria-valuenow"),
  ));
  // The session list comes only once the panel is open: its arrival must not close it.
  let listGate;
  await context.route(/\/api\/sessions(\?|$)/, async (route) => {
    await listGate;
    await route.continue();
  });
  const load = async (page) => {
    let opened;
    listGate = new Promise((resolve) => { opened = resolve; });
    if (page) await page.reload({ waitUntil: "domcontentloaded" });
    else {
      page = await context.newPage();
      // url-path-ok-next — the page URL restores a project by design (plan §7 exception).
      await page.goto(`${base}/?cwd=${encodeURIComponent(project)}`, { waitUntil: "domcontentloaded" });
    }
    // Let the project open before toggling the right panel: a project switch can close it.
    // [fork] the upstream new-session hero is gone; the composer marks the open project.
    await page.locator("textarea[data-chat-input]").waitFor();
    await page.getByRole("button", { name: "Show right panel", exact: true }).click();
    return page;
  };
  try {
    const a = await load();
    const b = await load();
    const initial = await sizes(b);
    // A panel already at the width this screen allows does not move on its grow key, so try
    // the shrink key too: the check is that a resize happened, not which direction it went.
    const nudge = async (target, name, keys) => {
      const before = await handle(target, name).getAttribute("aria-valuenow");
      for (const key of keys) {
        await handle(target, name).press(key);
        if ((await handle(target, name).getAttribute("aria-valuenow")) !== before) return;
      }
      assert.fail(`${name} did not move with ${keys.join("/")}`);
    };
    await nudge(a, "sidebar-files", ["ArrowUp", "ArrowDown"]);
    await nudge(a, "sidebar", ["ArrowLeft", "ArrowRight"]);
    // A wider sidebar can fold the right panel away at this width: open it again to resize it.
    if (!(await handle(a, "right-panel").isVisible().catch(() => false))) {
      await a.getByRole("button", { name: "Show right panel", exact: true }).click();
    }
    await nudge(a, "right-panel", ["ArrowRight", "ArrowLeft"]);
    const resized = await sizes(a);
    resized.forEach((size, i) => assert.notEqual(size, initial[i]));
    await load(b);
    assert.deepEqual(await sizes(b), initial, "even an untouched tab keeps its sizes on reload");
    const fresh = await load();
    assert.deepEqual(await sizes(fresh), resized, "a fresh tab inherits the last explicit sizes");
    await handle(b, "sidebar-files").press("Enter");
    await load(a);
    assert.deepEqual(await sizes(a), resized, "a reset in another tab does not undo the resize");

    // A closed panel stays off screen even on the first frame of a layout change.
    const panel = a.locator("#file-panel");
    await panel.getByRole("button", { name: "Hide file panel", exact: true }).click();
    await panel.waitFor({ state: "hidden" });
    for (const width of [959, 960]) {
      await a.setViewportSize({ width, height: 800 });
      assert.equal(await panel.evaluate(el => el.getBoundingClientRect().left), width, `closed panel at ${width}px`);
    }
  } finally {
    await context.close();
  }
}

/**
 * Tab and Shift+Tab go through a row's buttons, which show only on hover or
 * keyboard focus: a project header's "+" and ⋯, a session row's archive and
 * ⋯. A file's are no Tab stops (an open folder has hundreds), though its menu
 * gives focus back to ⋯. A mouse click leaves none of them showing.
 */
export async function checkRowButtonFocus({ browser, base, session }) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "en-US" });
  try {
    const page = await context.newPage();
    await page.goto(`${base}/?session=${session}`, { waitUntil: "domcontentloaded" });
    await page.locator(".session-tree-session.is-selected").waitFor();
    await showSidebarFiles(page);
    await page.locator(".file-tree-row .file-tree-more-action").nth(1).waitFor({ state: "attached" });
    await page.mouse.move(900, 300);

    const walk = async (rowSelector, buttonsPerRow) => {
      // The first two rows' controls, in page order.
      const controls = await page.evaluateHandle((selector) =>
        [...document.querySelectorAll(selector)].slice(0, 2).flatMap((row) => [...row.querySelectorAll("a, button")]), rowSelector);
      const count = await controls.evaluate((list) => list.length);
      assert.equal(count, buttonsPerRow.reduce((sum, n) => sum + n, 0), rowSelector);
      // The control with focus, by its place in the list, and whether it shows.
      const focused = () => controls.evaluate((list) => {
        const active = document.activeElement;
        let shown = true;
        for (let element = active; element; element = element.parentElement) shown &&= getComputedStyle(element).clipPath === "none";
        return { index: list.indexOf(active), shown };
      });
      const steps = async (key, expected) => {
        for (const index of expected) {
          await page.keyboard.press(key);
          assert.deepEqual(await focused(), { index, shown: true }, `${key} to control ${index} of ${rowSelector}`);
        }
      };
      await controls.evaluate((list) => list[0].focus());
      const order = Array.from({ length: count }, (_, i) => i);
      await steps("Tab", order.slice(1));
      await steps("Shift+Tab", order.slice(0, -1).reverse());
      await controls.dispose();
    };
    // A header (its toggle, "+", ⋯) and the session row under it (its link, archive, ⋯).
    await walk(".session-tree-group, .session-tree-group ~ .session-tree-session", [3, 3]);

    const file = page.locator(".file-tree-row").first();
    const more = file.locator(".file-tree-more-action");
    assert.equal(await page.locator(".file-tree-row button").evaluateAll((list) => list.filter((button) => button.tabIndex >= 0).length), 0, "file rows add no Tab stops");
    await file.hover();
    await more.click();
    await page.getByRole("menu", { name: "File actions", exact: true }).waitFor();
    await page.mouse.move(900, 300);
    await page.keyboard.press("Escape");
    await page.getByRole("menu", { name: "File actions", exact: true }).waitFor({ state: "detached" });
    assert.equal(await more.evaluate((element) => element === document.activeElement), true, "a file's menu gives focus back to its ⋯");

    // Focus from a click is not keyboard focus: with the pointer gone, so are the buttons.
    const header = page.locator(".session-tree-group").first();
    const toggle = header.locator(".session-tree-group-toggle");
    const shown = () => header.locator(".session-tree-group-actions").evaluate((element) => getComputedStyle(element).clipPath === "none");
    await toggle.click();
    assert.equal(await shown(), true, "hover shows the header's buttons");
    await page.mouse.move(900, 300);
    assert.equal(await toggle.evaluate((element) => element === document.activeElement), true);
    assert.equal(await shown(), false, "a click leaves the header's buttons hidden");
    console.log("PASS: Tab and Shift+Tab reach a row's buttons but not a file's, a click leaves them hidden");
  } finally {
    await context.close();
  }
}

/**
 * What the browser saved is in the first frame that shows the sidebar: the
 * list's mode, the folded files, the width (which slides when it changes) and
 * the panel with its terminal. Put back by a plain mount effect they came
 * after it, and the terminal's panel at times not at all.
 */
export async function checkSavedLayout({ browser, base, project, session }) {
  const context = await browser.newContext({ viewport: { width: 1400, height: 800 }, locale: "en-US" });
  try {
    await context.addInitScript((cwd) => {
      const id = "1".repeat(32);
      localStorage.setItem("pi-web:sidebar-list-mode", "recent");
      localStorage.setItem("pi-web:sidebar-files-collapsed", "true");
      localStorage.setItem("pi-sidebar-width", "400");
      sessionStorage.setItem("pi-web:terminal-tabs", JSON.stringify({ tabs: [{ id, cwd, n: 1 }], activeId: id, open: true }));
      window.__firstFrame = null;
      window.__projectRows = false;
      const frame = () => {
        const sidebar = document.getElementById("session-sidebar");
        if (sidebar) {
          window.__firstFrame ??= {
            width: Math.round(sidebar.getBoundingClientRect().width),
            files: sidebar.querySelector(".sidebar-files-section-toggle")?.getAttribute("aria-expanded"),
            panel: Boolean(document.querySelector(".right-panel-open")),
          };
          if (sidebar.querySelector("[data-row-key^='group:']")) window.__projectRows = true;
        }
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    }, project);
    const page = await context.newPage();
    await page.goto(`${base}/?session=${session.id}`, { waitUntil: "domcontentloaded" });
    await page.getByText(session.text, { exact: true }).waitFor();
    await page.locator("[data-row-key^='recent:']").first().waitFor();
    assert.deepEqual(await page.evaluate(() => window.__firstFrame), { width: 400, files: "false", panel: true });
    assert.equal(await page.evaluate(() => window.__projectRows), false, "the list by date never shows as projects first");
    assert.equal(await page.locator(".right-panel-open").count(), 1, "the terminal's panel stays");
    console.log("PASS: the saved layout is there from the first frame");
  } finally {
    await context.close();
  }
}

/**
 * On a desktop both regions show by default; "Separate tab" brings the tabs
 * back and "Below sessions" returns, the file tree mounted throughout: its
 * own root stays on the page and its file search keeps its query, which a
 * remount would lose (open folders would come back from the per-folder
 * memory, so they prove nothing).
 */
export async function checkFilesPlacement(page) {
  const showSidebar = page.getByRole("button", { name: "Show sidebar", exact: true });
  if (await showSidebar.isVisible()) await showSidebar.click();
  const sessions = page.getByRole("region", { name: "Sessions", exact: true });
  const files = page.getByRole("region", { name: "Files", exact: true });
  const tablist = page.getByRole("tablist", { name: "Sidebar view", exact: true });
  await sessions.waitFor();
  await files.waitFor();
  assert.equal(await tablist.count(), 0, "No tabs while the files sit below the sessions");
  await showSidebarFiles(page);
  await page.getByRole("separator", { name: "Resize file browser", exact: true }).waitFor();
  const fileSearch = files.getByRole("button", { name: "Search files", exact: true });
  const fileQuery = page.locator("#file-search-input");
  if (await fileSearch.getAttribute("aria-expanded") !== "true") await fileSearch.click();
  await fileQuery.fill("e2e-placement");
  // FileExplorer's root, not the scroll box the sidebar always renders around it.
  const tree = await page.locator("#session-sidebar-panel-files .sidebar-files-scroll > *").first().elementHandle();
  const choose = async (label) => {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.locator(".settings-section-tabs").getByRole("button", { name: "General", exact: true }).click();
    const radio = page.getByRole("radio", { name: label, exact: true });
    await radio.locator("..").click();
    assert.equal(await radio.isChecked(), true);
    await page.keyboard.press("Escape");
    await page.getByRole("dialog", { name: "Settings", exact: true }).waitFor({ state: "hidden" });
  };

  await choose("Separate tab");
  await tablist.waitFor();
  assert.equal(await tablist.getByRole("tab").count(), 2);
  assert.equal(await tablist.getByRole("tab", { name: "Files", exact: true }).count(), 1);
  assert.equal(await sessions.count() + await files.count(), 0, "The panels are the tabs' again");
  assert.equal(await page.locator(".sidebar-files-section").count(), 0);
  await showSidebarFiles(page);
  await page.getByRole("tabpanel", { name: "Files", exact: true }).waitFor();

  await choose("Below sessions");
  await sessions.waitFor();
  await files.waitFor();
  assert.equal(await tablist.count(), 0);
  assert.equal(await tree.evaluate((element) => element.isConnected), true, "Switching layouts keeps the file tree mounted");
  assert.equal(await fileQuery.inputValue(), "e2e-placement", "and its file search");
  await tree.dispose();
  await fileQuery.fill("");
  await fileSearch.click();
  await fileQuery.waitFor({ state: "detached" });
}
