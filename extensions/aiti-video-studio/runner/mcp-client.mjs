/**
 * mcp-client.mjs — minimal MCP stdio client for the optional desktop driver.
 *
 * The computer-use MCP server exposes one tool (`computer`) with absolute screen
 * coordinates. system-runner maps os-* pointer/keyboard steps to it when
 * `system.driver: "mcp"`; window/process actions stay native so the driver only
 * replaces the input layer.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export class McpStdioClient {
  constructor({ command = "npx", args = ["--yes", "computer-use-mcp"], env = process.env, cwd = process.cwd(), timeoutMs = 20000 } = {}) {
    this.command = command;
    this.args = args;
    this.env = env;
    this.cwd = cwd;
    this.timeoutMs = timeoutMs;
    this.seq = 0;
    this.pending = new Map();
    this.child = null;
  }

  async start() {
    if (this.child) return;
    this.child = spawn(this.command, this.args, { cwd: this.cwd, env: this.env, stdio: ["pipe", "pipe", "pipe"] });
    this.child.stderr?.on("data", () => { /* MCP server logs are diagnostics only */ });
    const rl = createInterface({ input: this.child.stdout });
    rl.on("line", (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (!msg || msg.id === undefined) return;
      const p = this.pending.get(Number(msg.id));
      if (!p) return;
      this.pending.delete(Number(msg.id));
      if (msg.error) p.reject(new Error(String(msg.error.message || JSON.stringify(msg.error))));
      else p.resolve(msg.result);
    });
    this.child.once("error", (e) => this.failAll(e));
    this.child.once("close", (code) => this.failAll(new Error(`MCP server exited ${code}`)));
    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "aiti-video-studio", version: "0.3.0" },
    }, this.timeoutMs);
    this.notify("notifications/initialized", {});
  }

  request(method, params = {}, timeoutMs = this.timeoutMs) {
    if (!this.child) return Promise.reject(new Error("MCP client not started"));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`MCP ${method} timed out`)); }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      try { this.child.stdin?.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); }
      catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e); }
    });
  }

  notify(method, params = {}) {
    try { this.child?.stdin?.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n"); } catch { /* server gone */ }
  }

  async callTool(name, args = {}, timeoutMs = 60000) {
    const result = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    if (result?.isError) {
      const text = (result.content || []).map((c) => c?.text || "").join(" ").trim();
      throw new Error(text || `MCP tool ${name} failed`);
    }
    return result;
  }

  failAll(err) {
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
  }

  async close() {
    const child = this.child;
    this.child = null;
    this.failAll(new Error("MCP client closed"));
    if (!child) return;
    try { child.stdin?.end(); } catch { /* gone */ }
    try { child.kill("SIGTERM"); } catch { /* gone */ }
  }
}
