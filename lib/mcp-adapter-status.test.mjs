import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  forgetMcpAdapterRuntimeSnapshot,
  latestMcpAdapterRuntimeSnapshot,
  recordMcpAdapterRuntimeSnapshot,
  resetMcpAdapterRuntimeSnapshotsForTest,
} = await jiti.import("./mcp-adapter-status.ts");

test("adapter runtime snapshots are sanitized, project-preferred and forgotten with the session", () => {
  resetMcpAdapterRuntimeSnapshotsForTest();
  recordMcpAdapterRuntimeSnapshot("s1", "/a", {
    servers: [{ name: "demo", status: "connected", toolCount: 2, directToolCount: 1, listenState: "active", extra: "not-kept" }],
    totalTools: 2,
    connectedCount: 1,
  });
  recordMcpAdapterRuntimeSnapshot("bad", "/a", { servers: "nope" });
  assert.equal(latestMcpAdapterRuntimeSnapshot("/a")?.servers[0].name, "demo");
  assert.equal(latestMcpAdapterRuntimeSnapshot("/a")?.servers[0].toolCount, 2);
  assert.equal("extra" in (latestMcpAdapterRuntimeSnapshot("/a")?.servers[0] ?? {}), false);
  assert.equal(latestMcpAdapterRuntimeSnapshot("/a")?.totalTools, 2);

  recordMcpAdapterRuntimeSnapshot("s2", "/b", {
    servers: [{ name: "other", status: "failed", toolCount: 0, blockedReason: "blocked" }],
  });
  assert.equal(latestMcpAdapterRuntimeSnapshot("/a")?.sessionId, "s1");
  assert.equal(latestMcpAdapterRuntimeSnapshot("/b")?.sessionId, "s2");
  forgetMcpAdapterRuntimeSnapshot("s1");
  assert.equal(latestMcpAdapterRuntimeSnapshot("/a")?.sessionId, "s2", "no matching project falls back to the latest snapshot");
  resetMcpAdapterRuntimeSnapshotsForTest();
});
