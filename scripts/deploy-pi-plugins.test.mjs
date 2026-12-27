// Tests for scripts/deploy-pi-plugins.mjs - the pure planning functions only:
// gathering npm/settings state needs a real agent dir, the decisions do not.
import assert from "node:assert/strict";
import test from "node:test";
import { classifySettings, localSettingName, npmName, planCopies, planPins } from "./deploy-pi-plugins.mjs";

const read = (path) => {
  if (path === "/agent/local/pi-cmd-log/package.json") return { name: "@aiti-ai/pi-cmd-log" };
  if (path === "/agent/other/package.json") return { name: "@aiti-ai/pi-other" };
  return null;
};

test("npm sources keep the scoped name and drop the version", () => {
  assert.equal(npmName("npm:@aiti-ai/pi-cmd-log@^0.1.17"), "@aiti-ai/pi-cmd-log");
  assert.equal(npmName("npm:@aiti-ai/pi-cmd-log"), "@aiti-ai/pi-cmd-log");
  assert.equal(npmName("npm:pi-mcp-adapter@7.0.1"), "pi-mcp-adapter");
  assert.equal(npmName("npm:pi-mcp-adapter"), "pi-mcp-adapter");
  assert.equal(npmName("/home/me/pi-plugins/pi-cmd-log"), null);
});

test("a local settings entry resolves from the agent dir", () => {
  assert.equal(localSettingName("local/pi-cmd-log", "/agent", read), "@aiti-ai/pi-cmd-log");
  assert.equal(localSettingName("/agent/other", "/agent", read), "@aiti-ai/pi-other");
  assert.equal(localSettingName("npm:@aiti-ai/pi-cmd-log@0.1.17", "/agent", read), null);
  assert.equal(localSettingName("/agent/missing", "/agent", read), null);
});

test("settings entries are classified by channel", () => {
  const entries = classifySettings(["npm:pi-mcp-adapter", "local/pi-cmd-log"], "/agent", read);
  assert.deepEqual(entries, [
    { source: "npm:pi-mcp-adapter", npm: "pi-mcp-adapter", local: null },
    { source: "local/pi-cmd-log", npm: null, local: "@aiti-ai/pi-cmd-log" },
  ]);
});

test("npm copies: remove when a local path shadows them, update when npm is active", () => {
  const local = [
    { name: "@aiti-ai/pi-cmd-log", version: "0.1.18" },
    { name: "@aiti-ai/pi-combo", version: "0.4.24" },
    { name: "@aiti-ai/pi-both", version: "0.1.0" },
    { name: "@aiti-ai/pi-current", version: "0.2.0" },
  ];
  const settings = [
    { local: "@aiti-ai/pi-cmd-log", npm: null },
    { local: null, npm: "@aiti-ai/pi-combo" },
    { local: "@aiti-ai/pi-both", npm: "@aiti-ai/pi-both" },
    { local: null, npm: "@aiti-ai/pi-current" },
  ];
  const npmInstalled = [
    { name: "@aiti-ai/pi-cmd-log", version: "0.1.17" },
    { name: "@aiti-ai/pi-combo", version: "0.4.14" },
    { name: "@aiti-ai/pi-both", version: "0.1.0" },
    { name: "@aiti-ai/pi-current", version: "0.2.0" },
  ];
  const plan = planCopies({ local, settings, npmInstalled });
  assert.deepEqual(plan.remove.map((entry) => entry.name), ["@aiti-ai/pi-cmd-log"]);
  assert.deepEqual(plan.update.map((entry) => entry.name), ["@aiti-ai/pi-combo"]);
  assert.deepEqual(plan.conflict.map((entry) => entry.name), ["@aiti-ai/pi-both"]);
  // No npm copy -> nothing to plan even when the local path is the only source.
  assert.deepEqual(planCopies({ local: [{ name: "@aiti-ai/x", version: "1.0.0" }], settings: [], npmInstalled: [] }), { remove: [], update: [], conflict: [] });
});

test("pins: manifest and declaration drift against the local source", () => {
  const local = [
    { name: "@aiti-ai/pi-cmd-log", version: "0.1.18" },
    { name: "@aiti-ai/pi-subagents", version: "0.90.0-aiti.9" },
  ];
  const pins = planPins({
    local,
    manifestPins: { "@aiti-ai/pi-cmd-log": "0.1.17", "@aiti-ai/pi-subagents": "0.90.0-aiti.9" },
    declared: [
      { ext: "aiti-cmd-log", name: "@aiti-ai/pi-cmd-log", range: "^0.1.17" },
      { ext: "aiti-subagents", name: "@aiti-ai/pi-subagents", range: "^0.90.0-aiti.9" },
    ],
  });
  assert.deepEqual(pins.manifest, [{ name: "@aiti-ai/pi-cmd-log", pin: "0.1.17", local: "0.1.18" }]);
  assert.deepEqual(pins.declarations, [{ name: "@aiti-ai/pi-cmd-log", ext: "aiti-cmd-log", range: "^0.1.17", floor: "0.1.17", local: "0.1.18" }]);
});
