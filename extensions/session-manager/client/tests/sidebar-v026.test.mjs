/**
 * session-manager sidebar parity with the maintained host baseline:
 * upstream-visible row affordances land in the default takeover instead of the fallback.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const row = await readFile(new URL("../src/sidebar/session-row.tsx", import.meta.url), "utf8");
const content = await readFile(new URL("../src/sidebar-content.tsx", import.meta.url), "utf8");
const menus = await readFile(new URL("../src/row-menu.tsx", import.meta.url), "utf8");
const manifest = await readFile(new URL("../../index.ts", import.meta.url), "utf8");

test("selected rows use the shared selected-row fill without an accent bar", () => {
  assert.match(row, /isSelected \? "var\(--bg-selected-row, var\(--bg-selected\)\)"/);
  assert.match(row, /borderLeft: confirmDelete\s*\n\s*\? "2px solid var\(--danger, #ef4444\)"\s*\n\s*: "2px solid transparent"/);
});

test("New names Ctrl+Alt+N in its tooltip and accessibility shortcut", () => {
  assert.match(content, /\$\{t\("sidebar\.newSessionTitle", \{ path: cwdState \}\)\} \(Ctrl\+Alt\+N\)/);
  assert.match(content, /aria-keyshortcuts="Control\+Alt\+N"/);
  assert.match(content, /data-aiti-shortkey="core\.session\.new"/);
});

test("row menu copies the session ID between Insert into chat and Related docs", () => {
  const insert = menus.indexOf('key: "insert-into-chat"');
  const copy = menus.indexOf('key: "copy-id"');
  const docs = menus.indexOf('key: "related-docs"');
  assert.ok(insert >= 0 && copy > insert && docs > copy);
  assert.match(menus, /copyText\(id\)/);
  assert.equal(manifest.split('"sm.copyId"').length - 1, 3);
  assert.equal(manifest.split('"sm.copyFailed"').length - 1, 3);
});
