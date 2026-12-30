import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentSpawnEnv } from "./agent-spawn-env.ts";
import { setGlobalBrowser, setGlobalHeaded, setSessionBrowser, setSessionHeaded } from "./browser-env.ts";

test("agentSpawnEnv injects the global default browser env for external CLIs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spawn-browser-"));
  try {
    const processEnv = { PI_CODING_AGENT_DIR: dir, PATH: "/bin" };
    await setGlobalBrowser(dir, "chrome");
    const env = agentSpawnEnv({ cli: "codex", governance: (cli, extra) => ({ ...extra }), processEnv });
    assert.equal(env.AITI_BROWSER, "chrome");
    assert.equal(env.PLAYWRIGHT_MCP_BROWSER, "chrome");
    assert.equal(env.PLAYWRIGHT_MCP_EXECUTABLE_PATH, undefined);
    assert.equal(env.AITI_BROWSER_HEADLESS, "1");
    assert.equal(env.PLAYWRIGHT_MCP_HEADLESS, "true");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agentSpawnEnv merges a per-session browser override and explicit sessionEnv wins", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spawn-browser-session-"));
  try {
    const processEnv = { PI_CODING_AGENT_DIR: dir, PATH: "/bin" };
    await setGlobalBrowser(dir, "msedge");
    await setSessionBrowser(dir, "s1", "chromium");
    const env = agentSpawnEnv({ cli: "pi", governance: (cli, extra) => ({ ...extra }), processEnv, sessionId: "s1" });
    assert.equal(env.AITI_BROWSER, "chromium");
    assert.equal(env.PLAYWRIGHT_MCP_BROWSER, undefined, "chromium choice leaves MCP on its default");
    const firstSpawn = agentSpawnEnv({
      cli: "pi", governance: (cli, extra) => ({ ...extra }), processEnv, sessionId: "s1",
      sessionEnv: { AITI_BROWSER: "firefox", PLAYWRIGHT_MCP_BROWSER: "firefox" },
    });
    assert.equal(firstSpawn.AITI_BROWSER, "firefox");
    assert.equal(firstSpawn.PLAYWRIGHT_MCP_BROWSER, "firefox");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agentSpawnEnv resolves a composite session binding from a bare native id", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spawn-browser-alias-"));
  try {
    const processEnv = { PI_CODING_AGENT_DIR: dir, PATH: "/bin" };
    await setGlobalBrowser(dir, "auto");
    await setSessionBrowser(dir, "claude:11111111-2222-3333-4444-555555555555", "chrome");
    const env = agentSpawnEnv({
      cli: "claude-code",
      governance: (cli, extra) => ({ ...extra }),
      processEnv,
      sessionId: "11111111-2222-3333-4444-555555555555",
    });
    assert.equal(env.AITI_BROWSER, "chrome");
    assert.equal(env.PLAYWRIGHT_MCP_BROWSER, "chrome");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agentSpawnEnv injects global and per-session headed toggles; explicit sessionEnv wins", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spawn-browser-headed-"));
  try {
    const processEnv = { PI_CODING_AGENT_DIR: dir, PATH: "/bin" };
    await setGlobalHeaded(dir, true);
    const globalHeaded = agentSpawnEnv({ cli: "codex", governance: (cli, extra) => ({ ...extra }), processEnv });
    assert.equal(globalHeaded.AITI_BROWSER_HEADLESS, "0");
    assert.equal(globalHeaded.PLAYWRIGHT_MCP_HEADLESS, "false");
    await setSessionHeaded(dir, "s1", false);
    const sessionHeadless = agentSpawnEnv({ cli: "codex", governance: (cli, extra) => ({ ...extra }), processEnv, sessionId: "s1" });
    assert.equal(sessionHeadless.AITI_BROWSER_HEADLESS, "1");
    assert.equal(sessionHeadless.PLAYWRIGHT_MCP_HEADLESS, "true");
    const staged = agentSpawnEnv({
      cli: "codex", governance: (cli, extra) => ({ ...extra }), processEnv, sessionId: "s1",
      sessionEnv: { AITI_BROWSER_HEADLESS: "0", PLAYWRIGHT_MCP_HEADLESS: "false" },
    });
    assert.equal(staged.AITI_BROWSER_HEADLESS, "0");
    assert.equal(staged.PLAYWRIGHT_MCP_HEADLESS, "false");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
