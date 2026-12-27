/**
 * /web defaults must track pi-web's own: the fallback port (bin/pi-web-options.js
 * ships --port > PORT > 30141) and the runtime-aware install command shown in the
 * setup panel's footer and the spawn-failure notice.
 *
 * The bridge source is TypeScript and its relative imports cannot be resolved by
 * plain node ESM, so the two helpers are extracted from the source, type-stripped
 * and evaluated — same pattern as attach-prompt-options.test.mjs.
 *
 * Run: node --test extensions/aiti-attach-agent/pi-tui/pi-web-defaults.test.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

const src = readFileSync(new URL("./pi-web-bridge.ts", import.meta.url), "utf8");
const start = src.indexOf("export function defaultWebPort(");
assert.ok(start >= 0, "defaultWebPort helper must exist in the TUI bridge source");
const end = src.indexOf("\n/**\n * Resolve the public URL prefix", start);
assert.ok(end > start, "helpers block must end before resolveBridgeBase");
const probeStart = src.indexOf("export function reconcileAddressWithProbe(");
assert.ok(probeStart >= 0, "reconcileAddressWithProbe helper must exist in the TUI bridge source");
const probeEnd = src.indexOf("\n}\n", probeStart);
assert.ok(probeEnd > probeStart, "reconcileAddressWithProbe must have a complete body");
const js =
  stripTypeScriptTypes(src.slice(start, end) + src.slice(probeStart, probeEnd + 3), { mode: "strip" })
    .replace(/export function/g, "function");
// defaultWebPort falls back to the panel's DEFAULT_WEB_PORT constant — inject the real
// one (imported from the panel source) instead of hardcoding it here too.
const { DEFAULT_WEB_PORT } = await import("./pi-web-panel.ts");
const { defaultWebPort, installCommand, reconcileAddressWithProbe } = new Function(
  `const DEFAULT_WEB_PORT = ${JSON.stringify(DEFAULT_WEB_PORT)};\n${js}; return { defaultWebPort, installCommand, reconcileAddressWithProbe };`,
)();

function withEnv(overrides, run) {
  const saved = {
    PI_WEB_BRIDGE_PORT: process.env.PI_WEB_BRIDGE_PORT,
    PORT: process.env.PORT,
  };
  try {
    delete process.env.PI_WEB_BRIDGE_PORT;
    delete process.env.PORT;
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("the fallback port is pi-web's own default (30141)", () => {
  withEnv({}, () => {
    assert.equal(defaultWebPort(), "30141");
  });
});

test("PI_WEB_BRIDGE_PORT overrides PORT, PORT overrides the constant", () => {
  withEnv({ PI_WEB_BRIDGE_PORT: "41000", PORT: "42000" }, () => {
    assert.equal(defaultWebPort(), "41000");
  });
  withEnv({ PI_WEB_BRIDGE_PORT: undefined, PORT: "42000" }, () => {
    assert.equal(defaultWebPort(), "42000");
  });
});

test("blank env values fall through to the constant", () => {
  withEnv({ PI_WEB_BRIDGE_PORT: "   ", PORT: "42000" }, () => {
    assert.equal(defaultWebPort(), "42000");
  });
});

test("install command follows the runtime: npm on node, bun under bun", () => {
  const hadBun = Object.prototype.hasOwnProperty.call(process.versions, "bun");
  const previous = process.versions.bun;
  try {
    delete process.versions.bun;
    assert.equal(installCommand(), "npm install -g @aiti-ai/pi-web");
    process.versions.bun = "1.4.4";
    assert.equal(installCommand(), "bun install -g @aiti-ai/pi-web");
  } finally {
    if (hadBun) process.versions.bun = previous;
    else delete process.versions.bun;
  }
});

test("a stale remembered address loses to the instance the probe found alive", () => {
  const probe = { reachable: "http://127.0.0.1:30141", checked: ["http://127.0.0.1:3000", "http://127.0.0.1:30141"] };
  assert.equal(
    reconcileAddressWithProbe("http://127.0.0.1:3000", probe),
    "http://127.0.0.1:30141",
    "address remembered under an older default port must follow the reachable instance",
  );
});

test("the reachable address itself and unchecked custom addresses stay untouched", () => {
  const probe = { reachable: "http://127.0.0.1:30141", checked: ["http://127.0.0.1:3000", "http://127.0.0.1:30141"] };
  assert.equal(reconcileAddressWithProbe("http://127.0.0.1:30141", probe), "http://127.0.0.1:30141");
  // A remote URL the probe never checked is not replaced just because something local answered.
  assert.equal(reconcileAddressWithProbe("https://pi.example.com/dev", probe), "https://pi.example.com/dev");
  assert.equal(reconcileAddressWithProbe("", probe), "");
});

test("nothing changes when the probe found no live instance", () => {
  const probe = { checked: ["http://127.0.0.1:3000"] };
  assert.equal(reconcileAddressWithProbe("http://127.0.0.1:3000", probe), "http://127.0.0.1:3000");
});
