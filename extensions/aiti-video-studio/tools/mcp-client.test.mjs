import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpStdioClient } from "../runner/mcp-client.mjs";

test("MCP stdio client initializes and calls a tool", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-mcp-"));
  const log = join(dir, "calls.jsonl");
  const c = new McpStdioClient({
    command: process.execPath,
    args: [join(import.meta.dirname, "fixtures", "mcp-echo.mjs")],
    env: { ...process.env, MCP_LOG: log },
    cwd: dir,
  });
  try {
    await c.start();
    await c.callTool("computer", { action: "left_click", coordinate: [10, 20] });
    assert.ok(existsSync(log));
    assert.deepEqual(JSON.parse(readFileSync(log, "utf8").trim()), { name: "computer", arguments: { action: "left_click", coordinate: [10, 20] } });
  } finally {
    await c.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
