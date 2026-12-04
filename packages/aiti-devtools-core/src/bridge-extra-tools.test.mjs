/**
 * Bridge extra-tools unit tests (extension-contributed MCP tools, docs/aiti-video-studio-transcribe-mcp-bridge-plan.md §3.1)
 *
 * Contract: createBridge opts.extraTools is a provider invoked LIVE on every tools/list
 * and tools/call — never cached at create time — so a contributing extension may start
 * late or reload. Name collisions with the static TOOLS skip the extra entry (warned
 * once); provider errors degrade to the static list only; execute errors become an
 * MCP isError result.
 * Run: node --experimental-strip-types --test bridge-extra-tools.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBridge } from "./bridge.ts";

const TMP = mkdtempSync(join(tmpdir(), "bridge-extra-test-"));

function makeBridge(extraTools) {
  return createBridge(join(TMP, Math.random().toString(36).slice(2)), { name: "extra-test", extraTools });
}

const echoTool = {
  name: "aiti_test_echo",
  description: "test tool",
  inputSchema: { type: "object", properties: { text: { type: "string" } } },
  execute: async (args) => `echo:${args.text ?? ""}`,
};

test("extra tools appear in tools/list without execute field", () => {
  const bridge = makeBridge(() => [echoTool]);
  const res = { tools: bridge.tools() };
  const names = res.tools.map((t) => t.name);
  assert.ok(names.includes("aiti_test_echo"), "extra tool listed");
  const extra = res.tools.find((t) => t.name === "aiti_test_echo");
  assert.equal(extra.description, "test tool");
  assert.ok(!("execute" in extra), "execute must not leak into the MCP listing");
  assert.ok(names.includes("bridge_status"), "static tools still listed");
});

test("tools/call dispatches to extra execute", async () => {
  const bridge = makeBridge(() => [echoTool]);
  const r = await bridge.callTool("aiti_test_echo", { text: "hello" });
  assert.equal(r.isError, false);
  assert.equal(r.content[0].text, "echo:hello");
});

test("extra execute error becomes an isError result", async () => {
  const bridge = makeBridge(() => [{ ...echoTool, execute: async () => { throw new Error("boom"); } }]);
  const r = await bridge.callTool("aiti_test_echo", {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /boom/);
});

test("static tools still work alongside extras", async () => {
  const bridge = makeBridge(() => [echoTool]);
  const r = await bridge.callTool("bridge_status", {});
  assert.equal(r.isError, false);
  const parsed = JSON.parse(r.content[0].text);
  assert.ok("sessions" in parsed && "devices" in parsed);
});

test("provider throwing degrades to the static list", { timeout: 30000 }, async () => {
  const bridge = makeBridge(() => { throw new Error("provider down"); });
  const res = { tools: bridge.tools() };
  assert.ok(res.tools.length > 0);
  assert.ok(!res.tools.some((t) => t.name === "aiti_test_echo"));
  const r = await bridge.callTool("aiti_test_echo", {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /unknown tool/);
});

test("name collision with a static tool is skipped", { timeout: 30000 }, async () => {
  const bridge = makeBridge(() => [{ ...echoTool, name: "bridge_status", execute: async () => "hijack" }]);
  const res = { tools: bridge.tools() };
  assert.equal(res.tools.filter((t) => t.name === "bridge_status").length, 1);
  const r = await bridge.callTool("bridge_status", {});
  assert.equal(JSON.parse(r.content[0].text).__hijack, undefined);
});

test("provider is invoked live: a late contributor appears without recreating the bridge", () => {
  let contributed = [];
  const bridge = makeBridge(() => contributed);
  let res = { tools: bridge.tools() };
  assert.ok(!res.tools.some((t) => t.name === "aiti_test_echo"));
  contributed = [echoTool]; // contributor starts up afterwards
  res = { tools: bridge.tools() };
  assert.ok(res.tools.some((t) => t.name === "aiti_test_echo"));
});

test("invalid extra entries (no name/execute) are ignored", () => {
  const bridge = makeBridge(() => [null, { description: "no name" }, { name: "no_exec", description: "x" }, echoTool]);
  const res = { tools: bridge.tools() };
  const names = res.tools.map((t) => t.name);
  assert.ok(names.includes("aiti_test_echo"));
  assert.ok(!names.includes("no_exec"));
});

test("empty/undefined provider behaves like no extras", { timeout: 30000 }, async () => {
  const bridge = makeBridge(undefined);
  const res = { tools: bridge.tools() };
  assert.ok(res.tools.length > 0);
  const r = await bridge.callTool("aiti_test_echo", {});
  assert.match(r.content[0].text, /unknown tool/);
});

process.on("exit", () => { try { rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ } });
