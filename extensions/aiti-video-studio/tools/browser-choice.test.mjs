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
