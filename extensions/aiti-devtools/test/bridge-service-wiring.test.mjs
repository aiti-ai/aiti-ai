/**
 * Source contract: the bridge connection is page-level, not toolbar-mount-gated.
 *
 * Regression this pins: connectBridge() used to run only from AitiToolbarButton's
 * useEffect. On a narrow screen the toolbar row clips extension entries and never
 * mounts them (the measure strip renders placeholders), so the phone page never
 * connected and the device-interconnect panel had no page identity (no "self" row,
 * sends rejected with "page identity not ready").
 *
 * The contract:
 *   1. session pages connect once host-protocol is ready (both ready paths),
 *   2. the aiti-devtools.bridge service lets other extensions ask for the connection,
 *   3. ensureConnected waits for host-protocol (instanceId lives in its params).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const src = readFileSync(new URL("../client/src/aiti-client.mjs", import.meta.url), "utf8");

test("session pages connect eagerly on both host-protocol ready paths", () => {
  assert.match(src, /function connectBridgeForPage\(\)/);
  assert.match(src, /\[\?&\]session=/); // only real session pages
  assert.match(src, /getExtService\("pi-web\.session"\)/); // SPA session switches follow the host service
  const calls = src.match(/connectBridgeForPage\(\);/g) || [];
  assert.equal(calls.length, 2, "expected the eager connect on the immediate and the script-load path");
  // ordered after host-protocol is initialized (params carry the page instanceId)
  const readyBlock = src.slice(src.indexOf("function loadHostProtocolScript()"), src.indexOf("function maybeAutoConnectAiWindow()"));
  assert.match(readyBlock, /initHostProtocol\(\);[\s\S]*connectBridgeForPage\(\);/);
});

test("aiti-devtools.bridge service exposes ensureConnected behind host-protocol", () => {
  assert.match(src, /ctx\.registerExtService\?\.\("aiti-devtools\.bridge", \{/);
  assert.match(src, /ensureConnected: \(\) => hpReady\.then\(/);
  assert.match(src, /isConnected: \(\) =>/);
  // hpReady resolves from initHostProtocol (never a silent never-resolving wait)
  assert.match(src, /hpReadyResolve\(hp\)/);
});
