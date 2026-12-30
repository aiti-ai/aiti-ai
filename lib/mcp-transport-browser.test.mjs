import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { loadPiSdkInternals } = await jiti.import("./pi-sdk-internals.ts");
const { createPiWebMcpTransportFactory } = await jiti.import("./mcp-transport.ts");
const FIXTURE = fileURLToPath(new URL("./__fixtures__/mcp-env-server.mjs", import.meta.url));

test("MCP stdio transport merges browserEnvironment; configured env still wins", async () => {
  const internals = await loadPiSdkInternals();
  assert.equal(internals.ok, true);
  const factory = createPiWebMcpTransportFactory(internals, {
    baseEnvironment: { PATH: "/bin" },
    browserEnvironment: () => ({
      PLAYWRIGHT_MCP_BROWSER: "msedge",
      PLAYWRIGHT_MCP_EXECUTABLE_PATH: "",
      AITI_BROWSER: "msedge",
      PLAYWRIGHT_MCP_HEADLESS: "false",
    }),
  });
  const entry = {
    name: "env-fixture",
    config: { command: process.execPath, args: [FIXTURE], env: { PLAYWRIGHT_MCP_BROWSER: "chrome", PLAYWRIGHT_MCP_HEADLESS: "true" } },
    source: "test",
  };
  const transport = factory(entry, tmpdir(), undefined);
  assert.equal(transport.options.env.PLAYWRIGHT_MCP_BROWSER, "chrome", "entry env overrides session browser env");
  assert.equal(transport.options.env.AITI_BROWSER, "msedge");
  assert.equal(transport.options.env.PLAYWRIGHT_MCP_HEADLESS, "true", "entry env wins for headless too");
  assert.equal("PLAYWRIGHT_MCP_EXECUTABLE_PATH" in transport.options.env, false, "empty value removes the key");
});
