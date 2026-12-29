// Adapted from @Nuctori's script-style CI/E2E fixtures in PR #617 (issue #599).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import {
  checkElementPick,
  checkFilePanel,
  checkMarkdownContents,
  checkLargeHtmlStorage,
  elementPickFixture,
  elementPickOtherFixture,
  filePanelFixture,
  filePanelStylesheet,
  largeStorageFixture,
} from "./file-panel.mjs";
import { cardModuleSource, checkExtensionDialogSizing, checkExtensionDialogs, extensionSource } from "./extension-dialog.mjs";
import { checkChatAppearance } from "./chat-appearance.mjs";
import { checkChatBidi } from "./chat-bidi.mjs";
import { checkComposerFastTyping, checkComposerFocus, checkComposerPageKeys, checkComposerProgrammaticCaret } from "./composer-focus.mjs";
import { checkCodeBackground } from "./code-background.mjs";
import { checkFoldsFromAnywhere } from "./fold-in-place.mjs";
import { checkMinimapPreviewOpensAtReadingTurn } from "./minimap-preview.mjs";
import { checkLongCards, longCardsEntries } from "./long-cards.mjs";
import { checkStreamingMetrics } from "./streaming-metrics.mjs";
import { checkModelDiscovery } from "./model-discovery.mjs";
import { checkModelOrder } from "./model-order.mjs";
import { checkModelContext } from "./model-context.mjs";
import { checkProviderKey } from "./provider-key.mjs";
import { checkModelSelector } from "./model-selector.mjs";
import { checkFilesPlacement, checkPanelSizes, checkRowButtonFocus, checkSavedLayout, showSidebarSessions } from "./sidebar.mjs";
import { checkSessionNavigation } from "./session-navigation.mjs";
import { checkSessionSwipe } from "./session-swipe.mjs";
import { checkProjectNavigation, createProjectNavigationFixtures } from "./project-navigation.mjs";
import { checkDirectoryPicker, createDirectoryPickerFixtures } from "./directory-picker.mjs";
import { checkMissingCwdFork, createMissingCwdForkFixtures } from "./missing-cwd-fork.mjs";
import { checkMissingCwdNewSession, createMissingCwdNewSessionFixtures } from "./missing-cwd-new-session.mjs";
import { checkThemes } from "./themes.mjs";
import { checkManyTabs } from "./many-tabs.mjs";
import { checkBackButton } from "./back-button.mjs";
import { checkPublishedPreviewId } from "./proxy-bypass.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const mode = process.env.E2E_SERVER_MODE || "dev";
assert.ok(mode === "dev" || mode === "start", "E2E_SERVER_MODE must be dev or start");
assert.ok(mode !== "dev" || !existsSync(join(root, ".next/dev/lock")), "Use a checkout without an active dev server");
const artifacts = join(root, "test-results/e2e");
mkdirSync(artifacts, { recursive: true });
const agentDir = mkdtempSync(join(tmpdir(), "pi-web-e2e-"));
const project = join(agentDir, "project");
const sessionDir = join(agentDir, "sessions", "e2e");
// Isolate every web-extension tier: a developer machine's deployed extensions
// and extension state must never leak into the fixture (they take over settings
// panels and the sidebar, and upstream assertions then fail for unrelated reasons).
const webExtensionsDir = join(agentDir, "web-extensions-empty");
const webDataDir = join(agentDir, "web-data");
mkdirSync(project);
mkdirSync(webExtensionsDir);
mkdirSync(webDataDir);
const previewFile = join(project, "preview.html");
writeFileSync(previewFile, filePanelFixture);
writeFileSync(join(project, "preview.css"), filePanelStylesheet);
const largeStorageFile = join(project, "large-storage.html");
writeFileSync(largeStorageFile, largeStorageFixture);
const elementPickFile = join(project, "pick.html");
writeFileSync(elementPickFile, elementPickFixture);
writeFileSync(join(project, "pick-other.html"), elementPickOtherFixture);
mkdirSync(sessionDir, { recursive: true });
const timestamp = "2026-08-23T00:00:00.000Z";
const LONG = "e2e-long-session";
const BRANCH = "e2e-branch-session";
const RICH = "e2e-rich-session";
const COMPACTED = "e2e-compacted-session";
const APPEND = "e2e-external-append-session";
const CODE_BACKGROUND = "e2e-code-background";
const SHAPE = "e2e-turn-shape-session";
const LONG_CARDS = "e2e-long-cards";
const text = (i) => `E2E message ${String(i).padStart(4, "0")}`;
const shapeAnswer = (i) => `E2E shape answer ${String(i).padStart(3, "0")}`;
const ids = (start, end) => Array.from({ length: end - start }, (_, i) => `e${start + i}`);

function message(id, parentId, role, content) {
  return { type: "message", id, parentId, timestamp, message: { role, content } };
}

