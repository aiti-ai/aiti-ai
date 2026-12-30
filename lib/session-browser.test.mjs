import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const sb = await jiti.import("./session-browser.ts");
const req = await jiti.import("./session-browser-request.ts");

test("session browser binding: default -> global, set/clear, env mapping", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-session-browser-"));
  try {
    assert.equal(sb.sessionBrowserValue(dir, "s1"), "default");
    await sb.setSessionBrowserValue(dir, "s1", "msedge");
    assert.equal(sb.sessionBrowserValue(dir, "s1"), "msedge");
    const env = sb.sessionBrowserEnvironment(dir, "s1", { PATH: "/bin" });
    assert.equal(env.AITI_BROWSER, "msedge");
    assert.equal(env.PLAYWRIGHT_MCP_BROWSER, "msedge");
    assert.equal(env.AITI_BROWSER_HEADLESS, "1");
    assert.equal(env.PLAYWRIGHT_MCP_HEADLESS, "true");
    await sb.setSessionHeadedValue(dir, "s1", true);
    const headedEnv = sb.sessionBrowserEnvironment(dir, "s1", { PATH: "/bin" });
    assert.equal(headedEnv.AITI_BROWSER_HEADLESS, "0");
    assert.equal(headedEnv.PLAYWRIGHT_MCP_HEADLESS, "false");
    assert.equal(sb.sessionBrowserValue(dir, "s1"), "msedge", "headed override preserves browser binding");
    assert.equal(sb.sessionHeadedValue(dir, "s1"), true);
    const explicitHeaded = sb.explicitSessionBrowserEnvironment(dir, "s1", { PATH: "/bin" });
    assert.equal(explicitHeaded?.AITI_BROWSER_HEADLESS, "0");
    await sb.setSessionHeadedValue(dir, "s1", null);
    assert.equal(sb.sessionHeadedValue(dir, "s1"), null);
    assert.equal(sb.sessionBrowserValue(dir, "s1"), "msedge");
    await sb.setSessionBrowserValue(dir, "s1", "default");
    assert.equal(sb.sessionBrowserValue(dir, "s1"), "default");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("global browser setting + custom entry validation and cleanup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-session-browser-global-"));
  try {
    await sb.setGlobalBrowserValue(dir, "firefox");
    assert.equal(sb.currentGlobalBrowserChoice(dir), "firefox");
    await sb.setGlobalHeadedValue(dir, true);
    assert.equal(sb.globalHeadedInfo(dir, {}).headed, true);
    await sb.setGlobalHeadedValue(dir, false);
    assert.equal(sb.globalHeadedInfo(dir, {}).headed, false);
    await sb.setGlobalHeadedValue(dir, null);
    await assert.rejects(() => sb.setGlobalBrowserValue(dir, "nope"), /browser must be/);
    const exe = join(dir, "my-chrome");
    const { writeFileSync, chmodSync } = await import("node:fs");
    writeFileSync(exe, "");
    chmodSync(exe, 0o755);
    const { entry } = await sb.addCustomBrowserValue(dir, { label: "Mine", path: exe, family: "auto", version: "159.0.8154.58" });
    assert.equal(entry.version, "159.0.8154.58");
    const renamed = await sb.updateCustomBrowserValue(dir, entry.id, { label: "Mine 2", family: "chromium", version: "160.0" });
    assert.equal(renamed.entry.label, "Mine 2");
    assert.equal(renamed.entry.version, "160.0");
    await sb.setGlobalBrowserValue(dir, `custom:${entry.id}`);
    await sb.setSessionBrowserValue(dir, "s2", `custom:${entry.id}`);
    await sb.removeCustomBrowserValue(dir, entry.id);
    assert.equal(sb.currentGlobalBrowserChoice(dir), "auto");
    assert.equal(sb.sessionBrowserValue(dir, "s2"), "default");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("request resolver validates tokens and custom references", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-session-browser-req-"));
  try {
    const def = req.resolveSessionBrowserSelection("default", dir);
    assert.equal(def.ok, true);
    assert.deepEqual(def.selection.env, {});
    const ok = req.resolveSessionBrowserSelection("chrome", dir);
    assert.equal(ok.ok, true);
    assert.equal(ok.selection.env.PLAYWRIGHT_MCP_BROWSER, "chrome");
    const bad = req.resolveSessionBrowserSelection("netscape", dir);
    assert.equal(bad.ok, false);
    assert.equal(bad.status, 400);
    const missing = req.resolveSessionBrowserSelection("custom:nope", dir);
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 404);
    const stagedHeaded = req.resolveSessionBrowserSelection("default", dir, { headed: true });
    assert.equal(stagedHeaded.ok, true);
    assert.equal(stagedHeaded.selection.headed, true);
    assert.equal(stagedHeaded.selection.env.AITI_BROWSER_HEADLESS, "0");
    assert.equal(stagedHeaded.selection.env.PLAYWRIGHT_MCP_HEADLESS, "false");
    const stagedHeadlessBrowser = req.resolveSessionBrowserSelection("chrome", dir, { headed: false });
    assert.equal(stagedHeadlessBrowser.ok, true);
    assert.equal(stagedHeadlessBrowser.selection.env.AITI_BROWSER, "chrome");
    assert.equal(stagedHeadlessBrowser.selection.env.AITI_BROWSER_HEADLESS, "1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("explicitSessionBrowserEnvironment matches composite bindings from native ids", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-session-browser-alias-"));
  try {
    await sb.setSessionBrowserValue(dir, "codex:thread-1", "firefox");
    const env = sb.explicitSessionBrowserEnvironment(dir, "thread-1", { PATH: "/bin" });
    assert.equal(env?.AITI_BROWSER, "firefox");
    assert.equal(env?.PLAYWRIGHT_MCP_BROWSER, "firefox");
    assert.equal(sb.explicitSessionBrowserEnvironment(dir, "missing", { PATH: "/bin" }), null);
    const moved = await sb.relocateSessionBrowserValues(dir, ["codex:new-9"], "codex:thread-2");
    assert.equal(moved, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session headed-only binding produces env without a browser override and follows global choice", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-session-browser-headed-"));
  try {
    await sb.setGlobalHeadedValue(dir, false);
    await sb.setSessionHeadedValue(dir, "headed-only", true);
    const env = sb.explicitSessionBrowserEnvironment(dir, "headed-only", { PATH: "/bin" });
    assert.equal(env?.AITI_BROWSER_HEADLESS, "0");
    assert.equal(env?.PLAYWRIGHT_MCP_HEADLESS, "false");
    assert.equal(sb.sessionBrowserValue(dir, "headed-only"), "default");
    await sb.setSessionHeadedValue(dir, "headed-only", null);
    assert.equal(sb.explicitSessionBrowserEnvironment(dir, "headed-only", { PATH: "/bin" }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("composite browser binding + native headed binding combine in explicit session env", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-session-browser-mixed-"));
  try {
    await sb.setSessionBrowserValue(dir, "claude:abc-mix", "chrome");
    await sb.setSessionHeadedValue(dir, "abc-mix", true);
    const env = sb.explicitSessionBrowserEnvironment(dir, "abc-mix", { PATH: "/bin" });
    assert.equal(env?.AITI_BROWSER, "chrome");
    assert.equal(env?.AITI_BROWSER_HEADLESS, "0");
    assert.equal(env?.PLAYWRIGHT_MCP_HEADLESS, "false");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
