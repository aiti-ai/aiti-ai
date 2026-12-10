import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  authState,
  createToken,
  listTokens,
  revokeToken,
  verifyToken,
} from "../server/auth.ts";

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "aiti-gateway-auth-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("auth: empty store is open by default", () => {
  withTempDir((dir) => {
    const state = authState(dir, undefined);
    assert.equal(state.requireToken, false);
    assert.equal(state.source, "open");
  });
});

test("auth: requireToken flag closes an empty store", () => {
  withTempDir((dir) => {
    const state = authState(dir, true);
    assert.equal(state.requireToken, true);
    assert.equal(state.source, "config");
  });
});

test("auth: created token verifies, is listed without secrets, and revokes immediately", () => {
  withTempDir((dir) => {
    const created = createToken(dir, "unit-test");
    assert.match(created.token, /^aigw_[A-Za-z0-9_-]{16,}$/);

    const state = authState(dir, undefined);
    assert.equal(state.requireToken, true);
    assert.equal(state.source, "file");

    const row = verifyToken(dir, created.token);
    assert.ok(row);
    assert.equal(row.id, created.row.id);

    assert.equal(verifyToken(dir, "aigw_wrong"), null);

    const listed = listTokens(dir);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].hash, undefined);
    assert.equal(listed[0].salt, undefined);
    assert.equal(listed[0].name, "unit-test");

    assert.equal(revokeToken(dir, created.row.id), true);
    assert.equal(verifyToken(dir, created.token), null);
    assert.equal(revokeToken(dir, created.row.id), false, "second revoke is a no-op");
    // A token file that only holds revoked rows stays closed: revocation must not reopen the door.
    // Deleting tokens.json is the explicit way back to open mode.
    const afterRevoke = authState(dir, undefined);
    assert.equal(afterRevoke.requireToken, true);
    assert.equal(afterRevoke.tokens.length, 0);
  });
});

test("auth: env token is accepted and forces auth", () => {
  withTempDir((dir) => {
    const previous = process.env.AITI_MODEL_GATEWAY_TOKEN;
    process.env.AITI_MODEL_GATEWAY_TOKEN = "aigw_env_token_value";
    try {
      const state = authState(dir, undefined);
      assert.equal(state.requireToken, true);
      assert.equal(state.source, "env");
      assert.equal(verifyToken(dir, "aigw_env_token_value")?.id, "env");
      assert.equal(verifyToken(dir, "aigw_other"), null);
    } finally {
      if (previous === undefined) delete process.env.AITI_MODEL_GATEWAY_TOKEN;
      else process.env.AITI_MODEL_GATEWAY_TOKEN = previous;
    }
  });
});
