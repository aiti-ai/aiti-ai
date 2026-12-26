import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  registryCredentialRows, setProviderVaultAlias, writeRegistry,
} from "../server/generation-registry.ts";

function setup() {
  const configDir = mkdtempSync(join(tmpdir(), "vs-genprov-vault-"));
  writeRegistry(configDir, {
    version: 1,
    providers: {
      mock: { models: [{ id: "card", kind: "image" }] },
      pollinations: { baseUrl: "https://image.pollinations.ai/prompt", models: [{ id: "flux", kind: "image" }] },
      zhipu: {
        baseUrl: "https://open.bigmodel.cn/api/paas/v4",
        apiKeyEnv: "AITI_VS_TEST_ENV",
        models: [{ id: "cogview-3-flash", kind: "image" }],
      },
    },
  });
  return configDir;
}

test("credential rows never expose values and flag a missing vault alias", () => {
  const configDir = setup();
  const rows = registryCredentialRows(configDir, { vaultAliases: ["other-key"], env: {} });
  const zhipu = rows.find((r) => r.provider === "zhipu");
  assert.equal(zhipu.source, "env");
  assert.equal(zhipu.envName, "AITI_VS_TEST_ENV");
  assert.equal(zhipu.envPresent, false);
  assert.equal(zhipu.ready, false);
  assert.match(zhipu.notes.join(" "), /not set/);

  const poll = rows.find((r) => r.provider === "pollinations");
  assert.equal(poll.ready, true, "anonymous providers need no credential");
  assert.equal(rows.find((r) => r.provider === "mock").ready, true);
  // No field may carry a value-like string for a secret.
  for (const r of rows) assert.ok(!("apiKey" in r) && !("value" in r));
});

test("use-vault refuses an alias that is not in the vault", () => {
  const configDir = setup();
  const bad = setProviderVaultAlias(configDir, "zhipu", "zhipu-key", { vaultAliases: ["other-key"] });
  assert.equal(bad.ok, false);
  assert.match(String(bad.error), /not in the vault/);
  assert.match(String(bad.error), /\/vault add zhipu-key/);
});

test("use-vault switches a provider to the alias and drops the env fallback", () => {
  const configDir = setup();
  const ok = setProviderVaultAlias(configDir, "zhipu", "vault:zhipu-key", { vaultAliases: ["zhipu-key"] });
  assert.equal(ok.ok, true, ok.error);
  const entry = JSON.parse(readFileSync(join(configDir, "generation-providers.json"), "utf8")).providers.zhipu;
  assert.equal(entry.apiKeyVault, "zhipu-key");
  assert.equal("apiKeyEnv" in entry, false, "only one credential source may remain");
  // Same provider, now resolvable from the vault.
  const rows = registryCredentialRows(configDir, { vaultAliases: ["zhipu-key"], env: {} });
  const zhipu = rows.find((r) => r.provider === "zhipu");
  assert.equal(zhipu.source, "vault");
  assert.equal(zhipu.vaultPresent, true);
  assert.equal(zhipu.ready, true);
});

test("unknown provider is rejected", () => {
  const configDir = setup();
  const r = setProviderVaultAlias(configDir, "nope", "x", { vaultAliases: ["x"] });
  assert.equal(r.ok, false);
  assert.match(String(r.error), /unknown provider/);
});
