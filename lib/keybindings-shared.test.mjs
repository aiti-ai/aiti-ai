import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  KEYBINDINGS_MAX_ENTRIES,
  parseKeybindingsDocument,
  serializeKeybindings,
  validateKeybindingsDocument,
} from "./keybindings-shared.ts";
import { readKeybindings, writeKeybindings } from "./keybindings-store.ts";

test("a valid document round-trips", () => {
  const input = {
    version: 1,
    enabled: true,
    bindings: [
      { command: "composer.openModelSelector", key: "mod+alt+m" },
      { command: "-composer.focus" },
      { command: "", key: "mod+shift+m" },
      { command: "core.session.new", enabled: false },
      { command: "ext.aiti-x.reveal", mac: "ctrl+shift+f2", when: "platform == mac" },
    ],
  };
  const { doc, errors } = validateKeybindingsDocument(input);
  assert.deepEqual(errors, []);
  assert.equal(doc.bindings.length, 5);
  assert.equal(doc.bindings[0].key, "mod+alt+m");
  assert.equal(doc.bindings[3].enabled, false);
});

test("invalid entries are reported with their path and the whole document is refused", () => {
  const cases = [
    [{ bindings: [{ command: "x", key: "hyper+m" }] }, /hyper/],
    [{ bindings: [{ command: "x" }] }, /needs a chord/],
    [{ bindings: [{ command: "" }] }, /needs a chord/],
    [{ bindings: [{ command: 1, key: "ctrl+m" }] }, /command must be a string/],
    [{ bindings: [{ command: "x", key: "ctrl+m", when: 5 }] }, /when: must be a string/],
    [{ bindings: "nope" }, /bindings must be an array/],
    [{ version: 7, bindings: [] }, /unsupported version/],
  ];
  for (const [input, pattern] of cases) {
    const { errors } = validateKeybindingsDocument(input);
    assert.ok(errors.length > 0, `expected an error for ${JSON.stringify(input)}`);
    assert.match(errors.join(" "), pattern);
  }
});

test("a removal entry needs no chord, a bound one does", () => {
  assert.deepEqual(validateKeybindingsDocument({ bindings: [{ command: "-core.agent.stop" }] }).errors, []);
  assert.ok(validateKeybindingsDocument({ bindings: [{ command: "-" }] }).errors.length > 0);
});

test("too many entries are refused", () => {
  const bindings = Array.from({ length: KEYBINDINGS_MAX_ENTRIES + 1 }, (_, i) => ({ command: `c${i}`, key: "ctrl+m" }));
  assert.ok(validateKeybindingsDocument({ bindings }).errors.length > 0);
});

test("a corrupt file reads as empty and is flagged", () => {
  assert.deepEqual(parseKeybindingsDocument("{").corrupt, true);
  assert.deepEqual(parseKeybindingsDocument("[]").corrupt, true);
  assert.deepEqual(parseKeybindingsDocument(undefined).doc.bindings, []);
  // A valid JSON document with a bad entry is corrupt as a whole.
  assert.equal(parseKeybindingsDocument(JSON.stringify({ bindings: [{ command: "x" }] })).corrupt, true);
});

test("the store writes, reads back and sets a corrupt file aside", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-bindings-"));
  const path = join(dir, "pi-web-bindings.json");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(readKeybindings(path).bindings, []);
  const doc = { version: 1, enabled: false, bindings: [{ command: "composer.openModelSelector", key: "mod+alt+m" }] };
  const written = await writeKeybindings(doc, path);
  assert.deepEqual(written, doc);
  assert.equal(readKeybindings(path).enabled, false);

  writeFileSync(path, "{ not json");
  assert.deepEqual(readKeybindings(path).bindings, []);
  // The next write sets the broken file aside instead of overwriting it silently.
  await writeKeybindings(doc, path);
  const quarantined = readdirSync(dir).filter((name) => name.includes(".corrupt-"));
  assert.equal(quarantined.length, 1);
  assert.match(readFileSync(path, "utf8"), /composer\.openModelSelector/);
  assert.match(serializeKeybindings(doc), /"version": 1/);
});