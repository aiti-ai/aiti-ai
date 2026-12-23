/**
 * aiti-qoder-agent — Qoder CLI settings.json per-model context-window preference tests.
 *
 * Pins the lever ACP does not expose: `model.preferences["qoder/<key>"].contextWindow`
 * (flat token count, matching the CLI's own writer), plus the catalog `context_config`
 * window choices and feature-spec parsing.
 *
 * Run: node --experimental-strip-types --test extensions/aiti-qoder-agent/qoder-settings.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sandbox = mkdtempSync(join(tmpdir(), "qoder-settings-"));
test.after(() => { rmSync(sandbox, { recursive: true, force: true }); });

const {
  contextWindowChoices, defaultContextWindow, parseContextWindowSpec, qoderSettingsPath,
  readConfiguredContextWindow, resolveContextWindowTokens, writeConfiguredContextWindow,
} = await import("./qoder-settings.ts");

const MODEL = {
  key: "dfmodel",
  max_input_tokens: 180000,
  context_config: {
    "1M": { token_count: 1000000 },
    "200K": { token_count: 200000, is_default: true },
    "400K": { token_count: 400000 },
  },
};

test("catalog context_config → sorted windows + default", () => {
  assert.deepEqual(contextWindowChoices(MODEL), [200000, 400000, 1000000]);
  assert.equal(defaultContextWindow(MODEL), 200000);
  assert.deepEqual(contextWindowChoices({ available_context_windows: [200000, 1000000] }), [200000, 1000000]);
  assert.deepEqual(contextWindowChoices({ max_input_tokens: 128000 }), [128000]);
  assert.deepEqual(contextWindowChoices(null), []);
});

test("parse/resolve feature spec (auto/200K/400K/1M/max)", () => {
  assert.equal(parseContextWindowSpec(""), "auto");
  assert.equal(parseContextWindowSpec(" auto "), "auto");
  assert.equal(parseContextWindowSpec("MAX"), "max");
  assert.equal(parseContextWindowSpec("1M"), 1000000);
  assert.equal(parseContextWindowSpec("400k"), 400000);
  assert.equal(parseContextWindowSpec("200000"), 200000);
  assert.equal(parseContextWindowSpec("bogus"), undefined);

  assert.equal(resolveContextWindowTokens("auto", MODEL), undefined);
  assert.equal(resolveContextWindowTokens("max", MODEL), 1000000);
  assert.equal(resolveContextWindowTokens(1000000, MODEL), 1000000);
  assert.equal(resolveContextWindowTokens(400000, MODEL), 400000);
  assert.equal(resolveContextWindowTokens(300000, MODEL), undefined, "not an offered window");
  assert.equal(resolveContextWindowTokens(400000, undefined), 400000, "no catalog entry: accept numeric spec");
  assert.equal(resolveContextWindowTokens("max", undefined), undefined, "no catalog entry: max unresolvable");
});

test("write/read: flat contextWindow keyed qoder/<model>, preserves the rest of settings.json", () => {
  const home = join(sandbox, "home-cn");
  mkdirSync(join(home, ".qoder-cn"), { recursive: true });
  const file = qoderSettingsPath("cn", { home });
  assert.equal(file, join(home, ".qoder-cn", "settings.json"));
  writeFileSync(file, JSON.stringify({
    model: {
      name: "dfmodel",
      preferences: {
        "qoder/zhipu/glm5.3-flash-cp": { reasoning: { enabled: true, effort: "max" }, contextWindow: 1000000 },
      },
    },
    mcpServers: { keep: { command: "x" } },
  }, null, 2) + "\n");

  const res = writeConfiguredContextWindow("cn", "dfmodel", 1000000, { home });
  assert.equal(res.changed, true);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(saved.model.name, "dfmodel");
  assert.deepEqual(saved.model.preferences["qoder/dfmodel"], { contextWindow: 1000000 });
  assert.equal(saved.model.preferences["qoder/dfmodel"].context, undefined, "CLI persists flat, not nested context");
  assert.equal(saved.model.preferences["qoder/zhipu/glm5.3-flash-cp"].contextWindow, 1000000, "other model untouched");
  assert.deepEqual(saved.mcpServers, { keep: { command: "x" } }, "unrelated settings intact");
  assert.equal(readConfiguredContextWindow("cn", "dfmodel", { home }), 1000000);
  assert.equal(readConfiguredContextWindow("cn", "missing", { home }), undefined);

  assert.equal(writeConfiguredContextWindow("cn", "dfmodel", 1000000, { home }).changed, false, "idempotent");
});

test("write null removes only the managed window and keeps sibling preferences", () => {
  const home = join(sandbox, "home-remove");
  const file = qoderSettingsPath("intl", { home });
  assert.equal(file, join(home, ".qoder", "settings.json"));
  writeConfiguredContextWindow("intl", "qfmodel", 400000, { home });
  const saved0 = JSON.parse(readFileSync(file, "utf8"));
  saved0.model.preferences["qoder/qfmodel"].reasoning = { enabled: true, effort: "high" };
  writeFileSync(file, JSON.stringify(saved0, null, 2) + "\n");

  const res = writeConfiguredContextWindow("intl", "qfmodel", null, { home });
  assert.equal(res.changed, true);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(saved.model.preferences["qoder/qfmodel"].contextWindow, undefined);
  assert.deepEqual(saved.model.preferences["qoder/qfmodel"].reasoning, { enabled: true, effort: "high" });
  assert.equal(readConfiguredContextWindow("intl", "qfmodel", { home }), undefined);

  const onlyWindow = join(sandbox, "home-remove-empty");
  writeConfiguredContextWindow("intl", "qfmodel", 400000, { home: onlyWindow });
  writeConfiguredContextWindow("intl", "qfmodel", null, { home: onlyWindow });
  const saved2 = JSON.parse(readFileSync(qoderSettingsPath("intl", { home: onlyWindow }), "utf8"));
  assert.equal(saved2.model?.preferences?.["qoder/qfmodel"], undefined, "empty entry removed");
});

test("configDir (QODER_CONFIG_DIR) overrides the variant home directory", () => {
  const dir = join(sandbox, "isolated-config");
  writeConfiguredContextWindow("cn", "auto", 200000, { configDir: dir });
  assert.equal(qoderSettingsPath("cn", { configDir: dir }), join(dir, "settings.json"));
  assert.equal(readConfiguredContextWindow("cn", "auto", { configDir: dir }), 200000);
});

test("malformed settings.json is refused, never overwritten", () => {
  const home = join(sandbox, "home-bad");
  mkdirSync(join(home, ".qoder-cn"), { recursive: true });
  const file = qoderSettingsPath("cn", { home });
  writeFileSync(file, "{ not json");
  assert.throws(() => writeConfiguredContextWindow("cn", "dfmodel", 1000000, { home }));
  assert.equal(readFileSync(file, "utf8"), "{ not json");
});