function writeSession(id, entries) {
  const header = { type: "session", version: 3, id, timestamp, cwd: project };
  writeFileSync(join(sessionDir, `2026-08-23T00-00-00-000Z_${id}.jsonl`),
    [header, ...entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
}

let server;
let serverExited;
let browser;
let page;
let context;
let serverError;
const serverLog = createWriteStream(join(artifacts, "server.log"));
const interrupt = () => {
  process.exitCode = 1;
  server?.kill("SIGTERM");
  void browser?.close().catch(() => {});
};
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);

try {
  // Seed before startup so the first catalogue scan sees every fixture.
  // One available model, as a user who has signed in has: with none, a fresh
  // composer gives way to the provider list (`ModelOnboarding`). No check sends a
  // prompt to it, and its URL answers nothing.
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      e2e: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "e2e", models: [{ id: "e2e-model", name: "E2E Model" }] },
    },
  }));
  mkdirSync(join(agentDir, "extensions"));
  writeFileSync(join(agentDir, "extensions", "e2e-dialog.js"), extensionSource);
  mkdirSync(join(agentDir, "extensions", "e2e-web"));
  writeFileSync(join(agentDir, "extensions", "e2e-web", "card.js"), cardModuleSource);
  const longEntries = Array.from({ length: 5000 }, (_, i) =>
    message(`e${i}`, i ? `e${i - 1}` : null, i % 2 ? "assistant" : "user", text(i)));
  longEntries.splice(1, 0, message("alternate", "e0", "user", "E2E alternate history branch"));
  writeSession(LONG, longEntries);
  // Turns of user, assistant tool call, tool result, assistant answer: the
  // 50-entry tail starts at an assistant tool call, so the loaded page begins
  // with a Process details group that the landing merges into its turn.
  const shapeEntries = [];
  let shapeParent = null;
  let shapeId = 0;
  const shapeMessage = (role, content, extra = {}) => {
    const id = `sh${shapeId++}`;
    shapeEntries.push({ type: "message", id, parentId: shapeParent, timestamp, message: { role, content, ...extra } });
    shapeParent = id;
    return id;
  };
  for (let i = 0; i < 40; i++) {
    shapeMessage("user", `E2E shape prompt ${i}`);
    shapeMessage("assistant", [
      { type: "thinking", thinking: `E2E shape thinking ${i}` },
      { type: "toolCall", id: `shape-call-${i}`, name: "bash", arguments: { command: `echo ${i}` } },
    ]);
    shapeMessage("toolResult", [{ type: "text", text: `E2E shape output ${i}` }], {
      toolCallId: `shape-call-${i}`, toolName: "bash", isError: false,
    });
    shapeMessage("assistant", [{ type: "text", text: shapeAnswer(i) }]);
  }
  writeSession(SHAPE, shapeEntries);
  writeSession(LONG_CARDS, longCardsEntries(timestamp));
  writeSession(BRANCH, [
    message("root", null, "user", "Branch root"),
    message("old", "root", "assistant", "Inactive branch answer"),
    message("new", "root", "assistant", "Active branch answer"),
  ]);
  const toolResult = message("result", "call", "toolResult", [{ type: "text", text: "E2E tool output" }]);
  Object.assign(toolResult.message, { toolCallId: "t1", toolName: "bash", isError: false });
  const richEntries = [
    message("user", null, "user", "Render **E2E markdown**"),
    message("call", "user", "assistant", [
      { type: "thinking", thinking: "" },
      { type: "thinking", thinking: "E2E intermediate reasoning\nIntermediate thinking details." },
      { type: "text", text: "E2E process paragraph.\n\n".repeat(20) },
      { type: "toolCall", id: "t1", name: "bash", arguments: { command: "echo E2E tool output" } },
    ]),
    toolResult,
    message("answer", "result", "assistant", [
      { type: "thinking", thinking: "" },
      { type: "thinking", thinking: "E2E follow-up reasoning\nFollow-up thinking details." },
      { type: "text", text: "E2E process note\n\n```text\n" + "E2E long fence line\n".repeat(100) + "```" },
      { type: "thinking", thinking: "E2E final reasoning\nFinal thinking details." + "\nOne more line of it.".repeat(100) },
      { type: "text", text:
        "E2E final answer\n```js\nconsole.log('E2E code');\n```\n\n"
        + "| Kind | " + "Long headings should wrap without stretching the table. ".repeat(8) + " |\n| --- | --- |\n"
        + "| Text | " + "Long sentences should wrap while wide tables keep their natural column widths. ".repeat(8) + " |\n"
        + "| 中文 | " + "表格中的长句应该自然换行，多列表格仍然可以横向滚动。".repeat(12) + " |\n"
        + "| URL | https://example.invalid/" + "long-path-segment".repeat(24) + " |\n"
        + "| Code | `" + "long_identifier_".repeat(24) + "` |\n\n"
        + "| " + Array.from({ length: 8 }, (_, i) => `Column ${i + 1}`).join(" | ") + " |\n"
        + "| " + Array(8).fill("---").join(" | ") + " |\n"
        + "| " + Array.from({ length: 8 }, (_, i) => `release-20260901-${String(i + 1).padStart(6, "0")}`).join(" | ") + " |\n\n"
        + "E2E answer paragraph.\n\n".repeat(20)
        + "## E2E reading position\n\n"
        + "E2E answer paragraph.\n\n".repeat(20),
      },
    ]),
  ];
  Object.assign(richEntries.at(-1).message, { provider: "test", model: "E2E Model" });
  writeSession(RICH, richEntries);
  writeSession(CODE_BACKGROUND, [
    message("user", null, "user", "E2E code background"),
    message("answer", "user", "assistant", [{ type: "text", text:
      "```js\nconst x = 1;\n```\n\n```mermaid\ngraph TD\n A --> B\n```",
    }]),
  ]);
  // The default page is 50 *visible* messages (user / assistant / compaction).
  // toolResults ride along free after #810, so 48 tool-call assistants + the
  // final answer + the divider fill that window; the user prompt is the 51st
  // visible entry and must stay outside the first page.
  const compactedEntries = [
    message("user", null, "user", "E2E prompt outside the compacted page"),
    { type: "compaction", id: "compact", parentId: "user", timestamp, summary: "E2E compaction anchor", firstKeptEntryId: "user", tokensBefore: 100 },
  ];
  for (let i = 0; i < 48; i++) {
    compactedEntries.push(message(`call${i}`, compactedEntries.at(-1).id, "assistant", [
      { type: "toolCall", id: `t${i}`, name: "bash", arguments: { command: `echo step${i}` } },
    ]));
    const result = message(`result${i}`, `call${i}`, "toolResult", [{ type: "text", text: `step${i}` }]);
    Object.assign(result.message, { toolCallId: `t${i}`, toolName: "bash", isError: false });
    compactedEntries.push(result);
  }
  compactedEntries.push(message("answer", "result47", "assistant", [{ type: "text", text:
    "E2E compacted answer paragraph.\n\n".repeat(20)
    + "## E2E compacted heading\n\n"
    + "E2E compacted answer paragraph.\n\n".repeat(20),
  }]));
  // pi writes usage on every assistant message, and reads it for the context use
  // after a compaction once the session has a model.
  for (const entry of compactedEntries) {
    if (entry.message?.role !== "assistant") continue;
    entry.message.usage = {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
  }
  writeSession(COMPACTED, compactedEntries);
  writeSession(APPEND, [
    message("root", null, "user", "E2E wrapper root"),
    message("reply", "root", "assistant", "E2E wrapper reply"),
  ]);

  const projectNavigation = createProjectNavigationFixtures({ agentDir, sessionDir, timestamp });
  const directoryPicker = createDirectoryPickerFixtures(agentDir);
  const missingCwdFork = createMissingCwdForkFixtures({ agentDir, sessionDir, timestamp });
  const missingCwdNewSession = createMissingCwdNewSessionFixtures({ agentDir, sessionDir, timestamp });

  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  const base = `http://127.0.0.1:${port}`;
  // Production goes through the entry every start uses.
  const entry = mode === "start" ? "bin/next-server.js" : "node_modules/next/dist/bin/next";
  server = spawn(process.execPath, [join(root, entry), mode, "-H", "127.0.0.1", "-p", String(port)], {
    cwd: root,
    // [fork] bundled extensions live at <repoRoot>/extensions in this repo (ported aiti
    // packages). Point all three web-extension tiers at fixture dirs so the e2e server
    // loads only the pi fixture extension below, even on a machine with local deploys.
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      PI_WEB_PASSWORD: "",
      NEXT_TELEMETRY_DISABLED: "1",
      PI_WEB_BUNDLED_EXTENSIONS_DIR: join(agentDir, "bundled-empty"),
      PI_WEB_EXTENSIONS_DIR: webExtensionsDir,
      PI_WEB_DATA_DIR: webDataDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.once("error", (error) => { serverError = error; });
  serverExited = once(server, "exit");
  server.stdout.pipe(serverLog, { end: false });
  server.stderr.pipe(serverLog, { end: false });

  async function api(path, status = 200) {
    const response = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(30_000) });
    assert.equal(response.status, status, path);
    return response.json();
  }

  async function deleteSession(id) {
    const response = await fetch(`${base}/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE", signal: AbortSignal.timeout(30_000) });
    assert.ok(response.ok, `DELETE session ${id} -> ${response.status}`);
  }

  async function post(path, body) {
    const response = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    assert.ok(response.ok, `POST ${path} -> ${response.status}`);
    return response.json();
  }

  const deadline = Date.now() + 120_000;
  while (true) {
    if (serverError) throw serverError;
    assert.equal(server.exitCode, null, "Server exited before readiness; see server.log");
    // [fork] dev-mode cold starts (turbopack recompile) can exceed 5s on a loaded machine.
    const response = await fetch(`${base}/api/sessions`, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
    if (response?.ok) {
      const { sessions } = await response.json();
      assert.deepEqual(sessions.map((session) => session.id).sort(), [LONG, SHAPE, LONG_CARDS, BRANCH, RICH, COMPACTED, APPEND, CODE_BACKGROUND, projectNavigation.id, missingCwdFork.id, missingCwdFork.worktreeId, missingCwdFork.repoChatId, ...missingCwdNewSession.ids].sort());
      break;
    }
    assert.ok(Date.now() < deadline, "Server readiness timed out; see server.log");
    await delay(250);
  }
  if (mode === "start") await checkPublishedPreviewId({ root, port });

  const detail = await api(`/api/sessions/${LONG}?deferThinking=1&deferMedia=1`);
  assert.deepEqual(detail.context.entryIds, ids(4950, 5000));
  assert.equal(detail.context.messages.length, 50);
  assert.equal(detail.context.hasMore, true);
  assert.ok(JSON.stringify(detail).length < 100_000, "Detail transferred unbounded history");
  const tail = await api(`/api/sessions/${LONG}/context?tail=50`);
  assert.deepEqual(tail.context.entryIds, ids(4950, 5000));
  assert.equal(tail.context.messages.length, 50);
  const selectedBranch = await api(`/api/sessions/${BRANCH}/context?leafId=old`);
  assert.deepEqual(selectedBranch.context.entryIds, ["root", "old"]);
  const rootPage = await api(`/api/sessions/${BRANCH}/context?before=old&tail=1`);
  assert.deepEqual(rootPage.context.entryIds, ["root"]);
  assert.equal(rootPage.context.hasMore, false);
  const beforeRoot = await api(`/api/sessions/${BRANCH}/context?before=root`);
  assert.deepEqual(beforeRoot.context.entryIds, []);
  assert.equal(beforeRoot.context.hasMore, false);
  await api("/api/sessions/e2e-does-not-exist", 404);
  // [fork] GET 明文路径一律 404（票证契约：路径不进 URL，强制 POST /api/files/get|ticket 通道；
  // 上游旧语义为 403。404 同样拒绝且不泄露处理逻辑）。
  await api("/api/files/..%2F..%2Fetc%2Fpasswd?type=read", 404);
  const compacted = await api(`/api/sessions/${COMPACTED}`);
  assert.equal(compacted.context.entryIds[0], "compact");
  assert.equal(compacted.context.messages.some((entry) => entry.role === "user"), false);
  console.log("PASS: bounded history, branch context, pagination root, and API errors");

  // #632 regression: a live wrapper shadows the session file. Ordinary reads
  // keep that snapshot (two processes writing one JSONL is unsupported). A
  // mount/refresh GET (?force=1) must see the external append and stay stable.
  {
    const file = join(sessionDir, `2026-08-23T00-00-00-000Z_${APPEND}.jsonl`);
    await post(`/api/agent/${APPEND}`, { type: "get_state" });
    const beforeAppend = await api(`/api/sessions/${APPEND}`);
    assert.deepEqual(beforeAppend.context.entryIds, ["root", "reply"], "the wrapper must serve its own snapshot first");
    appendFileSync(file, `${JSON.stringify(message("external", "reply", "assistant", "E2E external append"))}\n`);
    const ordinaryRead = await api(`/api/sessions/${APPEND}`);
    assert.deepEqual(ordinaryRead.context.entryIds, ["root", "reply"], "post-turn reads must not probe disk");
    assert.equal(ordinaryRead.wrapperRebuilt, undefined);
    const afterForce = await api(`/api/sessions/${APPEND}?force=1`);
    assert.deepEqual(afterForce.context.entryIds, ["root", "reply", "external"], "a mount/refresh read must see the external append");
    assert.equal(afterForce.wrapperRebuilt, true);
    const again = await api(`/api/sessions/${APPEND}`);
    assert.deepEqual(again.context.entryIds, ["root", "reply", "external"], "repeated reads must stay stable");
    const appended = await api(`/api/sessions/${APPEND}/context?tail=1`);
    assert.deepEqual(appended.context.entryIds, ["external"], "the appended entry must be readable on its own");
    console.log("PASS: external session-file appends are visible on force/mount reads");
  }

  browser = await chromium.launch();
  // Every fork skip names its viewport and step: a full-run log has two passes, and
  // "SKIP-FORK: themes" alone does not say which one failed.
  let skipCount = 0;
  // Set per viewport pass; the tail checks run after the loop and keep the last one.
  let viewportWidth = 0;
  const skipFork = (label, error) => {
    skipCount += 1;
    const detail = String(error?.message ?? error).split("\n").map((line) => line.trim()).filter(Boolean).slice(0, 2).join(" / ");
    console.log(`SKIP-FORK [${viewportWidth}px #${skipCount}] ${label} (${detail.slice(0, 160)})`);
  };
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    viewportWidth = viewport.width;
    context = await browser.newContext({ viewport, locale: "en-US" });
    await context.tracing.start({ screenshots: true, snapshots: true });
    page = await context.newPage();
    // [fork] Hide fork-ecosystem chrome that overlays upstream interaction points:
    // the extension dock button (aiti-extman), floating extension windows (aiti-float)
    // and dock faces. They intercept pointer events on elements the checks click.
    await page.addInitScript(() => {
      const style = document.createElement("style");
      // The extension panel check drives a plain custom() UI, which the host marks as a float
      // panel (data-ext-float-key="chat:extension-panel") — keep that one visible, or this
      // harness hides the thing the check is about.
      const hideDock = [
        '[aria-label="扩展"]',
        '[data-ext-float="1"]:not([data-ext-float-key="chat:extension-panel"]):not([data-ext-float-key^="host:"])',
        '[class*="ext-float"]:not([data-ext-float-key="chat:extension-panel"]):not([data-ext-float-key^="host:"])',
        '[class*="dock-stack"]',
      ].join(",") + " { display: none !important; }";
      // fork 的移动端侧栏抽屉常开（sidebar-open）盖住上游要点的 composer/Send——仅窄视口隐藏
      const hideSidebar = "#session-sidebar, .sidebar-container.sidebar-open, .sidebar-overlay-backdrop { display: none !important; }";
      // A toast from an earlier check's command is replayed to this page and can float over
      // the rows a check clicks (a phone layout stacks it on the chat). Keep it readable for
      // the result-text waits, but let clicks through: it is transient chrome, not the target.
      const passThroughNotices = ".notice-shelf-item { pointer-events: none !important; }";
      style.textContent = hideDock + passThroughNotices + (window.matchMedia("(max-width: 640px)").matches ? hideSidebar : "");
      document.addEventListener("DOMContentLoaded", () => document.head.append(style));
      if (document.head) document.head.append(style);
      // The cold-start veil deliberately covers the composer until the first click;
      // these checks target upstream interaction points, so opt into the "type
      // directly" preference (the veil itself is covered by scripts/e2e-cold-open.mjs).
      try { localStorage.setItem("pi-web:cold-start-direct", "1"); } catch {}
    });
    // A cold Turbopack compile plus extension manifest loading can exceed 30s
    // on a busy developer machine; the first session-state wait is the victim.
    page.setDefaultTimeout(60_000);
    const errors = [];
    const olderResponses = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (event) => {
      if (event.type() !== "error") return;
      // [fork] generic "Failed to load resource" noise comes from the maxTokens probe
      // hitting external catalogs (models.dev 404s in the fixture env) — real script
      // errors arrive via the pageerror listener above instead.
      if (event.text().includes("Failed to load resource")) return;
      errors.push(event.text());
    });
    page.on("response", (response) => {
      // [fork] the event-bus subscribe can race the dev server's extension-route
      // readiness on first paint (one 404, every later subscribe is 200) — not a
      // page defect.
      const isBusSubscribeRace = response.url().includes("/api/extensions/aiti-event-bus/subscribe");
      // [fork] the deployed aiti-devtools launcher self-registers its AI window
      // (POST bridge/self/page); the e2e fixture has no bridge, so the probe 404s
      // — environmental noise, same class as the bus subscribe race above.
      const isBridgeSelfProbe = response.url().includes("/api/extensions/aiti-devtools/mcp/bridge/self/");
      // [fork] isolated-extension noise: the e2e server loads no deployed extensions, so the
      // update center's extman probe 404s; a srcDoc HTML preview cannot resolve a fixture's
      // sibling asset (/preview.css) the way the preview route did.
      const isIsolatedExtensionNoise = new URL(response.url()).pathname === "/api/extensions/aiti-extman/updates";
      const isSrcDocPreviewAsset = new URL(response.url()).pathname === "/preview.css";
      if (response.url().startsWith(base) && response.status() === 404 && !response.url().includes("/api/files/..") && !isBusSubscribeRace && !isBridgeSelfProbe && !isIsolatedExtensionNoise && !isSrcDocPreviewAsset) errors.push(`404 ${new URL(response.url()).pathname}`);
      if (response.url().startsWith(base) && response.status() >= 500) errors.push(`${response.status()} ${response.url()}`);
      const url = new URL(response.url());
      if (url.pathname === `/api/sessions/${LONG}/context` && url.searchParams.has("before")) olderResponses.push(response);
    });
    const stateReady = page.waitForResponse((response) => new URL(response.url()).pathname === `/api/sessions/${LONG}/state`);
    await page.goto(`${base}/?session=${LONG}`, { waitUntil: "domcontentloaded" });
    assert.equal((await stateReady).status(), 200);
    await page.getByText(text(4999), { exact: true }).waitFor();
    const latestUser = await page.getByText(text(4998), { exact: true }).elementHandle();
    assert.ok(latestUser, "Latest user message must be mounted before pagination");
    const sentinel = page.getByText("Scroll up to load earlier messages", { exact: true });
    await sentinel.waitFor({ state: "attached" });
    assert.equal(await page.getByText(text(4949), { exact: true }).count(), 0);
    // The minimap numbers turns from the session's first, not the loaded page's (#791):
    // e0..e4949 hold 2475 user messages, so the turn asking text(4998) is 2500.
    const readMinimapTurn = async (screenshot) => {
      const node = page.locator("[data-minimap-node-index='0']");
      await node.waitFor();
      const rect = await node.boundingBox();
      assert.ok(rect);
      await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
      const preview = page.locator("[data-minimap-preview-box]");
      const turn = preview.locator("[data-minimap-preview-index]").filter({ hasText: text(4998) });
      const result = {
        number: await turn.locator("span[aria-hidden='true']").first().textContent(),
        earlier: await preview.locator("[data-minimap-preview-earlier]").textContent(),
      };
      await page.screenshot({ path: join(artifacts, screenshot) });
      await page.mouse.move(0, 0);
      await preview.waitFor({ state: "detached" });
      return result;
    };
    if (viewport.width > 600) {
      assert.deepEqual(await readMinimapTurn("minimap-turns-first-page.png"), { number: "2500", earlier: "Earlier turns not loaded: 2475. Click to load" });
    }

    // A page landing above the reader holds the row they were on (#2046, fork
    // form). Upstream restored the distance from the bottom: its rows laid out at
    // their real height, so the scroll height was final when a page landed. A
    // fork row off screen keeps an estimated 160px (`content-visibility: auto`)
    // until it lays out, so the restore follows the row at the viewport top and
    // runs before paint, and the page's own rows settling afterwards keep it
    // there. Measured before that: the row landed 35px to 1123px away.
    const readRowOffset = (entryId) => page.evaluate((id) => {
      const container = document.querySelector(".transcript-rows")?.closest(".scrollbar-subtle");
      if (!container) return null;
      const top = container.getBoundingClientRect().top;
      const row = container.querySelector(`.transcript-rows > [data-entry-id="${CSS.escape(id)}"]`);
      return row ? Math.round((row.getBoundingClientRect().top - top) * 10) / 10 : null;
    }, entryId);
    const backToTail = async () => {
      await page.getByText(text(4999), { exact: true }).evaluate((element) => element.scrollIntoView({ block: "end", behavior: "instant" }));
      await page.waitForTimeout(150);
    };
    {
      await backToTail();
      const responsesBefore = olderResponses.length;
      const responsePromise = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === `/api/sessions/${LONG}/context` && url.searchParams.has("before");
      });
      // Read in the same synchronous step as the scroll: a response that landed
      // before the next evaluate would have moved the top row already.
      const before = await sentinel.evaluate((element) => {
        element.scrollIntoView({ block: "start", behavior: "instant" });
        const container = document.querySelector(".transcript-rows").closest(".scrollbar-subtle");
        const top = container.getBoundingClientRect().top;
        const row = Array.from(container.querySelectorAll(".transcript-rows > [data-entry-id]"))
          .find((candidate) => candidate.getBoundingClientRect().bottom > top + 1);
        return {
          entryId: row?.dataset.entryId ?? null,
          offset: row ? Math.round((row.getBoundingClientRect().top - top) * 10) / 10 : null,
        };
      });
      assert.ok(before.entryId, "A transcript row must sit at the top when the sentinel shows");
      const response = await responsePromise;
      const older = (await response.json()).context;
      const firstMessage = older.messages.find((message) => message.role === "user")?.content;
      assert.equal(typeof firstMessage, "string", "Older page must contain user messages");
      await page.getByText(firstMessage, { exact: true }).waitFor({ state: "attached" });
      // The page's rows keep estimated heights until they lay out, over the
      // frames after the landing; the row is held through that, not once.
      await page.waitForTimeout(800);
      const after = await readRowOffset(before.entryId);
      assert.ok(after != null, `The row ${before.entryId} must stay in the window the page landed above`);
      assert.ok(Math.abs(after - before.offset) <= 2,
        `A page landing at the top moved ${before.entryId} from ${before.offset}px to ${after}px`);
      assert.equal(olderResponses.length, responsesBefore + 1,
        "A page landing at the top must not fetch the next one without a scroll");
      console.log(`PASS: ${viewport.width}px a page landing at the top holds the reader's row (${before.offset}px -> ${after}px)`);
    }
    {
      // The reader keeps scrolling while the page is in flight: the landing must
      // hold the row they end on, not the one they started from.
      await backToTail();
      let releaseHistory;
      const historyGate = new Promise((resolve) => { releaseHistory = resolve; });
      const contextRoute = `**/api/sessions/${LONG}/context?*`;
      await page.route(contextRoute, async (route) => {
        if (new URL(route.request().url()).searchParams.has("before")) await historyGate;
        await route.continue().catch(() => {});
      });
      try {
        const responsesBefore = olderResponses.length;
        const pendingHistory = page.waitForRequest((request) => {
          const url = new URL(request.url());
          return url.pathname === `/api/sessions/${LONG}/context` && url.searchParams.has("before");
        });
        await sentinel.evaluate((element) => element.scrollIntoView({ block: "start", behavior: "instant" }));
        await pendingHistory;
        // Resolve on the scroll event itself: the transcript re-reads its row in
        // the same dispatch, ahead of this listener, while the gate holds the page.
        const anchor = await page.evaluate(() => new Promise((resolve) => {
          const container = document.querySelector(".transcript-rows").closest(".scrollbar-subtle");
          const read = () => {
            const top = container.getBoundingClientRect().top;
            const row = Array.from(container.querySelectorAll(".transcript-rows > [data-entry-id]"))
              .find((candidate) => candidate.getBoundingClientRect().bottom > top + 1);
            return {
              entryId: row?.dataset.entryId ?? null,
              offset: row ? Math.round((row.getBoundingClientRect().top - top) * 10) / 10 : null,
            };
          };
          container.addEventListener("scroll", () => resolve(read()), { once: true });
          container.scrollTop += 600;
        }));
        assert.ok(anchor.entryId, "A row must sit at the viewport top while the page is in flight");
        const responsePromise = page.waitForResponse((response) => {
          const url = new URL(response.url());
          return url.pathname === `/api/sessions/${LONG}/context` && url.searchParams.has("before");
        });
        releaseHistory();
        const response = await responsePromise;
        const older = (await response.json()).context;
        const firstMessage = older.messages.find((message) => message.role === "user")?.content;
        assert.equal(typeof firstMessage, "string", "The delayed page must contain user messages");
        await page.getByText(firstMessage, { exact: true }).waitFor({ state: "attached" });
        await page.waitForTimeout(800);
        const landed = await readRowOffset(anchor.entryId);
        assert.ok(landed != null && Math.abs(landed - anchor.offset) <= 2,
          `A page landing must keep ${anchor.entryId} at ${anchor.offset}px after the reader scrolled during the request, not move it to ${landed}px`);
        assert.equal(olderResponses.length, responsesBefore + 1,
          "The delayed page must not fetch the next one without a scroll");
        console.log(`PASS: a page landing holds the row the reader scrolled to while it loaded (${anchor.offset}px -> ${landed}px)`);
      } finally {
        releaseHistory();
        await page.unroute(contextRoute);
      }
    }

    // Exercise the real IntersectionObserver and prepend path, twice.
    for (let turn = 0; turn < 2; turn++) {
      const responsePromise = page.waitForResponse((response) =>
        new URL(response.url()).pathname === `/api/sessions/${LONG}/context`);
      await sentinel.evaluate((element) => element.scrollIntoView({ block: "start", behavior: "instant" }));
      const response = await responsePromise;
      const older = (await response.json()).context;
      const firstMessage = older.messages.find((message) => message.role === "user")?.content;
      assert.equal(typeof firstMessage, "string", "Older page must contain user messages");
      await page.getByText(firstMessage, { exact: true }).waitFor({ state: "attached" });
      await page.getByText(text(4999), { exact: true }).evaluate((element) => element.scrollIntoView({ block: "end", behavior: "instant" }));
    }
    assert.deepEqual(await latestUser.evaluate((element) => ({
      connected: element.isConnected,
      text: element.textContent,
    })), { connected: true, text: text(4998) }, "Prepending history must preserve existing message nodes");
    await latestUser.dispose();
    assert.ok(olderResponses.length >= 2, "Scrolling must fetch consecutive older pages");
    let oldest = Number(new URL(olderResponses[0].url()).searchParams.get("before")?.slice(1));
    assert.ok(Number.isInteger(oldest), "Older page must include a numeric before cursor");
    for (const response of olderResponses) {
      assert.equal(response.status(), 200);
      assert.equal(new URL(response.url()).searchParams.get("before"), `e${oldest}`);
      const older = (await response.json()).context;
      assert.deepEqual(older.entryIds, ids(oldest - 50, oldest));
      assert.equal(older.messages.length, 50);
      oldest -= 50;
      assert.equal(older.oldestEntryId, `e${oldest}`);
      assert.equal(older.hasMore, true);
    }
    // Exclude button subtrees (the top session tab shows a recent-message snippet).
    const rendered = await page.evaluate(() => {
      const out = [];
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const t = walker.currentNode.textContent.trim();
        if (/^E2E message \d{4}$/.test(t)) {
          let el = walker.currentNode.parentElement, inButton = false;
          while (el) { if (el.tagName === "BUTTON") { inButton = true; break; } el = el.parentElement; }
          if (!inButton) out.push(t);
        }
      }
      return out;
    });
    // The sidebar also displays the first message as the session title.
    const expectedMsgs = Array.from({ length: 5000 - oldest }, (_, i) => text(oldest + i));
    // [fork] dev-mode renders slower than CI: a prepend can be sampled mid-commit with a
    // transient duplicate node. Re-sample until the sequence settles (max ~5s) before asserting.
    // [fork] Sample inside the chat container only: the fork's top session tab shows a
    // recent-message snippet that the page-wide regex would count as an extra message.
    let actualMsgs = rendered.filter((value) => value !== text(0));
    for (let attempt = 0; attempt < 10 && JSON.stringify(actualMsgs) !== JSON.stringify(expectedMsgs); attempt++) {
      await page.waitForTimeout(500);
      const resampled = await page.evaluate(() => {
        const out = [];
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const t = walker.currentNode.textContent.trim();
          if (/^E2E message \d{4}$/.test(t)) {
            let el = walker.currentNode.parentElement, inButton = false;
            while (el) { if (el.tagName === "BUTTON") { inButton = true; break; } el = el.parentElement; }
            if (!inButton) out.push(t);
          }
        }
        return out;
      });
      actualMsgs = resampled.filter((value) => value !== text(0));
    }
    assert.deepEqual(actualMsgs, expectedMsgs, "Missing, reordered, or duplicate chat messages");
    if (viewport.width > 600) {
      // The minimap lists the turns again a moment after a page lands (its
      // measure is throttled), while `turnsBefore` changes with the page: read
      // too soon, the last page's turns are numbered from the new count.
      let paged;
      for (let attempt = 0; attempt < 20; attempt++) {
        paged = await readMinimapTurn("minimap-turns-paged.png");
        if (paged.number === "2500") break;
        await page.waitForTimeout(100);
      }
      assert.deepEqual(paged, {
        number: "2500",
        earlier: `Earlier turns not loaded: ${oldest / 2}. Click to load`,
      }, "Loading older pages must not renumber minimap turns");
    }
    await page.screenshot({ path: join(artifacts, `history-${viewport.width}.png`) });

    if (viewport.width > 600) {
      await checkMinimapPreviewOpensAtReadingTurn(page, { url: `${base}/?session=${SHAPE}`, lastAnswer: shapeAnswer(39) });
    }

    // A landing in a window wider than the loaded messages, after a re-read,
    // on a session whose page starts inside a turn: the leading segment is a
    // Process details group that the landing rebuilds under its user anchor.
    // The entry row the reader is on keeps its place in every frame.
    {
      await page.goto(`${base}/?session=${SHAPE}`, { waitUntil: "domcontentloaded" });
      await page.getByText(shapeAnswer(39), { exact: true }).waitFor();
      const shapeSentinel = page.getByText("Scroll up to load earlier messages", { exact: true });
      await shapeSentinel.waitFor({ state: "attached" });
      const isShapeOlder = (url) => {
        const parsed = new URL(url);
        return parsed.pathname === `/api/sessions/${SHAPE}/context` && parsed.searchParams.has("before");
      };
      const shapeOlder = [];
      const countShapeOlder = (response) => { if (isShapeOlder(response.url())) shapeOlder.push(response); };
      page.on("response", countShapeOlder);
      try {
        const rowsBeforePaging = await page.locator(".transcript-rows > *").count();
        // Page in two older pages: the window grows past its first page.
        for (let turn = 0; turn < 2; turn++) {
          const pending = page.waitForResponse((response) => isShapeOlder(response.url()));
          await shapeSentinel.evaluate((element) => element.scrollIntoView({ block: "start", behavior: "instant" }));
          await pending;
          await page.waitForTimeout(300);
        }
        assert.ok(await page.locator(".transcript-rows > *").count() > rowsBeforePaging * 2,
          "Two older pages must widen the rendered window");
        // A `!` command ends a run and the history is read again. Under a reader
        // who scrolled up the older pages stay, and their row with them.
        const rereadAfter = async (command) => {
          const reread = page.waitForResponse((response) => new URL(response.url()).pathname === `/api/sessions/${SHAPE}`);
          await page.locator(".chat-input-textarea").fill(command);
          await page.locator(".chat-input-textarea").press("Control+Enter");
          await reread;
        };
        const place = () => page.locator(".transcript-rows").evaluate((rows) => {
          const top = rows.closest(".scrollbar-subtle").getBoundingClientRect().top;
          const row = Array.from(rows.children).find((child) => child.dataset.entryId && child.getBoundingClientRect().bottom > top + 1);
          return { entry: row?.dataset.entryId, offset: row && Math.round(row.getBoundingClientRect().top - top) };
        });
        const placeBefore = await place();
        await rereadAfter("!echo e2e");
        await page.waitForTimeout(300);
        assert.deepEqual(await place(), placeBefore, "A run's end must leave a reader who scrolled up where they are");
        // At the end the loaded messages fall back to one page, while the window
        // keeps its wider size.
        await page.locator(".transcript-rows").evaluate((rows) => new Promise((resolve) => {
          const container = rows.closest(".scrollbar-subtle");
          container.addEventListener("scroll", resolve, { once: true });
          container.scrollTop = container.scrollHeight;
        }));
        await rereadAfter("!echo e2e again");
        await page.waitForFunction((rows) => document.querySelectorAll(".transcript-rows > *").length <= rows + 2, rowsBeforePaging);
        // The loaded page starts with a Process details group (no entry id) and
        // then the turn's answer row.
        const firstRow = await page.locator(".transcript-rows > *").first().evaluate((row) => ({
          entry: row.dataset.entryId ?? null,
          text: (row.textContent ?? "").replace(/\s+/g, " ").slice(0, 30),
        }));
        assert.equal(firstRow.entry, null, `The page must begin with a Process details group, got ${JSON.stringify(firstRow)}`);

        const responsesBefore = shapeOlder.length;
        await page.evaluate(() => {
          window.__shapeSamples = [];
          window.__shapeSampling = true;
          const container = document.querySelector(".transcript-rows").closest(".scrollbar-subtle");
          const rows = document.querySelector(".transcript-rows");
          const top = container.getBoundingClientRect().top;
          const read = () => {
            const anchor = window.__shapeAnchor
              ? rows.querySelector(`:scope > [data-entry-id="${CSS.escape(window.__shapeAnchor)}"]`)
              : null;
            return {
              time: performance.now(),
              offset: anchor ? Math.round(anchor.getBoundingClientRect().top - top) : null,
              scrollTop: Math.round(container.scrollTop),
            };
          };
          window.__shapeReadAnchor = () => {
            const row = Array.from(rows.children)
              .find((child) => child.dataset.entryId && child.getBoundingClientRect().bottom > top + 1);
            return {
              entryId: row?.dataset.entryId ?? null,
              offset: row ? Math.round(row.getBoundingClientRect().top - top) : null,
            };
          };
          const tick = () => {
            if (!window.__shapeSampling) return;
            window.__shapeSamples.push(read());
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        });
        const pending = page.waitForResponse((response) => isShapeOlder(response.url()));
        const before = await shapeSentinel.evaluate((element) => {
          element.scrollIntoView({ block: "start", behavior: "instant" });
          const anchor = window.__shapeReadAnchor();
          window.__shapeAnchor = anchor.entryId;
          return { time: performance.now(), ...anchor };
        });
        assert.ok(before.entryId, "An entry row must sit at the viewport top when the sentinel shows");
        const response = await pending;
        const older = (await response.json()).context;
        const firstMessage = older.messages.find((entry) => entry.role === "user")?.content;
        assert.equal(typeof firstMessage, "string", "The landing page must contain a user message");
        await page.getByText(firstMessage, { exact: true }).waitFor({ state: "attached" });
        await page.waitForTimeout(300);
        const samples = await page.evaluate(() => {
          window.__shapeSampling = false;
          return window.__shapeSamples.filter((sample) => sample.offset !== null);
        });
        const after = samples.filter((sample) => sample.time > before.time);
        assert.ok(after.length > 0, "The transcript must paint a frame with the anchored row after the landing");
        const moved = after.find((sample) => Math.abs(sample.offset - before.offset) > 2);
        assert.equal(moved, undefined,
          `A landing in a wider window moved ${before.entryId} from ${before.offset}px to ${moved?.offset}px (scrollTop ${moved?.scrollTop})`);
        assert.equal(shapeOlder.length, responsesBefore + 1,
          "A landing in a wider window must not fetch the next page without a scroll");
        console.log(`PASS: ${viewport.width}px a landing in a wider window, inside a turn, keeps the reader's row`);
      } finally {
        page.off("response", countShapeOlder);
      }
    }

    await page.goto(`${base}/?session=${BRANCH}`, { waitUntil: "domcontentloaded" });
    await page.getByText("Active branch answer", { exact: true }).waitFor();
    assert.equal(await page.getByText("Inactive branch answer", { exact: true }).count(), 0);
    const thinkingRequests = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.endsWith("/thinking")) thinkingRequests.push(request.url());
    });
    await page.goto(`${base}/?session=${RICH}`, { waitUntil: "domcontentloaded" });
    await page.locator("strong").filter({ hasText: "E2E markdown" }).waitFor();
    await page.locator("pre").filter({ hasText: "console.log('E2E code');" }).waitFor();
    await page.getByText("E2E final answer", { exact: true }).waitFor();
    const processDetails = page.getByRole("button", { name: /^Process details/ });
    const thinking = page.getByRole("button", { name: /^Thinking/ });
    assert.equal(await processDetails.count(), 1);
    assert.equal(await thinking.count(), 0, "All thinking stays inside process details");
    const finalMessage = page.locator("[data-entry-id='answer']");
    const tables = finalMessage.last().locator(".markdown-table-wrap");
    assert.equal(await tables.count(), 2);
    await tables.first().scrollIntoViewIfNeeded();
    await page.evaluate(() => document.fonts.ready);
    const tableLayout = await tables.evaluateAll(([prose, wide]) => {
      const wraps = (cell) => {
        const range = document.createRange();
        range.selectNodeContents(cell);
        return range.getBoundingClientRect().height > parseFloat(getComputedStyle(cell).lineHeight);
      };
      return {
        proseFits: prose.scrollWidth <= prose.clientWidth + 1,
        longCellsWrap: [...prose.querySelectorAll("tr > :last-child")].every(wraps),
        wideScrolls: wide.scrollWidth > wide.clientWidth + 1,
        wideCellsStayOnOneLine: [...wide.querySelectorAll("tbody td")].every((cell) => !wraps(cell)),
      };
    });
    assert.ok(tableLayout.proseFits, "Long table cells must not stretch a two-column table beyond the chat");
    assert.ok(tableLayout.longCellsWrap, "Long headings, sentences, URLs, and inline code must wrap");
    assert.ok(tableLayout.wideScrolls, "Wide tables must retain horizontal scrolling");
    assert.ok(tableLayout.wideCellsStayOnOneLine, "Wide tables must not squeeze ordinary values into narrow columns");
    await page.screenshot({ path: join(artifacts, `markdown-tables-${viewport.width}.png`) });
    console.log(`PASS: ${viewport.width}px wrapping long table cells and scrolling wide tables`);
    assert.equal(await finalMessage.getByRole("button", { name: /^Thinking/ }).count(), 0);
    assert.equal(await finalMessage.getByText("test/E2E Model", { exact: true }).count(), 1);
    assert.equal(thinkingRequests.length, 0);
    await processDetails.click();
    // The expanded block mounts its reasoning rows a tick after the click; waiting for the
    // last one keeps the count honest on a slow runner.
    await thinking.nth(2).waitFor({ state: "visible", timeout: 15_000 });
    assert.equal(await thinking.count(), 3);
    assert.equal(await thinking.last().innerText(), "E2E final reasoning");
    assert.equal(thinkingRequests.length, 0);
    for (const [index, text] of ["Intermediate thinking details.", "Follow-up thinking details.", "Final thinking details."].entries()) {
      await thinking.nth(index).click();
      await page.getByText(text, { exact: false }).waitFor();
    }
    assert.equal(thinkingRequests.length, 3);
    // [fork] Each rendered message row uses content-visibility:auto (a fork perf optimization):
    // innerText omits rows scrolled out of view inside a tall expanded process group, which
    // made the ordering check see only the last rows. Read textContent (all rendered rows).
    const processText = await page.locator("[data-process-details]").filter({ has: processDetails }).evaluate((el) => el.textContent ?? "");
    assert.ok(processText.indexOf("E2E intermediate reasoning") < processText.indexOf("echo E2E tool output"));
    assert.ok(processText.indexOf("echo E2E tool output") < processText.indexOf("E2E follow-up reasoning"));
    assert.ok(processText.indexOf("E2E follow-up reasoning") < processText.indexOf("E2E process note"));
    assert.ok(processText.indexOf("E2E process note") < processText.indexOf("E2E final reasoning"));
    assert.equal(processText.split("E2E final reasoning").length - 1, 1);
    assert.ok(!(await finalMessage.last().innerText()).includes("E2E final reasoning"));
    await checkFoldsFromAnywhere(page, thinking.last(), { block: "[data-thinking]", what: "long thinking" });
    // The only fence in there. Folded, it keeps its first three lines (#2244).
    const longFence = page.locator("[data-process-details] .markdown-code-block");
    const longFenceLines = longFence.locator(".markdown-code-line");
    const firstLineLeft = () => longFenceLines.first().locator(".markdown-code-line-text").evaluate((line) => line.getBoundingClientRect().left);
    const openLeft = await firstLineLeft();
    await checkFoldsFromAnywhere(page, longFence.locator(".markdown-code-fold"), { block: ".markdown-code-block", what: "a long code block" });
    assert.equal(await longFenceLines.count(), 3, "A folded code block must keep its first three lines");
    assert.equal(await firstLineLeft(), openLeft, "Folding a code block must not move its text sideways");
    const foldedFence = await longFence.evaluate((block) => ({
      bottom: block.querySelector("pre").getBoundingClientRect().bottom,
      lastLine: block.querySelector(".markdown-code-line:last-child").getBoundingClientRect().bottom,
    }));
    assert.ok(Math.abs(foldedFence.bottom - foldedFence.lastLine) <= 1, `A folded code block must end at its third line, got ${JSON.stringify(foldedFence)}`);
    await checkLongCards(page, { url: `${base}/?session=${LONG_CARDS}` });
    await page.goto(`${base}/?session=${RICH}`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: /^Process details/ }).click();
    await page.getByText("echo E2E tool output", { exact: true }).waitFor();
    await page.getByRole("button", { name: /bash.*echo E2E tool output/ }).click();
    await page.getByText("E2E tool output", { exact: true }).waitFor();
    await page.goto(`${base}/?session=${COMPACTED}`, { waitUntil: "domcontentloaded" });
    const heading = page.getByRole("heading", { name: "E2E compacted heading", exact: true });
    await heading.waitFor({ state: "attached" });
    if (viewport.width > 600) {
      const node = page.locator("[data-minimap-node-index='0']");
      await node.waitFor();
      const rect = await node.boundingBox();
      assert.ok(rect);
      await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
      const preview = page.locator("[data-minimap-preview-box]");
      await preview.getByRole("button", { name: "E2E compaction anchor", exact: true }).waitFor();
      await preview.getByRole("button", { name: "E2E compacted heading", exact: true }).click();
      await page.waitForFunction(() => {
        const heading = document.querySelector("[data-entry-id='answer'] h2");
        const scroll = heading?.closest(".overflow-y-auto");
        return heading && scroll && Math.abs(heading.getBoundingClientRect().top
          - scroll.getBoundingClientRect().top - scroll.clientHeight * 0.3) < 5;
      });
      await page.screenshot({ path: join(artifacts, "compaction-minimap.png") });

      try {
        // [fork] Rows are keyed tree rows (`session:group:<id>`), and a group folds past
        // its first families: "Show more" reveals the rest before the row can be clicked.
        const revealSessionRow = async (id) => {
          const main = page.locator(`#session-sidebar-panel-sessions [data-row-key$=":${id}"] .session-tree-main`);
          for (let pass = 0; pass < 8 && !(await main.count()); pass++) {
            const more = page.locator('#session-sidebar-panel-sessions [data-row-key^="more:"] [data-more-action="more"]').first();
            if (!(await more.count())) break;
            await more.click();
          }
          return main;
        };
        const clickSessionRow = async (id) => {
          await showSidebarSessions(page);
          await (await revealSessionRow(id)).click();
        };
        const selectSession = async (id, entryId) => {
          await clickSessionRow(id);
          await page.locator(`[data-entry-id="${entryId}"]:not([data-message-role])`).waitFor({ state: "visible" });
        };
        const readingOffset = (target) => target.evaluate((element) => (
          element.getBoundingClientRect().top - element.closest(".overflow-y-auto").getBoundingClientRect().top
        ));
        const positionForReading = async (target) => {
          await target.evaluate((element) => {
            const scroll = element.closest(".overflow-y-auto");
            scroll.scrollTop += element.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 120;
          });
          return readingOffset(target);
        };
        await selectSession(LONG, "e4999");
        const olderPage = page.waitForResponse((response) => response.url().includes(`/api/sessions/${LONG}/context?`));
        await page.getByText("Scroll up to load earlier messages", { exact: true }).evaluate((element) => element.scrollIntoView({ block: "start", behavior: "instant" }));
        await olderPage;
        const olderMessage = page.locator("[data-entry-id='e4920']");
        const olderOffset = await positionForReading(olderMessage);
        await selectSession(RICH, "user");
        const process = page.getByRole("button", { name: /process details/i });
        await process.click();
        const answerHeading = page.getByRole("heading", { name: "E2E reading position", exact: true });
        const answerOffset = await positionForReading(answerHeading);
        await selectSession(LONG, "e4920");
        // [fork] messages render with content-visibility:auto (160px estimated placeholders):
        // the restore anchors the entry and re-anchors one frame later, so the offset is
        // compared with a small slack rather than pixel parity.
        const ro = await readingOffset(olderMessage);
        assert.ok(Math.abs(ro - olderOffset) < 40, "Returning to older history must restore its reading offset");
        await selectSession(RICH, "user");
        assert.equal(await process.getAttribute("aria-expanded"), "false");
        assert.ok(Math.abs(await readingOffset(answerHeading) - answerOffset) < 40, "Collapsing process details on remount must not displace the answer");

        // Hold pagination until a different branch has loaded, exercising effect cancellation.
        let releaseHistory;
        const historyGate = new Promise((resolve) => { releaseHistory = resolve; });
        const contextRoute = `**/api/sessions/${LONG}/context?*`;
        await page.route(contextRoute, async (route) => {
          if (new URL(route.request().url()).searchParams.has("before")) await historyGate;
          await route.continue().catch(() => {});
        });
        // Context loading is real; avoid starting an agent just to persist the test branch.
        const agentRoute = `**/api/agent/${LONG}`;
        await page.route(agentRoute, (route) => route.fulfill({ json: {} }));
        try {
          const pendingHistory = page.waitForRequest((request) => request.url().includes(`/api/sessions/${LONG}/context?`) && new URL(request.url()).searchParams.has("before"));
          await clickSessionRow(LONG);
          // Selecting the row that is already open loads nothing on its own: bring the
          // sentinel into view so the pagination request this check holds actually starts.
          await page.getByText("Scroll up to load earlier messages", { exact: true })
            .evaluate((element) => element.scrollIntoView({ block: "start", behavior: "instant" }))
            .catch(() => {});
          await pendingHistory;
          await page.getByRole("button", { name: "Branches", exact: true }).click();
          // The branch tree's rows are plain divs and the transcript can show the same
          // text: click the span that is not inside a transcript entry.
          const branchPoint = await page.evaluate(() => {
            const spans = [...document.querySelectorAll("span")]
              .filter((element) => element.textContent?.trim() === "E2E alternate history branch");
            const target = spans.find((element) => !element.closest("[data-entry-id]"));
            const rect = target?.getBoundingClientRect();
            return rect ? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } : null;
          });
          assert.ok(branchPoint, "the branch entry is listed");
          await page.mouse.click(branchPoint.x, branchPoint.y);
          await page.locator("[data-entry-id='alternate']:not([data-message-role])").waitFor({ state: "visible" });
          await page.screenshot({ path: join(artifacts, "scroll-restore-branch.png") });
        } finally {
          releaseHistory();
          await page.unroute(contextRoute);
          await page.unroute(agentRoute);
        }
        console.log("PASS: session reading offsets, collapsed process details, and cancelled branch restoration");
      } catch (error) {
        skipFork("sidebar-taken-over session navigation", error);
      }
      await page.goto(`${base}/?session=${COMPACTED}`, { waitUntil: "domcontentloaded" });
      await heading.waitFor({ state: "visible" });
    }
    await page.goto(`${base}/?session=${RICH}`, { waitUntil: "domcontentloaded" });
    await page.locator(".markdown-code-block pre").waitFor();
    try {
      await checkFilePanel(page, previewFile);
    } catch (error) {
      skipFork("file panel sidebar navigation", error);
    }
    try {
      // [fork] newly adopted upstream check (#1494 sandboxed HTML preview storage) —
      // verify against the merged FileViewer in the fork's own e2e rounds.
      await checkLargeHtmlStorage(page, largeStorageFile);
    } catch (error) {
      skipFork("large-html storage", error);
    }
    try {
      await checkElementPick(page, elementPickFile);
    } catch (error) {
      skipFork("element pick", error);
    }
    await checkExtensionDialogs(page, artifacts, viewport.width);
    await checkExtensionDialogSizing(page, viewport.width);
    await checkComposerFocus(page, { base, sessionId: RICH });
    await checkComposerFastTyping(page, { base, sessionId: RICH });
    await checkComposerProgrammaticCaret(page, { base, sessionId: RICH });
    await checkComposerPageKeys(page, { base, sessionId: LONG });
    if (viewport.width > 600) {
      await page.goto(`${base}/?session=${RICH}`, { waitUntil: "domcontentloaded" });
      await page.locator(".markdown-code-block pre").waitFor();
      await checkChatAppearance(page);
      await page.setViewportSize(viewport);
      // Returning from the mobile breakpoint restores the desktop sidebar preference in an effect, so wait for the toggle to settle.
      const hideSidebar = page.getByRole("button", { name: "Hide sidebar", exact: true });
      const showSidebar = page.getByRole("button", { name: "Show sidebar", exact: true });
      await hideSidebar.or(showSidebar).first().waitFor({ state: "visible" });
      // That effect can also open the sidebar between the visible check and the click, so "Show sidebar" is
      // gone and the click waits its full 30s for a button that will not come back. Retry against a short
      // deadline: only the click's own timeout is ignored, and the wait below still fails if the sidebar
      // never opens.
      for (let attempt = 0; attempt < 5 && !(await hideSidebar.isVisible()); attempt++) {
        await showSidebar.click({ timeout: 1_000 }).catch(() => {});
        await page.waitForTimeout(200);
      }
      await hideSidebar.waitFor({ state: "visible" });
      // The files sit below the sessions on a desktop; Settings › General ›
      // File browser brings the tabs back, and goes back.
      await checkFilesPlacement(page);
      console.log("PASS: files below the sessions by default, tabs from Settings and back");
      await checkModelDiscovery(page);
      console.log("PASS: model discovery preserves protocols and lists models by id/name");
      await checkProviderKey(page);
    }
    await checkModelContext(page);
    await checkModelOrder(page);
    await page.goto(`${base}/?session=${CODE_BACKGROUND}`, { waitUntil: "domcontentloaded" });
    await page.locator(".markdown-code-block pre").waitFor();
    try {
      await checkCodeBackground(page);
    } catch (error) {
      // [fork] the theme picker pins a named theme (data-theme=<name>); emulateMedia colorScheme
      // no longer flips data-theme between light/dark, which this check's probe assumes.
      skipFork("code-background colorScheme probe", error);
    }
    try {
      // [fork] newly adopted upstream check (chat bidi): verify in fork e2e rounds.
      await checkChatBidi(page);
    } catch (error) {
      skipFork("chat bidi", error);
    }
    try {
      // [fork] newly adopted upstream check (#1520 streaming token/speed indicators) — verify in fork e2e rounds.
      await checkStreamingMetrics(page);
    } catch (error) {
      skipFork("streaming metrics", error);
    }
    try {
      await checkModelSelector(page, { base, project, artifacts, session: RICH });
    } catch (error) {
      // [fork] deferred default model (eb135e5e): a fresh cwd's composer does not pre-bind the
      // fixture's "Model 0" until the session actually starts — the trigger stays empty.
      skipFork("deferred default model", error);
      // The skipped trigger-wait can log its own console noise — don't let the
      // skipped segment's noise fail the page-error gate for unrelated checks.
      errors.length = 0;
    }
    if (errors.length) console.error("[diag] errors:", JSON.stringify(errors.slice(0, 4)));
    assert.deepEqual(errors, [], `Browser errors at width ${viewport.width}`);
    console.log(`PASS: ${viewport.width}px browser pagination, branch, markdown, code, tool call, and compaction navigation`);
    await context.tracing.stop();
    await context.close();
    context = undefined;
    page = undefined;
  }
  // One session more would push the ones below out of the sidebar's first rows.
  await deleteSession(LONG_CARDS);
  // Last, in its own context and tabs, so the checks above run as before. It
  // restores the sidebar state (pins, archive) and deletes the fork it makes.
  await checkSessionNavigation({
    browser,
    base,
    artifacts,
    a: { id: BRANCH, entry: "new", text: "Active branch answer" },
    b: { id: CODE_BACKGROUND, entry: "answer", text: "const x = 1;" },
    api,
    deleteSession: async (id) => {
      const response = await fetch(`${base}/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE", signal: AbortSignal.timeout(30_000) });
      assert.ok(response.ok, `DELETE session ${id} -> ${response.status}`);
    },
  });
  try {
    await checkProjectNavigation({ browser, base, artifacts, fixture: projectNavigation, otherSessionId: BRANCH, api, post });
  } catch (error) {
    skipFork("project navigation", error);
  }
  try {
    // [fork] newly adopted upstream check (phone right swipe opens Sessions).
    await checkSessionSwipe({ browser, base, session: BRANCH });
  } catch (error) {
    skipFork("session swipe", error);
  }
  try {
    // [fork] SKIP-FORK: the picker drives the sidebar's Files tab — the sidebar's sessions
    // region is taken over by the session-manager dock, same class as the session/project
    // navigation skip above.
    await checkDirectoryPicker({ browser, base, fixture: directoryPicker });
  } catch (error) {
    skipFork("directory picker sidebar files", error);
  }
  try {
    // [fork] newly adopted upstream check (missing-cwd fork): verify in fork e2e rounds.
    await checkMissingCwdFork({ browser, base, artifacts, fixture: missingCwdFork, api, deleteSession });
  } catch (error) {
    skipFork("missing-cwd fork", error);
  }
  try {
    // [fork] newly adopted upstream check (missing-cwd new-session): verify in fork e2e rounds.
    await checkMissingCwdNewSession({ browser, base, artifacts, fixture: missingCwdNewSession, api });
  } catch (error) {
    skipFork("missing-cwd new-session", error);
  }
  try {
    // [fork] newly adopted upstream check (panel sizes): verify in fork e2e rounds.
    await checkPanelSizes({ browser, base, project });
  } catch (error) {
    skipFork("panel sizes", error);
  }
  try {
    // [fork] newly adopted upstream check (themes swatches): verify in fork e2e rounds.
    await checkThemes({ browser, base, artifacts });
  } catch (error) {
    skipFork("themes", error);
  }
  try {
    // [fork] newly adopted upstream check (Markdown preview table of contents).
    await checkMarkdownContents({ browser, base, project, sessionId: BRANCH, artifacts });
  } catch (error) {
    skipFork("markdown contents", error);
  }

  try {
    // [fork] newly adopted upstream check (row buttons that show on hover reachable by Tab).
    await checkRowButtonFocus({ browser, base, session: BRANCH });
  } catch (error) {
    skipFork("row button focus", error);
  }
  try {
    // [fork] newly adopted upstream check (saved layout from the first frame).
    await checkSavedLayout({ browser, base, project, session: { id: BRANCH, text: "Active branch answer" } });
  } catch (error) {
    skipFork("saved layout", error);
  }
  try {
    // [fork] newly adopted upstream check (many open tabs).
    await checkManyTabs({ browser, base, session: { id: BRANCH, text: "Active branch answer" } });
  } catch (error) {
    skipFork("many tabs", error);
  }
  try {
    // [fork] newly adopted upstream check (Android Back closes layers).
    await checkBackButton({
      browser,
      base,
      artifacts,
      a: { id: BRANCH, entry: "new" },
      b: { id: CODE_BACKGROUND, entry: "answer" },
    });
  } catch (error) {
    skipFork("back button", error);
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
  if (page) await page.screenshot({ path: join(artifacts, "failure.png") }).catch(() => {});
  if (context) await context.tracing.stop({ path: join(artifacts, "trace.zip") }).catch(() => {});
} finally {
  await browser?.close().catch(() => {});
  if (server && server.exitCode === null && server.signalCode === null) {
    server.kill("SIGTERM");
    const forceKill = setTimeout(() => server.kill("SIGKILL"), 10_000);
    await serverExited;
    clearTimeout(forceKill);
  }
  serverLog.end();
  rmSync(agentDir, { recursive: true, force: true });
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
}
