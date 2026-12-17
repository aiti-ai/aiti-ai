// Vault search: the masked token seen in a chat must lead back to its alias.
//
// The client derives the token locally (no runtime dependency on a newer core in the
// shared root), so this test pins that derivation against @aiti-ai/secret-mask-core's
// fnv1a and exercises the filter itself (alias / desc / tags / scope / token).
import assert from "node:assert/strict";
import { test } from "node:test";
import { fnv1a as coreFnv1a } from "@aiti-ai/secret-mask-core";

const client = await import("../client/src/aiti-secret-vault-client.mjs");

const entries = [
  { alias: "openai-key", scope: "global", desc: "OpenAI prod", tags: ["llm"] },
  { alias: "db-pass", scope: "project", desc: "postgres", tags: ["db", "prod"] },
];
const aliases = (rows) => rows.map((e) => e.alias);

test("token derivation matches the core placeholder digest", () => {
  for (const alias of ["openai-key", "db-pass", "auto-secret-1a2b3c4d"]) {
    assert.equal(client.vaultToken(alias), "rsec_" + coreFnv1a("vault:" + alias).slice(0, 8));
  }
});

test("search matches alias, description, tag and scope", () => {
  assert.deepEqual(aliases(client.filterVaultEntries(entries, "openai")), ["openai-key"]);
  assert.deepEqual(aliases(client.filterVaultEntries(entries, "postgres")), ["db-pass"]);
  assert.deepEqual(aliases(client.filterVaultEntries(entries, "prod")), ["openai-key", "db-pass"]);
  assert.deepEqual(aliases(client.filterVaultEntries(entries, "project")), ["db-pass"]);
});

test("a pasted token finds its alias — bare or inside a longer line", () => {
  const token = client.vaultToken("db-pass");
  assert.deepEqual(aliases(client.filterVaultEntries(entries, token)), ["db-pass"]);
  assert.deepEqual(aliases(client.filterVaultEntries(entries, "Authorization: Bearer " + token)), ["db-pass"]);
});

test("a partial token matches by prefix, an unknown one matches nothing", () => {
  const frag = client.vaultToken("openai-key").slice(0, 9); // prefix + two hex chars
  assert.ok(aliases(client.filterVaultEntries(entries, frag)).includes("openai-key"));
  const unknown = "rsec_" + "f".repeat(8);
  assert.deepEqual(aliases(client.filterVaultEntries(entries, unknown)), []);
});

test("a legacy v1 placeholder resolves to its alias", () => {
  assert.deepEqual(aliases(client.filterVaultEntries(entries, "[REDACTED:db-pass]")), ["db-pass"]);
});

test("an empty query keeps every row", () => {
  assert.equal(client.filterVaultEntries(entries, "   ").length, entries.length);
});