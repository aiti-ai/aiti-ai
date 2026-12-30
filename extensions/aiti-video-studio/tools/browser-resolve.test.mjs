/**
 * browser-resolve.test — pure JS browser resolvers for Video Studio runners and
 * the ppt-deck toolkit (kept in sync; shared logic is tested in
 * extensions/_shared/browser-env.test.mjs).
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as vs from "../runner/browser.mjs";
import * as ppt from "../../../skills/ppt-deck/scripts/browser.mjs";

const MODULES = [
  ["video-studio", vs],
  ["ppt-deck", ppt],
];

test("systemBrowserCandidates prefers Edge then Chrome/Chromium on every platform", () => {
  for (const [name, mod] of MODULES) {
    const win = mod.systemBrowserCandidates({
      platform: "win32",
      env: { "ProgramFiles(x86)": "C:\\PFX", ProgramFiles: "C:\\PF", LOCALAPPDATA: "C:\\LAD" },
    });
    assert.ok(win[0].includes("Microsoft") && win[0].includes("msedge.exe"), `${name}: Edge first on win32 (${win[0]})`);
    assert.ok(win.some((p) => p.includes("Google") && p.includes("chrome.exe")), `${name}: Chrome candidates expected`);

    const mac = mod.systemBrowserCandidates({ platform: "darwin", env: {}, home: "/Users/u" });
    assert.ok(mac[0].includes("Microsoft Edge.app"), `${name}: Edge first on macOS`);
    assert.ok(mac.some((p) => p.includes("Google Chrome.app")), `${name}: Chrome app expected`);

    const linux = mod.systemBrowserCandidates({ platform: "linux", env: { PATH: "/opt/custom/bin:/usr/local/bin" } });
    const edgeIdx = linux.findIndex((p) => p.endsWith("microsoft-edge"));
    const chromeIdx = linux.findIndex((p) => p.endsWith("google-chrome"));
    const chromiumIdx = linux.findIndex((p) => p.endsWith("chromium"));
    assert.ok(edgeIdx >= 0 && chromeIdx > edgeIdx && chromiumIdx > chromeIdx, `${name}: Linux order must be Edge, Chrome, Chromium`);
    assert.ok(linux.includes("/opt/custom/bin/microsoft-edge"), `${name}: PATH entries are scanned`);
  }
});

test("resolveSystemBrowser honours token filters and candidate order", () => {
  for (const [name, mod] of MODULES) {
    const existsBoth = (p) => p.endsWith("/usr/bin/microsoft-edge") || p.endsWith("/usr/bin/google-chrome");
    assert.equal(mod.resolveSystemBrowser({ token: "auto", env: { PATH: "/bin" }, exists: existsBoth })?.source, "msedge", `${name}: auto prefers Edge`);
    assert.equal(mod.resolveSystemBrowser({ token: "chrome", env: { PATH: "/bin" }, exists: existsBoth })?.source, "chrome", `${name}: chrome token filters to Chrome`);
    assert.equal(mod.resolveSystemBrowser({ token: "msedge", env: { PATH: "/bin" }, exists: existsBoth })?.path, "/usr/bin/microsoft-edge");
    assert.equal(mod.resolveSystemBrowser({ token: "msedge", env: { PATH: "/bin" }, exists: (p) => p.endsWith("/usr/bin/google-chrome") }), null, `${name}: missing msedge returns null`);
  }
});

test("resolveBrowserExecutable: auto, env token/executable, bundled, Firefox fallback and missing guidance", () => {
  for (const [name, mod] of MODULES) {
    const bundled = "/opt/pw-chromium";
    const edgeOnly = (p) => p === "/usr/bin/microsoft-edge";
    const bundledOnly = (p) => p === bundled;
    const fakeChromium = { executablePath: () => bundled };

    const auto = mod.resolveBrowserExecutable({
      chromium: fakeChromium, env: { PATH: "/bin" }, exists: edgeOnly,
    });
    assert.equal(auto.executablePath, "/usr/bin/microsoft-edge", `${name}: auto picks system Edge`);
    assert.equal(auto.source, "msedge");

    const envToken = mod.resolveBrowserExecutable({
      chromium: fakeChromium, env: { PATH: "/bin", AITI_BROWSER: "chrome" },
      exists: (p) => p === "/usr/bin/google-chrome",
    });
    assert.equal(envToken.executablePath, "/usr/bin/google-chrome", `${name}: AITI_BROWSER=chrome honoured`);

    const envExe = mod.resolveBrowserExecutable({
      chromium: fakeChromium, env: { PATH: "/bin", AITI_BROWSER_EXECUTABLE: "/custom/chrome" },
      exists: (p) => p === "/custom/chrome",
    });
    assert.equal(envExe.executablePath, "/custom/chrome", `${name}: AITI_BROWSER_EXECUTABLE honoured`);
    assert.equal(envExe.source, "env");

    const bundledPick = mod.resolveBrowserExecutable({
      chromium: fakeChromium, env: { PATH: "/bin" }, exists: bundledOnly,
    });
    assert.equal(bundledPick.executablePath, bundled, `${name}: bundled Chromium fallback`);
    assert.equal(bundledPick.source, "playwright");

    const firefox = mod.resolveBrowserExecutable({
      chromium: fakeChromium, env: { PATH: "/bin" }, choice: "firefox", exists: edgeOnly,
    });
    assert.equal(firefox.executablePath, "/usr/bin/microsoft-edge", `${name}: Firefox choice falls back to auto Chromium`);
    assert.match(firefox.warning || "", /firefox is not supported/i);

    const missingMsEdge = mod.resolveBrowserExecutable({
      chromium: fakeChromium, env: { PATH: "/bin" }, choice: "msedge", exists: bundledOnly,
    });
    assert.equal(missingMsEdge.executablePath, bundled, `${name}: missing Edge falls back to auto Chromium`);
    assert.match(missingMsEdge.warning || "", /msedge browser is not installed/);

    assert.throws(
      () => mod.resolveBrowserExecutable({
        chromium: { executablePath: () => "/missing" }, env: { PATH: "/bin" }, exists: () => false,
      }),
      /session environment picker/,
      `${name}: no browser gives actionable guidance`,
    );
  }
});

test("browserHeadlessFromEnv: AITI_BROWSER_HEADLESS convention (default headless)", () => {
  for (const [name, mod] of MODULES) {
    assert.equal(typeof mod.browserHeadlessFromEnv, "function", `${name}: browserHeadlessFromEnv exported`);
    assert.equal(mod.browserHeadlessFromEnv({}), true, `${name}: default headless`);
    assert.equal(mod.browserHeadlessFromEnv({ AITI_BROWSER_HEADLESS: "1" }), true);
    assert.equal(mod.browserHeadlessFromEnv({ AITI_BROWSER_HEADLESS: "true" }), true);
    assert.equal(mod.browserHeadlessFromEnv({ AITI_BROWSER_HEADLESS: "0" }), false);
    assert.equal(mod.browserHeadlessFromEnv({ AITI_BROWSER_HEADLESS: "false" }), false);
    assert.equal(mod.browserHeadlessFromEnv({ AITI_BROWSER_HEADLESS: "headed" }), false);
    assert.equal(mod.browserHeadlessFromEnv({ AITI_BROWSER_HEADLESS: "junk" }, false), false);
  }
});
