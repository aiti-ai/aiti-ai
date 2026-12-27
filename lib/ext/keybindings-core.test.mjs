import assert from "node:assert/strict";
import test from "node:test";
import { getKeyAction, resetKeyActions } from "./actions.ts";
import { CORE_KEYBINDINGS, registerCoreKeyActions } from "./keybindings-core.ts";

test("the host's core keymap keeps its two reference bindings", () => {
  assert.deepEqual(CORE_KEYBINDINGS.map((binding) => binding.command), [
    "core.agent.stop",
    "core.session.new",
  ]);
});

test("every workbench action the shortcut pack binds exists in the registry", () => {
  resetKeyActions();
  const calls = [];
  const dispose = registerCoreKeyActions({
    stopAgent: () => { calls.push("stop"); return true; },
    newSession: () => { calls.push("new"); return true; },
    toggleSidebar: () => { calls.push("sidebar"); return true; },
    toggleRightPanel: () => { calls.push("panel"); return true; },
    openTerminal: () => { calls.push("terminal"); return true; },
    openSettings: () => { calls.push("settings"); return true; },
    openAppCenter: () => { calls.push("appcenter"); return true; },
  });
  const expected = {
    "core.sidebar.toggle": "sidebar",
    "core.rightPanel.toggle": "panel",
    "core.terminal.open": "terminal",
    "core.settings.open": "settings",
    "core.appCenter.open": "appcenter",
  };
  for (const [id, label] of Object.entries(expected)) {
    const action = getKeyAction(id);
    assert.ok(action, id);
    assert.equal(action.run({}), true, id);
    assert.equal(calls.at(-1), label, id);
  }
  dispose();
});

test("an action without a host capability declines the key", () => {
  resetKeyActions();
  const dispose = registerCoreKeyActions({
    stopAgent: () => false,
    newSession: () => false,
  });
  for (const id of ["core.sidebar.toggle", "core.rightPanel.toggle", "core.terminal.open", "core.settings.open", "core.appCenter.open"]) {
    const action = getKeyAction(id);
    assert.ok(action, id);
    assert.equal(action.run({}), false, id);
  }
  dispose();
});
