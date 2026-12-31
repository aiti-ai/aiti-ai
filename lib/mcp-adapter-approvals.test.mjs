import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  hashMcpAdapterDefinition,
  mcpAdapterApprovalScope,
  mcpAdapterApprovalState,
  readMcpAdapterApprovals,
} = await jiti.import("./mcp-adapter-approvals.ts");

test("approval hash is canonical and approval state follows trust, policy and stored hashes", async () => {
  const a = hashMcpAdapterDefinition({ command: "node", args: ["x"], env: { B: "2", A: "1" } });
  const b = hashMcpAdapterDefinition({ env: { A: "1", B: "2" }, args: ["x"], command: "node" });
  assert.equal(a, b);
  assert.notEqual(a, hashMcpAdapterDefinition({ command: "node", args: ["y"] }));

  const root = await mkdtemp(join(tmpdir(), "pi-web-adapter-approvals-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  await mkdir(agentDir, { recursive: true });
  await mkdir(cwd, { recursive: true });
  try {
    const scope = mcpAdapterApprovalScope(cwd);
    await writeFile(join(agentDir, "mcp-project-approvals.json"), JSON.stringify({
      version: 1,
      approvals: [{ projectRoot: scope, serverName: "demo", definitionHash: a, approvedAt: "2026-12-30T00:00:00.000Z" }],
    }));
    const records = readMcpAdapterApprovals(agentDir);
    assert.equal(records.length, 1);
    assert.equal(mcpAdapterApprovalState({ trusted: false, records, scope, name: "demo", definitionHash: a }), "untrusted");
    assert.equal(mcpAdapterApprovalState({ trusted: true, records, scope, name: "demo", definitionHash: a }), "approved");
    assert.equal(mcpAdapterApprovalState({ trusted: true, records, scope, name: "demo", definitionHash: hashMcpAdapterDefinition({ command: "node", args: ["y"] }) }), "required");
    assert.equal(mcpAdapterApprovalState({ trusted: true, serverPolicy: "allow", records: [], scope, name: "demo" }), "approved");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
