/**
 * browser-env tests — settings storage, choice tokens, env mapping and
 * Chromium-only resolution / fallback rules.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addCustomBrowser,
  effectiveBrowserChoiceForSessionId,
  findPlaywrightCachedExecutable,
  playwrightCachedExecutableFor,
  findSessionBrowserBinding,
  relocateSessionBrowserBinding,
  browserEnvForChoice,
  detectSystemBrowsers,
  effectiveBrowserChoice,
  effectiveBrowserHeaded,
  envHeadedFromEnv,
  findSessionBrowserEntry,
  readBrowserSettings,
  chromeDevtoolsMcpArgs,
  removeCustomBrowser,
  resolveChromiumBrowser,
  setGlobalBrowser,
  setGlobalHeaded,
  setSessionBrowser,
  setSessionHeaded,
  systemBrowserCandidates,
  updateCustomBrowser,
} from "./browser-env.ts";

function tmpDir() {
  return mkdtempSync(join(tmpdir(), "browser-env-"));
}

test("settings: default auto, global default, per-session override + priority", async () => {
  const dir = tmpDir();
  try {
    const fresh = readBrowserSettings(dir);
    assert.equal(fresh.default, "auto");
    assert.deepEqual(fresh.sessions, {});
    await setGlobalBrowser(dir, "msedge");
    assert.equal(readBrowserSettings(dir).default, "msedge");
    await setSessionBrowser(dir, "s1", "chrome");
    let s = readBrowserSettings(dir);
    assert.deepEqual(effectiveBrowserChoice(s, "s1"), { choice: "chrome", source: "session" });
    assert.deepEqual(effectiveBrowserChoice(s, "other"), { choice: "msedge", source: "global" });
    await setSessionBrowser(dir, "s1", "default");
    s = readBrowserSettings(dir);
    assert.equal(s.sessions.s1, undefined);
    assert.deepEqual(effectiveBrowserChoice(s, "s1"), { choice: "msedge", source: "global" });
    await assert.rejects(() => setGlobalBrowser(dir, "netscape"), /browser must be/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("settings: corrupt file is set aside on write; custom browser add/remove cleans references", async () => {
  const dir = tmpDir();
  try {
    const file = join(dir, "pi-web-browser.json");
    writeFileSync(file, "{broken");
    await setGlobalBrowser(dir, "auto");
    const names = readdirSync(dir);
    assert.ok(names.some((n) => n.startsWith("pi-web-browser.json.corrupt-")), "corrupt backup expected");
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).default, "auto");

    const exe = join(dir, "my-chrome");
    writeFileSync(exe, "#!/bin/sh\n");
    chmodSync(exe, 0o755);
    const { entry } = await addCustomBrowser(dir, { label: "My Chromium", path: exe, family: "auto" });
    assert.equal(entry.family, "chromium");
    const choice = `custom:${entry.id}`;
    await setGlobalBrowser(dir, choice);
    await setSessionBrowser(dir, "s2", choice);
    assert.equal(readBrowserSettings(dir).default, choice);
    await removeCustomBrowser(dir, entry.id);
    const after = readBrowserSettings(dir);
    assert.equal(after.default, "auto", "dangling global custom ref resets to auto");
    assert.equal(after.sessions.s2, undefined, "dangling session custom ref removed");
    assert.equal(after.custom.length, 0);
    await assert.rejects(() => addCustomBrowser(dir, { path: "relative/path/chrome", family: "chromium" }), /absolute/);
    await assert.rejects(() => addCustomBrowser(dir, { path: join(dir, "missing"), family: "chromium" }), /does not exist/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("system browser detection: Edge before Chrome before Chromium across platforms", () => {
  const win = systemBrowserCandidates({ platform: "win32", env: { "ProgramFiles(x86)": "C:\\PFX", ProgramFiles: "C:\\PF", LOCALAPPDATA: "C:\\LAD" } });
  assert.ok(win[0].includes("Microsoft") && win[0].endsWith("msedge.exe"));
  assert.ok(win.some((p) => p.includes("Google") && p.endsWith("chrome.exe")));
  const mac = systemBrowserCandidates({ platform: "darwin", env: {}, home: "/Users/u" });
  assert.ok(mac[0].includes("Microsoft Edge.app"));
  const linux = systemBrowserCandidates({ platform: "linux", env: { PATH: "/opt/custom/bin" } });
  assert.ok(linux.includes("/opt/custom/bin/microsoft-edge"));
  const detected = detectSystemBrowsers({
    platform: "linux",
    env: { PATH: "/bin" },
    exists: (p) => p.endsWith("/usr/bin/microsoft-edge") || p.endsWith("/usr/bin/google-chrome"),
  });
  assert.deepEqual(detected.map((b) => b.kind), ["msedge", "chrome"]);
});

test("browserEnvForChoice: mapping table, auto env overrides, delete semantics", () => {
  const dir = tmpDir();
  try {
    const exe = join(dir, "chrome");
    writeFileSync(exe, "");
    const settings = {
      version: 1,
      default: "auto",
      custom: [
        { id: "c1", label: "My Chromium", path: exe, family: "chromium", addedAt: "2026-01-01T00:00:00.000Z" },
        { id: "c2", label: "My Firefox", path: exe, family: "firefox", addedAt: "2026-01-01T00:00:00.000Z" },
      ],
      sessions: {},
    };
    const envOf = (choice, opts = {}) => browserEnvForChoice(choice, settings, { env: {}, platform: "linux", exists: () => false, ...opts }).env;

    assert.deepEqual(envOf("msedge"), {
      AITI_BROWSER: "msedge", AITI_BROWSER_EXECUTABLE: "",
      PLAYWRIGHT_MCP_BROWSER: "msedge", PLAYWRIGHT_MCP_EXECUTABLE_PATH: "",
      AITI_BROWSER_HEADLESS: "1", PLAYWRIGHT_MCP_HEADLESS: "true",
    });
    assert.equal(envOf("chrome").PLAYWRIGHT_MCP_BROWSER, "chrome");
    assert.equal(envOf("chromium").AITI_BROWSER, "chromium");
    assert.equal(envOf("chromium").PLAYWRIGHT_MCP_BROWSER, "");
    assert.equal(envOf("firefox").AITI_BROWSER, "firefox");
    assert.equal(envOf("firefox").PLAYWRIGHT_MCP_BROWSER, "firefox");
    assert.deepEqual(envOf("custom:c1"), {
      AITI_BROWSER: "", AITI_BROWSER_EXECUTABLE: exe,
      PLAYWRIGHT_MCP_BROWSER: "", PLAYWRIGHT_MCP_EXECUTABLE_PATH: exe,
      AITI_BROWSER_HEADLESS: "1", PLAYWRIGHT_MCP_HEADLESS: "true",
    });
    assert.equal(envOf("custom:c2").AITI_BROWSER, "firefox");
    assert.equal(envOf("custom:c2").PLAYWRIGHT_MCP_BROWSER, "firefox");
    assert.equal(envOf("custom:c2").PLAYWRIGHT_MCP_EXECUTABLE_PATH, exe);
    // default session value follows global default
    assert.equal(envOf("default").AITI_BROWSER, "");
    assert.equal(envOf("msedge", { headedOverride: true }).AITI_BROWSER_HEADLESS, "0");
    assert.equal(envOf("msedge", { headedOverride: false }).PLAYWRIGHT_MCP_HEADLESS, "true");

    // auto + startup env override preserved
    assert.deepEqual(envOf("auto", { env: { AITI_BROWSER_EXECUTABLE: "/opt/chrome" } }), {
      AITI_BROWSER: "", AITI_BROWSER_EXECUTABLE: "/opt/chrome",
      PLAYWRIGHT_MCP_BROWSER: "", PLAYWRIGHT_MCP_EXECUTABLE_PATH: "/opt/chrome",
      AITI_BROWSER_HEADLESS: "1", PLAYWRIGHT_MCP_HEADLESS: "true",
    });
    // auto + system Edge detected -> MCP channel msedge
    const autoEdge = browserEnvForChoice("auto", settings, {
      env: {}, platform: "linux",
      exists: (p) => p.endsWith("/usr/bin/microsoft-edge"),
    });
    assert.equal(autoEdge.env.PLAYWRIGHT_MCP_BROWSER, "msedge");
    assert.equal(autoEdge.env.AITI_BROWSER_EXECUTABLE, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveChromiumBrowser: auto/system, bundled fallback, Firefox fallback + missing guidance", () => {
  const dir = tmpDir();
  try {
    const bundled = join(dir, "pw-chrome");
    writeFileSync(bundled, "");
    const sys = (p) => p.endsWith("/usr/bin/microsoft-edge");
    const auto = resolveChromiumBrowser({
      choice: "auto", settings: { version: 1, default: "auto", custom: [], sessions: [] },
      env: { PATH: "/bin" }, platform: "linux", exists: sys, bundledChromiumPath: bundled,
    });
    assert.equal(auto.executablePath, "/usr/bin/microsoft-edge");
    assert.equal(auto.source, "msedge");

    const ff = resolveChromiumBrowser({
      choice: "firefox", settings: { version: 1, default: "auto", custom: [], sessions: {} },
      env: { PATH: "/bin" }, platform: "linux", exists: sys, bundledChromiumPath: bundled,
    });
    assert.equal(ff.executablePath, "/usr/bin/microsoft-edge");
    assert.match(ff.warning || "", /Firefox is not supported/);

    const missingChrome = resolveChromiumBrowser({
      choice: "chrome", settings: { version: 1, default: "auto", custom: [], sessions: {} },
      env: { PATH: "/bin" }, platform: "linux", exists: sys, bundledChromiumPath: bundled,
    });
    assert.equal(missingChrome.executablePath, "/usr/bin/microsoft-edge");
    assert.match(missingChrome.warning || "", /chrome browser is not installed/);

    const bundledOnly = resolveChromiumBrowser({
      choice: "chromium", settings: { version: 1, default: "auto", custom: [], sessions: {} },
      env: { PATH: "/bin" }, platform: "linux", exists: (p) => p === bundled, bundledChromiumPath: bundled,
    });
    assert.equal(bundledOnly.executablePath, bundled);
    assert.equal(bundledOnly.source, "playwright");

    const noCustom = resolveChromiumBrowser({
      choice: "custom:gone", settings: { version: 1, default: "auto", custom: [], sessions: {} },
      env: { PATH: "/bin" }, platform: "linux", exists: (p) => p === bundled, bundledChromiumPath: bundled,
    });
    assert.equal(noCustom.executablePath, bundled);
    assert.match(noCustom.warning || "", /no longer exists/);

    assert.throws(
      () => resolveChromiumBrowser({
        choice: "auto", settings: { version: 1, default: "auto", custom: [], sessions: {} },
        env: { PATH: "/bin" }, platform: "linux", exists: () => false, bundledChromiumPath: null,
      }),
      /Open the session environment picker/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session binding lookup accepts composite/native aliases and relocates provisional keys", async () => {
  const dir = tmpDir();
  try {
    await setSessionBrowser(dir, "claude:abc-123", "chrome");
    let s = readBrowserSettings(dir);
    assert.equal(findSessionBrowserBinding(s, "abc-123")?.key, "claude:abc-123");
    assert.equal(findSessionBrowserBinding(s, "claude:abc-123")?.browser, "chrome");
    assert.deepEqual(effectiveBrowserChoiceForSessionId(s, "abc-123"), { choice: "chrome", source: "session" });
    assert.equal(findSessionBrowserBinding(s, "other"), null);

    // provisional composite key -> real composite key (after session_backend_ready)
    await setSessionBrowser(dir, "claude:new-1-2", "msedge");
    const moved = await relocateSessionBrowserBinding(dir, ["claude:new-1-2"], "claude:real-456");
    assert.equal(moved, true);
    s = readBrowserSettings(dir);
    assert.equal(s.sessions["claude:new-1-2"], undefined);
    assert.equal(s.sessions["claude:real-456"]?.browser, "msedge");
    // target already bound -> leave both untouched
    await setSessionBrowser(dir, "claude:new-3", "firefox");
    const skipped = await relocateSessionBrowserBinding(dir, ["claude:new-3"], "claude:real-456");
    assert.equal(skipped, false);
    s = readBrowserSettings(dir);
    assert.equal(s.sessions["claude:new-3"]?.browser, "firefox");
    assert.equal(s.sessions["claude:real-456"]?.browser, "msedge");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Playwright cached executable lookup + MCP env mapping for chromium/firefox", () => {
  const cache = tmpDir();
  try {
    const mkp = (rel) => { const full = join(cache, rel); mkdirSync(join(full, ".."), { recursive: true }); return full; };
    const chromeExe = mkp("chromium-1243/chrome-linux64/chrome");
    const firefoxExe = mkp("firefox-1543/firefox/firefox");
    writeFileSync(chromeExe, ""); writeFileSync(firefoxExe, "");
    const env = { PLAYWRIGHT_BROWSERS_PATH: cache };
    assert.equal(findPlaywrightCachedExecutable("chromium", { env, platform: "linux" }), chromeExe);
    assert.equal(findPlaywrightCachedExecutable("firefox", { env, platform: "linux" }), firefoxExe);
    const settings = { version: 1, default: "auto", custom: [], sessions: {} };
    const chromiumEnv = browserEnvForChoice("chromium", settings, { env, platform: "linux", exists: existsSync }).env;
    assert.equal(chromiumEnv.AITI_BROWSER, "chromium");
    assert.equal(chromiumEnv.PLAYWRIGHT_MCP_EXECUTABLE_PATH, chromeExe);
    const firefoxEnv = browserEnvForChoice("firefox", settings, { env, platform: "linux", exists: existsSync }).env;
    assert.equal(firefoxEnv.AITI_BROWSER, "firefox");
    assert.equal(firefoxEnv.PLAYWRIGHT_MCP_BROWSER, "firefox");
    assert.equal(firefoxEnv.PLAYWRIGHT_MCP_EXECUTABLE_PATH, "", "Firefox must use MCP's own matched revision");
    const autoEnv = browserEnvForChoice("auto", settings, { env, platform: "linux", exists: (p) => p === chromeExe }).env;
    assert.equal(autoEnv.PLAYWRIGHT_MCP_BROWSER, "");
    assert.equal(autoEnv.PLAYWRIGHT_MCP_EXECUTABLE_PATH, chromeExe);
  } finally { rmSync(cache, { recursive: true, force: true }); }
});

test("chromeDevtoolsMcpArgs: auto/system/chromium/custom executables, firefox none, headed/headless", () => {
  const settings = { version: 1, default: "auto", custom: [], sessions: {} };
  // auto → system browser from PATH (Edge wins over Chrome), headless by default.
  const autoArgs = chromeDevtoolsMcpArgs("default", settings, {
    platform: "linux",
    env: { PATH: "/opt/bin" },
    exists: (p) => p === "/opt/bin/google-chrome" || p === "/opt/bin/microsoft-edge",
  }).args;
  assert.deepEqual(autoArgs, ["--headless", "--executablePath", "/opt/bin/microsoft-edge"]);
  // Explicit headed override drops --headless; uninstalled explicit browser injects no executable.
  const headedArgs = chromeDevtoolsMcpArgs("msedge", settings, {
    platform: "linux", env: { PATH: "/opt/bin" }, exists: () => false, headedOverride: true,
  }).args;
  assert.deepEqual(headedArgs, []);
  // Chromium → Playwright-cached executable.
  const cache = tmpDir();
  try {
    const chromeExe = join(cache, "chromium-1243/chrome-linux64/chrome");
    mkdirSync(join(chromeExe, ".."), { recursive: true });
    writeFileSync(chromeExe, "");
    const chromiumArgs = chromeDevtoolsMcpArgs("chromium", settings, {
      platform: "linux", env: { PLAYWRIGHT_BROWSERS_PATH: cache }, exists: existsSync,
    }).args;
    assert.deepEqual(chromiumArgs, ["--headless", "--executablePath", chromeExe]);
  } finally { rmSync(cache, { recursive: true, force: true }); }
  // Firefox: chrome-only server — headless only, no executable.
  const firefoxArgs = chromeDevtoolsMcpArgs("firefox", settings, { platform: "linux", env: {}, exists: () => false }).args;
  assert.deepEqual(firefoxArgs, ["--headless"]);
  // Custom chromium-family entry → its own path; startup env override is the last layer.
  const withCustom = {
    version: 1, default: "auto",
    custom: [{ id: "c1", label: "My Chrome", path: "/opt/custom/chrome", family: "chromium" }],
    sessions: {},
  };
  const customArgs = chromeDevtoolsMcpArgs("custom:c1", withCustom, { platform: "linux", env: {}, exists: () => false }).args;
  assert.deepEqual(customArgs, ["--headless", "--executablePath", "/opt/custom/chrome"]);
  const startupArgs = chromeDevtoolsMcpArgs("custom:c1", withCustom, {
    platform: "linux", env: { AITI_BROWSER_EXECUTABLE: "/startup/exe" }, exists: () => false,
  }).args;
  assert.deepEqual(startupArgs, ["--headless", "--executablePath", "/startup/exe"]);
});

test("custom browser entries keep and update user-editable version/family", async () => {
  const dir = tmpDir();
  try {
    const exe = join(dir, "custom-browser");
    writeFileSync(exe, "#!/bin/sh\necho 'Google Chrome 121.0.1.0'\n");
    chmodSync(exe, 0o755);
    const added = await addCustomBrowser(dir, { path: exe, family: "chromium", version: "121.0.1.0", label: "My Chrome" });
    assert.equal(added.entry.version, "121.0.1.0");
    assert.equal(added.entry.label, "My Chrome");
    const updated = await updateCustomBrowser(dir, added.entry.id, { label: "Edited", family: "firefox", version: "162.0" });
    assert.equal(updated.entry.label, "Edited");
    assert.equal(updated.entry.family, "firefox");
    assert.equal(updated.entry.version, "162.0");
    assert.equal(readBrowserSettings(dir).custom[0].version, "162.0");
    const cleared = await updateCustomBrowser(dir, added.entry.id, { version: "" });
    assert.equal(cleared.entry.version, undefined);
    assert.equal("version" in readBrowserSettings(dir).custom[0], false);
    await assert.rejects(() => updateCustomBrowser(dir, "c-missing", { label: "x" }), /unknown custom browser/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("system detection lists extra browsers while auto chromium ignores them", () => {
  const os = {
    platform: "linux",
    env: { PATH: "/usr/bin" },
    home: "/home/u",
    exists: (p) => [
      "/usr/bin/brave-browser",
      "/usr/bin/firefox",
      "/usr/bin/microsoft-edge",
    ].includes(p),
  };
  const detected = detectSystemBrowsers(os);
  assert.deepEqual(detected.map((b) => b.kind), ["msedge", "brave", "firefox"]);
  assert.equal(detected.find((b) => b.kind === "firefox").family, "firefox");
  assert.equal(detected.find((b) => b.kind === "brave").family, "chromium");
  // auto chromium resolution stays on Edge instead of jumping to Brave
  const resolved = resolveChromiumBrowser({ choice: "auto", settings: { version: 1, default: "auto", custom: [], sessions: {} }, bundledChromiumPath: null, env: os.env, platform: "linux", exists: os.exists });
  assert.equal(resolved.source, "msedge");
  assert.equal(resolved.executablePath, "/usr/bin/microsoft-edge");
});

test("playwrightCachedExecutableFor resolves an exact revision", () => {
  const dir = tmpDir();
  const cache = join(dir, "ms-playwright");
  try {
    const oldExe = join(cache, "chromium-1228", "chrome-linux64", "chrome");
    const newExe = join(cache, "chromium-1243", "chrome-linux64", "chrome");
    mkdirSync(join(cache, "chromium-1228", "chrome-linux64"), { recursive: true });
    mkdirSync(join(cache, "chromium-1243", "chrome-linux64"), { recursive: true });
    writeFileSync(oldExe, "");
    writeFileSync(newExe, "");
    const opts = { platform: "linux", env: { PLAYWRIGHT_BROWSERS_PATH: cache } };
    assert.equal(playwrightCachedExecutableFor("chromium", "1228", opts), oldExe);
    assert.equal(playwrightCachedExecutableFor("chromium", "1243", opts), newExe);
    assert.equal(playwrightCachedExecutableFor("chromium", "9999", opts), null);
    assert.equal(findPlaywrightCachedExecutable("chromium", opts), newExe);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("headed toggle: default headless, env override, global + session precedence, delete semantics", async () => {
  const dir = tmpDir();
  try {
    const settings = readBrowserSettings(dir);
    assert.deepEqual(effectiveBrowserHeaded(settings, null, { env: {} }), { headed: false, source: "default" });
    assert.equal(envHeadedFromEnv({ AITI_BROWSER_HEADLESS: "0" }), true);
    assert.equal(envHeadedFromEnv({ AITI_BROWSER_HEADLESS: "false" }), true);
    assert.equal(envHeadedFromEnv({ PLAYWRIGHT_MCP_HEADLESS: "false" }), true);
    assert.equal(envHeadedFromEnv({ AITI_BROWSER_HEADLESS: "1" }), false);
    assert.equal(envHeadedFromEnv({ PLAYWRIGHT_MCP_HEADLESS: "true" }), false);
    assert.equal(envHeadedFromEnv({}), null);

    // Env override applies while no explicit global preference exists.
    assert.equal(browserEnvForChoice("auto", settings, { env: { AITI_BROWSER_HEADLESS: "0" }, platform: "linux", exists: () => false }).env.AITI_BROWSER_HEADLESS, "0");
    assert.equal(browserEnvForChoice("auto", settings, { env: { PLAYWRIGHT_MCP_HEADLESS: "false" }, platform: "linux", exists: () => false }).env.PLAYWRIGHT_MCP_HEADLESS, "false");

    // Explicit global preference beats startup env.
    await setGlobalHeaded(dir, true);
    let s = readBrowserSettings(dir);
    assert.equal(s.headed, true);
    assert.deepEqual(effectiveBrowserHeaded(s, null, { env: { AITI_BROWSER_HEADLESS: "1" } }), { headed: true, source: "global" });
    const globalEnv = browserEnvForChoice("msedge", s, { env: { AITI_BROWSER_HEADLESS: "1" }, platform: "linux", exists: () => false }).env;
    assert.equal(globalEnv.AITI_BROWSER_HEADLESS, "0");
    assert.equal(globalEnv.PLAYWRIGHT_MCP_HEADLESS, "false");

    // Session headed override wins and preserves the session browser choice.
    await setSessionBrowser(dir, "s1", "chrome");
    await setSessionHeaded(dir, "s1", false);
    s = readBrowserSettings(dir);
    assert.equal(s.sessions.s1.browser, "chrome");
    assert.equal(s.sessions.s1.headed, false);
    assert.deepEqual(effectiveBrowserHeaded(s, "s1", { env: {} }), { headed: false, source: "session" });
    assert.equal(browserEnvForChoice("default", s, { env: {}, sessionId: "s1", platform: "linux", exists: () => false }).env.PLAYWRIGHT_MCP_HEADLESS, "true");

    // Clearing session headed keeps browser; clearing browser keeps headed.
    await setSessionHeaded(dir, "s1", null);
    s = readBrowserSettings(dir);
    assert.equal(s.sessions.s1.browser, "chrome");
    assert.equal("headed" in s.sessions.s1, false);
    await setSessionHeaded(dir, "s1", true);
    await setSessionBrowser(dir, "s1", "default");
    s = readBrowserSettings(dir);
    assert.equal("browser" in s.sessions.s1, false);
    assert.equal(s.sessions.s1.headed, true);
    assert.equal(findSessionBrowserBinding(s, "s1"), null);
    assert.equal(findSessionBrowserEntry(s, "s1")?.headed, true);
    await setSessionHeaded(dir, "s1", null);
    assert.equal(readBrowserSettings(dir).sessions.s1, undefined);

    // Alias lookup + relocation preserve the headed flag.
    await setSessionHeaded(dir, "claude:abc-9", true);
    s = readBrowserSettings(dir);
    assert.equal(findSessionBrowserEntry(s, "abc-9")?.headed, true);
    await relocateSessionBrowserBinding(dir, ["claude:abc-9"], "claude:real-9");
    s = readBrowserSettings(dir);
    assert.equal(s.sessions["claude:abc-9"], undefined);
    assert.equal(s.sessions["claude:real-9"].headed, true);

    // Clearing global headed falls back to env/default.
    await setGlobalHeaded(dir, null);
    assert.equal("headed" in readBrowserSettings(dir), false);
    await assert.rejects(() => setGlobalHeaded(dir, "maybe"), /headed must be/);
    await assert.rejects(() => setSessionHeaded(dir, "s2", 123), /headed must be/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
