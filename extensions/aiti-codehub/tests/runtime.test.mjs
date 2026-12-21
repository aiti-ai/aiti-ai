import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getStore, shutdown, startup } from "../server/runtime.ts";

test("storage survives a reload: stale agent tool closures still resolve a store", () => {
  const root = mkdtempSync(join(tmpdir(), "codehub-runtime-"));
  try {
    startup({ configDir: join(root, "config"), stateDir: join(root, "state"), cacheDir: join(root, "cache") });
    assert.equal(getStore().dirs.configDir, join(root, "config"));

    // Hot reload = shutdown of the old module instance + startup of a new one.
    // Live sessions keep the old tools (agentTools are not re-injected), so the
    // old instance must keep serving instead of throwing.
    shutdown();
    assert.doesNotThrow(() => getStore());
    assert.equal(getStore().dirs.stateDir, join(root, "state"));
  } finally {
    shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});
