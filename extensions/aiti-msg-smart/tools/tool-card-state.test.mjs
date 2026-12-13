/**
 * Tool-card fold action — the popover's expand/collapse button (first row, last slot).
 *
 * The popover only mirrors the card: it reads the state the rendered header shows and
 * presses the header button (the single toggle, with core's expanded-set memory). These
 * tests pin the three state sources in priority order and the client wiring, so a core
 * header reshape degrades to the next source instead of hiding the action.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { ACTION_ICON_NODES, resolveActionIcon, validateActionIconTable } from "../client/src/action-icons.js";
import { readToolCardExpanded, toolToggleIconName } from "../client/src/tool-card-state.js";

const clientSrc = await readFile(new URL("../client/src/index.js", import.meta.url), "utf8");

/** Card root with an optional marker, header chevron transform and body blocks. */
function fakeCard({ attr = null, transform = "", children = 1 } = {}) {
  const chevron = { style: { transform } };
  const button = { tagName: "BUTTON", querySelector: (sel) => (sel === "svg" ? chevron : null) };
  const row = { firstElementChild: button };
  return {
    getAttribute: (name) => (name === "data-tool-expanded" ? attr : null),
    firstElementChild: row,
    children: [row, ...Array.from({ length: Math.max(0, children - 1) }, () => ({}))],
  };
}

test("state source 1: data-tool-expanded wins when a core carries it", () => {
  assert.equal(readToolCardExpanded(fakeCard({ attr: "1" })), true);
  assert.equal(readToolCardExpanded(fakeCard({ attr: "true" })), true);
  assert.equal(readToolCardExpanded(fakeCard({ attr: "0", transform: "rotate(180deg)", children: 2 })), false);
  assert.equal(readToolCardExpanded(fakeCard({ attr: "false", transform: "rotate(180deg)", children: 2 })), false);
});

test("state source 2: the header chevron's rotate(180deg)", () => {
  assert.equal(readToolCardExpanded(fakeCard({ transform: "rotate(180deg)" })), true);
  assert.equal(readToolCardExpanded(fakeCard({ transform: "rotate(180deg) ", children: 3 })), true);
  assert.equal(readToolCardExpanded(fakeCard({ transform: "none", children: 1 })), false);
});

test("state source 3: an expanded card mounts a body block after the header row", () => {
  assert.equal(readToolCardExpanded(fakeCard({ children: 2 })), true);
  assert.equal(readToolCardExpanded(fakeCard({ children: 1 })), false);
});

test("unreadable card roots read as collapsed instead of throwing", () => {
  assert.equal(readToolCardExpanded(null), false);
  assert.equal(readToolCardExpanded(undefined), false);
  assert.equal(readToolCardExpanded({}), false);
  assert.equal(readToolCardExpanded({ getAttribute() { throw new Error("detached"); } }), false);
});

test("icon follows the action the button offers", () => {
  assert.equal(toolToggleIconName(false), "chevron-down");
  assert.equal(toolToggleIconName(true), "chevron-up");
  for (const name of ["chevron-down", "chevron-up"]) {
    assert.ok(ACTION_ICON_NODES[name], `missing icon: ${name}`);
    assert.deepEqual(resolveActionIcon({ icon: name }), { kind: "name", value: name });
  }
  assert.deepEqual(validateActionIconTable(), []);
});

test("client wiring: the fold action is last in the first row and proxies the header toggle", () => {
  assert.match(clientSrc, /import \{ readToolCardExpanded, toolToggleIconName \} from "\.\/tool-card-state\.js";/);
  // Resolved once per popover open, from every card click path (header preview / body /
  // param row / diff cell) — toolCallOf is the same entry file recognition already uses.
  assert.match(clientSrc, /const toolHost = toolCallOf\(info\.element\);/);
  assert.match(clientSrc, /toolHost: toolHost \? \{ root: toolHost\.root, button: toolHost\.button \} : null/);
  assert.match(clientSrc, /toolExpanded: toolHost \? readToolCardExpanded\(toolHost\.root\) : false/);
  // Last slot of the top row: after the msg-popover-top-action providers, before the
  // question rows.
  const topStart = clientSrc.indexOf('key: "top-actions"');
  const providers = clientSrc.indexOf('getTopicItems("msg-popover-top-action")');
  const toggle = clientSrc.indexOf('key: "tool-toggle"');
  const segments = clientSrc.indexOf('key: "seg" + i');
  assert.ok(topStart > 0, "top row exists");
  assert.ok(providers > topStart, "providers render after the built-ins");
  assert.ok(toggle > providers, "fold action renders last");
  assert.ok(segments > toggle, "question rows follow the top row");
  // Label mirrors the card's current state; the icon names the offered action.
  assert.match(clientSrc, /view\.toolExpanded \? T\.collapse : T\.expand/);
  assert.match(clientSrc, /iconEl\(toolToggleIconName\(view\.toolExpanded\)\)/);
  // Close first (the popover's capture-phase outside-click guard would eat the synthetic
  // header click), then press the card's own toggle; never poke core state directly.
  assert.match(clientSrc, /const \{ root, button \} = view\.toolHost;\s*\n\s*view\.close\(\);\s*\n\s*if \(!root \|\| !button \|\| !root\.isConnected \|\| !button\.isConnected\) return;/);
  assert.match(clientSrc, /try \{ button\.click\(\); \}/);
  assert.doesNotMatch(clientSrc, /setToolCallExpanded/);
});