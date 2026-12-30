/**
 * External agent session starter: per-session browser bindings (composite/native)
 * and new-session staged browser env are applied to the spawned child env.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const agentDir = mkdtempSync(join(tmpdir(), "sbe-agent-"));
const webDataDir = mkdtempSync(join(tmpdir(), "sbe-data-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_WEB_DATA_DIR = webDataDir;
process.env.PI_WEB_TRASH_DIR = mkdtempSync(join(tmpdir(), "sbe-trash-"));
process.env.PI_AGENT_STARTER_DIR = mkdtempSync(join(tmpdir(), "sbe-starter-"));
process.env.PI_AGENT_STARTER_RUNNER = "plain";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const sessionIndex = await jiti.import("./index.ts");
const { registerProvider, removeProvider } = await jiti.import("./providers.ts");
const shared = await jiti.import("../../extensions/_shared/browser-env.ts");

const PROVIDER = "sbe-fake";
const seen = [];
let counter = 0;

function fakeHandle() {
  const listeners = new Set();
  return {
    id: `sbe:${++counter}`,
    cwd: agentDir,
    source: PROVIDER,
    capabilities: {},
    alive: () => true,
    isAlive: () => true,
    isRunning: () => false,
    getModel: () => undefined,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    emit(ev) { for (const fn of [...listeners]) fn(ev); },
    dispose: async () => {},
  };
}

const previousStarters = globalThis.__agentStarters;
globalThis.__agentStarters = {
  direct: {
    kind: "direct",
    spawn: async (command, args, options) => {
      seen.push(options?.env ?? {});
      return { release: () => {}, exitCode: null, on: () => {}, once: () => {} };
    },
  },
};

registerProvider({
  type: PROVIDER,
  label: "sbe fake",
  agentKey: "sbe",
  async createSession(options) {
    await options.agentStarter.spawn("node", ["-e", ""], {
      env: { PATH: "/bin" }, sessionId: options.sessionId, agentKey: "sbe",
    });
    return fakeHandle();
  },
});

test.after(() => {
  globalThis.__agentStarters = previousStarters;
  removeProvider(PROVIDER);
  rmSync(agentDir, { recursive: true, force: true });
  rmSync(webDataDir, { recursive: true, force: true });
});

test("host starter injects composite session binding env from a bare native session id", async () => {
  const native = "11111111-2222-4333-8444-555555555555";
  await shared.setGlobalBrowser(agentDir, "auto");
  await shared.setSessionBrowser(agentDir, `claude:${native}`, "chrome");
  await sessionIndex.createSessionHandle({ providerType: PROVIDER, cwd: agentDir, sessionId: native });
  const env = seen.at(-1);
  assert.equal(env.AITI_BROWSER, "chrome");
  assert.equal(env.PLAYWRIGHT_MCP_BROWSER, "chrome");
  assert.equal(env.PLAYWRIGHT_MCP_EXECUTABLE_PATH, undefined);
  assert.equal(env.AITI_BROWSER_HEADLESS, "1");
  assert.equal(env.PLAYWRIGHT_MCP_HEADLESS, "true");
});

test("host starter applies staged new-session browser env", async () => {
  await sessionIndex.createSessionHandle({
    providerType: PROVIDER,
    cwd: agentDir,
    sessionEnv: {
      AITI_BROWSER: "msedge", AITI_BROWSER_EXECUTABLE: "", PLAYWRIGHT_MCP_BROWSER: "msedge", PLAYWRIGHT_MCP_EXECUTABLE_PATH: "",
      AITI_BROWSER_HEADLESS: "0", PLAYWRIGHT_MCP_HEADLESS: "false",
    },
  });
  const env = seen.at(-1);
  assert.equal(env.AITI_BROWSER, "msedge");
  assert.equal(env.PLAYWRIGHT_MCP_BROWSER, "msedge");
  assert.equal("PLAYWRIGHT_MCP_EXECUTABLE_PATH" in env, false);
  assert.equal(env.AITI_BROWSER_HEADLESS, "0");
  assert.equal(env.PLAYWRIGHT_MCP_HEADLESS, "false");
});

test("host starter injects a session headed override on top of the global browser binding", async () => {
  const native = "99999999-2222-4333-8444-555555555555";
  await shared.setSessionHeaded(agentDir, `claude:${native}`, true);
  await sessionIndex.createSessionHandle({ providerType: PROVIDER, cwd: agentDir, sessionId: native });
  const env = seen.at(-1);
  assert.equal(env.AITI_BROWSER_HEADLESS, "0");
  assert.equal(env.PLAYWRIGHT_MCP_HEADLESS, "false");
});
