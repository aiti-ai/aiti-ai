/**
 * browser-choice.test — server job browser resolution (global default, session
 * override, custom entries, Firefox fallback).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const bc = await jiti.import("../server/browser-choice.ts");
const shared = await jiti.import("../../../_shared/browser-env.ts");

test("resolveChromiumForJob: custom global entry + session override + Firefox fallback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-browser-choice-"));
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const exe = join(dir, "fake-chromium");
    writeFileSync(exe, "#!/bin/sh\n");
    chmodSync(exe, 0o755);
    const { entry } = await shared.addCustomBrowser(dir, { label: "Fake", path: exe, family: "chromium" });
    await shared.setGlobalBrowser(dir, `custom:${entry.id}`);
    const globalPick = await bc.resolveChromiumForJob({});
    assert.equal(globalPick.executablePath, exe);
    assert.equal(globalPick.source, "custom");

    await shared.setSessionBrowser(dir, "s1", "firefox");
    const sessionPick = await bc.resolveChromiumForJob({ sessionId: "s1" });
    assert.notEqual(sessionPick.executablePath, exe, "Firefox choice falls back to auto Chromium");
    assert.match(sessionPick.warning || "", /Firefox is not supported/);
    assert.equal(sessionPick.effectiveChoice, "auto");

    await shared.setSessionBrowser(dir, "s2", "auto");
    const autoPick = await bc.resolveChromiumForJob({ sessionId: "s2" });
    assert.ok(autoPick.executablePath, "auto resolves an available Chromium");
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("browserHeadedForSession: global default, session override, env fallback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-browser-headed-"));
  const prev = process.env.PI_CODING_AGENT_DIR;
  const prevEnv = process.env.AITI_BROWSER_HEADLESS;
  process.env.PI_CODING_AGENT_DIR = dir;
  delete process.env.AITI_BROWSER_HEADLESS;
  try {
    assert.equal(bc.browserHeadedForSession().headed, false);
    await shared.setGlobalHeaded(dir, true);
    assert.equal(bc.browserHeadedForSession().headed, true);
    await shared.setSessionHeaded(dir, "s1", false);
    assert.equal(bc.browserHeadedForSession("s1").headed, false);
    assert.equal(bc.browserHeadedForSession("s1").source, "session");
    await shared.setGlobalHeaded(dir, null);
    delete process.env.AITI_BROWSER_HEADLESS;
    process.env.AITI_BROWSER_HEADLESS = "0";
    assert.equal(bc.browserHeadedForSession().headed, true);
    assert.equal(bc.browserHeadedForSession().source, "env");
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
    if (prevEnv === undefined) delete process.env.AITI_BROWSER_HEADLESS;
    else process.env.AITI_BROWSER_HEADLESS = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveJobHeadless: VNC > scene target.headless > session/global headed toggle", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-browser-headless-job-"));
  const prev = process.env.PI_CODING_AGENT_DIR;
  const prevEnv = process.env.AITI_BROWSER_HEADLESS;
  process.env.PI_CODING_AGENT_DIR = dir;
  delete process.env.AITI_BROWSER_HEADLESS;
  try {
    await shared.setGlobalHeaded(dir, true);
    assert.equal(bc.resolveJobHeadless({ display: "host" }).headless, false);
    assert.equal(bc.resolveJobHeadless({ display: "host" }).source, "global");
    assert.equal(bc.resolveJobHeadless({ display: "host", sceneHeadless: true }).headless, true);
    assert.equal(bc.resolveJobHeadless({ display: "host", sceneHeadless: true }).source, "scene");
    assert.equal(bc.resolveJobHeadless({ display: "host", sceneHeadless: false }).headless, false);
    await shared.setSessionHeaded(dir, "s1", false);
    assert.equal(bc.resolveJobHeadless({ display: "host", sessionId: "s1" }).headless, true);
    assert.equal(bc.resolveJobHeadless({ display: "host", sessionId: "s1" }).source, "session");
    assert.equal(bc.resolveJobHeadless({ display: "vnc:200", sceneHeadless: true }).headless, false);
    assert.equal(bc.resolveJobHeadless({ display: "vnc:200", sceneHeadless: true }).source, "vnc");
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
    if (prevEnv === undefined) delete process.env.AITI_BROWSER_HEADLESS;
    else process.env.AITI_BROWSER_HEADLESS = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});
