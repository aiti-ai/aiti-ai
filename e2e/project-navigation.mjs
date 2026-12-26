// #1207: a project group's menu opens its fresh composer in another browser
// tab, using the same directory as + and leaving this tab's work alone.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { showSidebarFiles, showSidebarSessions } from "./sidebar.mjs";
import { filePanelFixture } from "./file-panel.mjs";

/** Seed before the server starts: a real linked worktree and an empty project. */
export function createProjectNavigationFixtures({ agentDir, sessionDir, timestamp }) {
  const root = join(realpathSync(agentDir), "project-tabs");
  const worktree = join(realpathSync(agentDir), "project-tabs-worktrees", "tab #1 & 中文");
  const empty = join(realpathSync(agentDir), "empty project");
  const hooks = join(agentDir, "empty-hooks");
  const gitConfig = join(agentDir, "empty.gitconfig");
  for (const path of [root, empty, hooks]) mkdirSync(path, { recursive: true });
  writeFileSync(gitConfig, "");
  const git = (...args) => execFileSync("git", [
    "-C", root, "-c", `core.hooksPath=${hooks}`, "-c", "commit.gpgsign=false",
    "-c", "user.name=Pi Web E2E", "-c", "user.email=pi-web-test@example.invalid", ...args,
  ], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: gitConfig }, timeout: 10_000, stdio: "pipe" });
  git("init", "-q");
  writeFileSync(join(root, "removed-note.txt"), "gone\n");
  git("add", "removed-note.txt");
  git("commit", "-qm", "fixture");
  git("worktree", "add", "-b", "test/project-tab", worktree);
  // The worktree's two changes: a deleted file and a new one.
  rmSync(join(worktree, "removed-note.txt"));
  const note = join(worktree, "project-note.html");
  writeFileSync(note, filePanelFixture);
  const id = "e2e-project-navigation";
  const entries = [
    { type: "session", version: 3, id, timestamp, cwd: worktree },
    { type: "message", id: "project-user", parentId: null, timestamp, message: { role: "user", content: "E2E project navigation" } },
    { type: "message", id: "project-answer", parentId: "project-user", timestamp, message: { role: "assistant", content: "E2E linked-worktree answer" } },
  ];
  writeFileSync(join(sessionDir, `2026-08-23T00-00-00-000Z_${id}.jsonl`), entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  return { id, root, worktree, empty, note };
}

