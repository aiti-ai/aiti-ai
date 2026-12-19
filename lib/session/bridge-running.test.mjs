import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getBridgeOwnedSessionIds } from "./bridge-running.ts";

// getBridgeOwnedSessionIds resolves the registry path at call time, so PI_BRIDGE_REGISTRY can
// point each test at a temp file. The dead-pid fixture uses a real (already exited) pid: liveness
// is checked with process.kill(pid, 0), which cannot be faked from outside the module.

function withRegistry(body, fn) {
  const dir = mkdtempSync(join(tmpdir(), "bridge-running-test-"));
  const file = join(dir, "bridge-registry.json");
  if (body !== null) writeFileSync(file, JSON.stringify(body));
  const prev = process.env.PI_BRIDGE_REGISTRY;
  process.env.PI_BRIDGE_REGISTRY = file;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.PI_BRIDGE_REGISTRY;
    else process.env.PI_BRIDGE_REGISTRY = prev;
    rmSync(dir, { recursive: true, force: true });
  }
}

const FLAT = "/tmp/agents/--tmp-proj--/2026-12-19T06-15-09-044Z_11111111-2222-4333-8444-555555555555.jsonl";
const NESTED = "/tmp/agents/--tmp-proj--/2026-12-18T11-46-38-419Z_a6596d19-a725-4eab-9afd-c16fd57e01a3/0957dd92-7d8c-4329-a124-823ebe215e1a/run-0/session.jsonl";

test("live-pid flat entry yields its derived session id", () => {
  withRegistry({ [FLAT]: { socket: "/tmp/s1", pid: process.pid } }, () => {
    assert.deepEqual(getBridgeOwnedSessionIds(), ["11111111-2222-4333-8444-555555555555"]);
  });
});

test("dead-pid entries are filtered out (ownership ended)", () => {
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  withRegistry({ [FLAT]: { socket: "/tmp/s1", pid: dead } }, () => {
    assert.deepEqual(getBridgeOwnedSessionIds(), []);
  });
});

test("nested subagent paths have no derivable id and are skipped", () => {
  withRegistry({ [NESTED]: { socket: "/tmp/s2", pid: process.pid } }, () => {
    assert.deepEqual(getBridgeOwnedSessionIds(), []);
  });
});

test("missing registry file yields an empty list", () => {
  withRegistry(null, () => {
    assert.deepEqual(getBridgeOwnedSessionIds(), []);
  });
});

test("malformed entries (no socket / no pid) are skipped, valid ones kept", () => {
  withRegistry(
    {
      "/tmp/x/a_11111111-2222-4333-8444-555555555555.jsonl": { pid: process.pid },
      "/tmp/x/b_22222222-3333-4444-8555-666666666666.jsonl": { socket: "", pid: process.pid },
      [FLAT]: { socket: "/tmp/s3", pid: process.pid },
    },
    () => {
      assert.deepEqual(getBridgeOwnedSessionIds(), ["11111111-2222-4333-8444-555555555555"]);
    },
  );
});
