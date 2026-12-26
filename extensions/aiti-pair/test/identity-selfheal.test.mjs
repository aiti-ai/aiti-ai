/**
 * Source contract: the pair widget asks for a bridge connection when it has no
 * page identity.
 *
 * Regression this pins: the pair panel mounts on its own (deep link / dock) while
 * the page identity (window.__aitiBridgeIdentity, published by aiti-devtools'
 * bridge-client) is missing on narrow screens, where the aiti-devtools toolbar
 * entry is clipped and never mounted. The panel could not see itself in the device
 * list and every send was rejected with "page identity not ready".
 *
 * The contract:
 *   1. the carrier consumes the aiti-devtools.bridge service and retries on
 *      service registration (onExtServiceChange, not polling),
 *   2. the widget receives an ensureIdentity hook,
 *   3. the widget invokes it while disconnected: on mount and on device refresh
 *      (rides the existing refresh cadence, no new timer).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const client = readFileSync(new URL("../client/src/aiti-pair-client.mjs", import.meta.url), "utf8");
const widget = readFileSync(new URL("../../../packages/aiti-devtools-core/src/pair-client.js", import.meta.url), "utf8");

test("carrier asks aiti-devtools for the bridge identity", () => {
  assert.match(client, /getExtService\("aiti-devtools\.bridge"\)/);
  assert.match(client, /onExtServiceChange\(/);
  assert.match(client, /ensureIdentity: ensureBridgeIdentity/);
  assert.match(client, /if \(widgetInst && typeof widgetInst\.isConnected === "function" && widgetInst\.isConnected\(\)\) return;/);
});

test("widget calls the ensureIdentity hook while disconnected", () => {
  assert.match(widget, /function ensureIdentity\(\) \{[\s\S]*?if \(p\.isConnected\(\)\) return;[\s\S]*?opts\.ensureIdentity/);
  assert.match(widget, /p\.on\('devices', ensureIdentity\);/);
  assert.match(widget, /renderDevices\(\);\n      ensureIdentity\(\);/);
});
