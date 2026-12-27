import assert from "node:assert/strict";
import test from "node:test";

const {
  formatWindow,
  hostingNeedsRestart,
  isQoderBackend,
  windowOptions,
  default: register,
} = await import("./client/src/qoder-context-window-client.mjs");

test("formatWindow compacts token counts", () => {
  assert.equal(formatWindow(200000), "200K");
  assert.equal(formatWindow(400000), "400K");
  assert.equal(formatWindow(1000000), "1M");
  assert.equal(formatWindow(128000), "128K");
  assert.equal(formatWindow(1500000), "1.5M");
  assert.equal(formatWindow(0), "");
  assert.equal(formatWindow(undefined), "");
});

test("hostingNeedsRestart only accepts idle live subprocess hosts with switching supported", () => {
  assert.equal(hostingNeedsRestart({ alive: true, running: false, mode: "subprocess" }), true);
  assert.equal(hostingNeedsRestart({ alive: true, running: false, mode: "subprocess-detached" }), true);
  assert.equal(hostingNeedsRestart({ alive: true, running: false, mode: "in-process" }), false);
  assert.equal(hostingNeedsRestart({ alive: true, running: true, mode: "subprocess" }), false);
  assert.equal(hostingNeedsRestart({ alive: false, running: false, mode: "subprocess" }), false);
  assert.equal(hostingNeedsRestart({ alive: true, running: false, mode: "subprocess", switchSupported: false }), false);
});

test("isQoderBackend recognizes Qoder session prefixes and provider keys", () => {
  assert.equal(isQoderBackend("qoder:abc", ""), true);
  assert.equal(isQoderBackend("qodercn:abc", ""), true);
  assert.equal(isQoderBackend("claude:abc", "claude"), false);
  assert.equal(isQoderBackend("", "qoder"), true);
  assert.equal(isQoderBackend("", "qodercn"), true);
  assert.equal(isQoderBackend("", "qoder-cn"), true);
  assert.equal(isQoderBackend("", "aiti-qoder-agent/qoder"), true);
  assert.equal(isQoderBackend("", "aiti-qoder-agent/qoder-cn"), true);
  assert.equal(isQoderBackend("", "aiti-qoder-agent/qodercn"), false);
});

test("windowOptions builds auto + catalog choices with max labeled once", () => {
  assert.deepEqual(windowOptions({ choices: [200000, 400000, 1000000] }, "自动", "最大"), [
    { tokens: null, label: "自动" },
    { tokens: 200000, label: "200K" },
    { tokens: 400000, label: "400K" },
    { tokens: 1000000, label: "1M · 最大" },
  ]);
  assert.deepEqual(windowOptions(null, "自动", "最大"), [{ tokens: null, label: "自动" }]);
});

test("register mounts the sessionInfoPanel and modelSelectorFooter items", () => {
  const items = [];
  register({
    h: () => null,
    useState: () => {},
    useEffect: () => {},
    apiUrl: (p) => p,
    t: (k) => k,
    registerItems: (slot, entries) => items.push([slot, entries]),
  });
  assert.deepEqual(items.map(([slot]) => slot), ["sessionInfoPanel", "modelSelectorFooter"]);
  assert.equal(items[0][1][0].id, "context-window");
  assert.equal(typeof items[0][1][0].render, "function");
  assert.equal(items[1][1][0].id, "context-window");
  assert.equal(typeof items[1][1][0].render, "function");
});
