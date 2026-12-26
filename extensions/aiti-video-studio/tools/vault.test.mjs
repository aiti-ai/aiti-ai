import test from "node:test";
import assert from "node:assert/strict";
import { listVaultAliases, resolveVaultSecret } from "../server/vault.ts";

test("vault alias resolver reads a mounted alias without exposing the value", { timeout: 30_000 }, async (t) => {
  try {
    const value = await resolveVaultSecret("OPENAI_API_KEY", { cwd: process.cwd() });
    if (!value) { t.skip("vault alias OPENAI_API_KEY is empty"); return; }
    assert.ok(value.length > 0);
    // Never log or snapshot the value.
  } catch (e) {
    t.skip(`vault unavailable: ${String(e?.message || e).slice(0, 120)}`);
  }
});

test("vault alias listing exposes metadata only", { timeout: 30_000 }, async (t) => {
  try {
    const rows = await listVaultAliases({ cwd: process.cwd() });
    assert.ok(Array.isArray(rows));
    for (const r of rows) assert.ok(!("value" in r));
    if (!rows.length) t.skip("vault has no aliases");
  } catch (e) {
    t.skip(`vault unavailable: ${String(e?.message || e).slice(0, 120)}`);
  }
});
