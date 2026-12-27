import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseKeybindingDeclarations, parsePiWebManifest, readPiWebManifest } from "./pi-web-manifest.ts";

test("a well-formed keybinding list is normalized", () => {
  const { bindings, diagnostics } = parseKeybindingDeclarations([
    { command: "composer.openModelSelector", key: "mod+shift+m", when: " !terminalFocus ", title: "i18n:k" },
    { command: "ext.aiti-x.reveal", mac: "ctrl+shift+f2", win: "shift+f2", repeat: true },
  ]);
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(bindings[0], {
    command: "composer.openModelSelector", key: "mod+shift+m", when: "!terminalFocus", title: "i18n:k",
  });
  assert.equal(bindings[1].mac, "ctrl+shift+f2");
  assert.equal(bindings[1].repeat, true);
});

test("junk entries are skipped one by one, never failing the list", () => {
  const { bindings, diagnostics } = parseKeybindingDeclarations([
    { key: "ctrl+m" },
    { command: "", key: "ctrl+m" },
    { command: "x" },
    { command: "y", when: 3 },
    "nope",
    { command: "z", key: "ctrl+m" },
  ]);
  assert.equal(bindings.length, 1);
  assert.equal(bindings[0].command, "z");
  assert.equal(diagnostics.length, 5);
});

test("a missing keybindings field is an empty list, not an error", () => {
  assert.deepEqual(parseKeybindingDeclarations(undefined).bindings, []);
  assert.deepEqual(parseKeybindingDeclarations(null).bindings, []);
  assert.equal(parseKeybindingDeclarations({ command: "x", key: "ctrl+m" }).diagnostics.length, 1);
});

test("the manifest still parses when a package declares keybindings", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-web-manifest-"));
  const t = (name) => join(root, name);
  try {
    mkdirSync(t("web"), { recursive: true });
    writeFileSync(t("web/index.ts"), "export default {}");
    const pkg = {
      name: "@aiti-ai/aiti-kb-test",
      piWeb: {
        protocol: "1.0",
        extensions: [{ id: "aiti-kb-test", entry: "./web/index.ts" }],
        keybindings: [{ command: "composer.openModelSelector", key: "mod+shift+m" }],
      },
    };
    writeFileSync(t("package.json"), JSON.stringify(pkg));
    const manifest = parsePiWebManifest(pkg, root);
    assert.ok(manifest);
    // The keybinding list is parsed by the registry (readPackageInfo), not by the
    // identification manifest; the manifest must simply not choke on it.
    assert.equal(manifest.entries.length, 1);
    assert.deepEqual(manifest.diagnostics, []);
    assert.ok(readPiWebManifest(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});