/** Right-click on a changed file's row opens the file menu, and on a menu's own field the browser's. */
async function checkFilesRightClick(page, fixture) {
  const files = page.locator("#session-sidebar-panel-files");
  const menu = page.getByRole("menu", { name: "File actions", exact: true });
  const changes = files.getByRole("button", { name: "2 changed files", exact: true });
  await changes.click();
  const menuOf = async (name) => {
    await files.locator(".file-tree-row").filter({ hasText: name }).click({ button: "right" });
    await menu.waitFor();
    return (await menu.getByRole("menuitem").allInnerTexts()).map((text) => text.split("\n")[0].trim());
  };
  const items = await menuOf("project-note.html");
  // Show in Finder depends on the machine.
  assert.deepEqual(items.filter((label) => !label.startsWith("Show in ")), ["Insert path into chat", "Copy absolute path", "Delete…"]);
  await menu.getByRole("menuitem", { name: /^Delete…/ }).click();
  await page.getByText("Delete project-note.html?", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  // Another row's right-click replaces an open menu.
  await menuOf("project-note.html");
  assert.deepEqual(await menuOf("removed-note.txt"), ["Insert path into chat", "Copy absolute path"]);
  await page.keyboard.press("Escape");
  await changes.click();
  await files.getByTitle(fixture.note.replace(/\\/g, "/"), { exact: true }).waitFor();

  await files.locator(".project-picker button[aria-haspopup]").last().click();
  await page.getByRole("menuitem", { name: "New worktree…", exact: true }).click();
  await page.evaluate(() => {
    window.addEventListener("contextmenu", (event) => {
      setTimeout(() => { window.fieldMenuShown = !event.defaultPrevented; });
    }, { capture: true, once: true });
  });
  await page.locator(".sidebar-worktree-input").click({ button: "right" });
  await page.waitForFunction(() => window.fieldMenuShown !== undefined);
  assert.equal(await page.evaluate(() => window.fieldMenuShown), true, "the name field keeps the browser's menu");
  await page.keyboard.press("Escape");
  await page.locator(".sidebar-worktree-input").waitFor({ state: "detached" });
  console.log("PASS: right-click on a changed file opens the file menu, and on a menu's field the browser's own");
}

export async function checkProjectNavigation({ browser, base, artifacts, fixture, otherSessionId, api, post }) {
  const initialSessions = (await api("/api/sessions")).sessions;
  const initialIds = initialSessions.map((session) => session.id).sort();
  const current = initialSessions.find((session) => session.id === fixture.id);
  const other = initialSessions.find((session) => session.id === otherSessionId);
  assert.ok(current?.projectKey && other?.projectKey, "both projects have their server identity");
  assert.equal(current.projectRoot, fixture.root, "the linked worktree belongs to its main project");
  const empty = await post("/api/cwd/validate", { cwd: fixture.empty });
  const pin = { action: "pin-project", projectKey: empty.projectKey, root: empty.projectRoot };
  await post("/api/sessions/ui-state", { ...pin, pinned: true });
  try {
    for (const mobile of [false, true]) {
      const context = await browser.newContext({
        viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 },
        locale: "en-US", hasTouch: mobile, isMobile: mobile,
      });
      await context.tracing.start({ screenshots: true, snapshots: true });
      const errors = [];
      const forbidden = [];
      const forbiddenCommands = new Set(["prompt", "steer", "follow_up", "fork", "fork_branch", "clone", "new_session", "abort", "abort_bash"]);
      context.on("page", (page) => {
        page.on("pageerror", (error) => errors.push(error.message));
        page.on("response", (response) => {
          if (response.url().startsWith(base) && response.status() >= 500) errors.push(`${response.status()} ${response.url()}`);
        });
      });
      context.on("request", (request) => {
        const url = new URL(request.url());
        if (!url.href.startsWith(base)) return;
        if (url.pathname === "/api/agent/new" || /^\/api\/sessions\/[^/]+\/fork$/.test(url.pathname)) {
          forbidden.push(`${request.method()} ${url.pathname}`);
        } else if (request.method() === "POST" && /^\/api\/agent\/[^/]+$/.test(url.pathname)) {
          const type = request.postDataJSON()?.type;
          if (forbiddenCommands.has(type)) forbidden.push(type);
        }
      });
      const page = await context.newPage();
      page.setDefaultTimeout(30_000);
      const input = page.locator("textarea.chat-input-textarea");
      const group = (key) => page.locator(`[data-row-key=${JSON.stringify(`group:${key}`)}]`);
      const selected = (target) => target.locator("#session-sidebar-panel-sessions .session-tree-main[aria-current='true']");
      const showSessions = async () => {
        const show = page.getByRole("button", { name: "Show sidebar", exact: true });
        if (await show.isVisible()) await show.click();
        await showSidebarSessions(page);
      };
      const openMenu = async (key) => {
        await showSessions();
        const row = group(key);
        await row.hover();
        await row.locator("button[aria-haspopup='menu']").click();
        const menu = page.getByRole("menu");
        await menu.waitFor();
        return menu;
      };
      // [fork] A local path never travels in a URL (lib/session-links.ts), so a project has no
      // deep link and its menu has no "Open in new tab": the fork's project actions happen in
      // this tab. What the check covers is that they go there and nowhere else.
      const workspaceShows = (cwd) => page.waitForFunction((path) =>
        [...document.querySelectorAll("select")].some((select) => select.value === path), cwd);
      const newSessionIn = async (key, cwd) => {
        await showSessions();
        const row = group(key);
        await row.hover();
        await row.getByRole("button", { name: /^New session in / }).click();
        await input.waitFor();
        await workspaceShows(cwd);
      };
      try {
        await page.goto(`${base}/?session=${fixture.id}`, { waitUntil: "domcontentloaded" });
        await page.getByText("E2E linked-worktree answer", { exact: true }).waitFor();
        for (const [key, cwd, label] of [
          [current.projectKey, current.cwd, "current worktree"],
          [other.projectKey, other.projectRoot, "other project"],
          [empty.projectKey, empty.cwd, "pinned project without sessions"],
        ]) {
          await newSessionIn(key, cwd);
          assert.equal(context.pages().length, 1, "a project's + starts its session here");
          console.log(`PASS: ${mobile ? "mobile" : "desktop"} project + starts a session in the ${label}, in this tab`);
        }
        // The group menu's "Open in Files" opens the project's files, still in this tab.
        const menu = await openMenu(empty.projectKey);
        await menu.getByRole("menuitem", { name: /^Open in Files/ }).click();
        await page.locator("#session-sidebar-panel-files").waitFor();
        assert.equal(context.pages().length, 1, "project actions stay in this tab");
        if (forbidden.length) console.error("[diag] forbidden:", JSON.stringify(forbidden.slice(0, 4)));
        assert.deepEqual(forbidden, [], "no session created, copied, prompted or stopped");
        assert.deepEqual((await api("/api/sessions")).sessions.map((session) => session.id).sort(), initialIds);
        assert.deepEqual(errors, []);
        console.log(`PASS: ${mobile ? "mobile" : "desktop"} project actions stay in this tab; no session mutation while opening projects`);
        await context.tracing.stop();
      } catch (error) {
        await page.screenshot({ path: join(artifacts, `project-navigation-${mobile ? "mobile" : "desktop"}-failure.png`) }).catch(() => {});
        await context.tracing.stop({ path: join(artifacts, "project-navigation-trace.zip") }).catch(() => {});
        throw error;
      } finally {
        await context.close();
      }
    }
  } finally {
    await post("/api/sessions/ui-state", { ...pin, pinned: false });
  }
}
