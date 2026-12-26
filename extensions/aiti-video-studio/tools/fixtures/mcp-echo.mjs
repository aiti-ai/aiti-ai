/** Minimal MCP stdio server used by the computer-use driver tests. */
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";

const log = process.env.MCP_LOG || "";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "1" } } });
    return;
  }
  if (msg.method === "tools/call") {
    if (log) appendFileSync(log, JSON.stringify(msg.params) + "\n");
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok" }] } });
  }
});
