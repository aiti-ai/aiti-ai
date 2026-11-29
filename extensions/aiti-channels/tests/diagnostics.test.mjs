/**
 * aiti-channels · diagnostics 单测
 *
 * Covers what the panel promises: config problems (placeholder credentials,
 * invalid ports, empty projects) and log problems (auth failures attributed to
 * the project that never connected, bind errors, panics) become explicit items
 * instead of silent behavior.
 *
 * Run: node --experimental-strip-types --test tests/diagnostics.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const { configDiagnostics, runtimeDiagnostics, collectDiagnostics } = await import("../lib/diagnostics.ts");

function cfg(projects) {
  return { path: "/tmp/x.toml", raw: "", apiAddr: "", management: {}, bridge: {}, logLevel: "info", projects };
}

test("config: placeholder credentials are errors", () => {
  const items = configDiagnostics(cfg([
    { name: "demo", agentType: "piweb", agentOptions: {}, platforms: [{ type: "dingtalk", options: { client_id: "1", client_secret: "1", agent_id: "1" } }] },
  ]));
  const fields = items.filter((i) => i.code === "config.placeholder").map((i) => i.params.field).sort();
  assert.deepEqual(fields, ["agent_id", "client_id", "client_secret"]);
  assert.ok(items.filter((i) => i.code === "config.placeholder").every((i) => i.params.value === "1"));
  assert.ok(items.every((i) => i.level === "error"));
  assert.equal(items[0].scope, "demo · dingtalk");
});

test("config: required fields missing vs present", () => {
  const missing = configDiagnostics(cfg([
    { name: "p", agentType: "piweb", agentOptions: {}, platforms: [{ type: "dingtalk", options: {} }] },
  ]));
  assert.ok(missing.some((i) => i.code === "config.missing" && i.params.field === "client_id"));
  const ok = configDiagnostics(cfg([
    { name: "p", agentType: "piweb", agentOptions: {}, platforms: [{ type: "dingtalk", options: { client_id: "dingabc123", client_secret: "s3cret-value", agent_id: "4338389326" } }] },
  ]));
  assert.deepEqual(ok, []);
});

test("config: invalid listen port is an error", () => {
  const items = configDiagnostics(cfg([
    { name: "line-proj", agentType: "piweb", agentOptions: {}, platforms: [{ type: "line", options: { channel_secret: "abc", channel_token: "def", port: "3" } }] },
  ]));
  const port = items.find((i) => i.code === "config.port");
  assert.ok(port, JSON.stringify(items));
  assert.equal(port.params.value, "3");
  assert.equal(port.scope, "line-proj · line");
});

test("config: empty project and duplicate names are warnings", () => {
  const items = configDiagnostics(cfg([
    { name: "dup", agentType: "piweb", agentOptions: {}, platforms: [] },
    { name: "dup", agentType: "piweb", agentOptions: {}, platforms: [] },
  ]));
  assert.equal(items.filter((i) => i.code === "config.no-platforms").length, 2);
  assert.equal(items.filter((i) => i.code === "config.duplicate-project").length, 1);
  assert.ok(items.every((i) => i.level === "warn"));
});

test("runtime: auth failures report count and time only (no attribution)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-diag-"));
  const log = path.join(dir, "cc-connect.log");
  fs.writeFileSync(log, [
    'time=2026-11-29T01:00:01.000+08:00 level=INFO msg="dingtalk: stream connected" client_id=dinggood123',
    'time=2026-11-29T01:00:02.000+08:00 level=WARN msg="dingtalk: stream disconnected, reconnecting" error="{\\"code\\":\\"authFailed\\"}"',
    'time=2026-11-29T01:00:05.000+08:00 level=WARN msg="dingtalk: stream disconnected, reconnecting" error="{\\"code\\":\\"authFailed\\"}"',
  ].join("\n"));
  const items = runtimeDiagnostics(log, cfg([
    { name: "good", agentType: "piweb", agentOptions: {}, platforms: [{ type: "dingtalk", options: { client_id: "dinggood123", client_secret: "s", agent_id: "1" } }] },
    { name: "junk", agentType: "piweb", agentOptions: {}, platforms: [{ type: "dingtalk", options: { client_id: "dingjunk456", client_secret: "s", agent_id: "1" } }] },
  ]));
  const auth = items.find((i) => i.code === "runtime.dingtalk-auth");
  assert.ok(auth, JSON.stringify(items));
  assert.equal(auth.level, "error");
  assert.equal(auth.params.count, 2);
  assert.match(auth.params.last, /^2026-11-29T01:00:05/);
  assert.equal(auth.scope, undefined, "which bot failed is not in the log — do not claim it");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("runtime: bind failures, panics and other ERROR lines surface", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-diag-"));
  const log = path.join(dir, "cc-connect.log");
  fs.writeFileSync(log, [
    'time=2026-11-29T14:10:46.572+08:00 level=ERROR msg="line: server error" error="listen tcp :3: bind: permission denied"',
    'time=2026-11-29T14:10:47.000+08:00 level=ERROR msg="save session failed"',
    'time=2026-11-29T14:10:48.000+08:00 level=ERROR msg="save session failed"',
  ].join("\n"));
  const items = runtimeDiagnostics(log, cfg([]));
  assert.ok(items.some((i) => i.code === "runtime.bind" && i.level === "error"));
  const grouped = items.find((i) => i.code === "runtime.error");
  assert.ok(grouped, JSON.stringify(items));
  assert.equal(grouped.level, "warn");
  assert.equal(grouped.params.count, 2);
  assert.match(String(grouped.params.msg), /save session failed/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("collect: counts errors and warnings, tolerates a missing log", () => {
  const rep = collectDiagnostics(cfg([
    { name: "p", agentType: "piweb", agentOptions: {}, platforms: [{ type: "dingtalk", options: { client_id: "1" } }] },
  ]), "/nonexistent/cc-connect.log");
  assert.ok(rep.errors >= 1);
  assert.equal(rep.items.length, rep.errors + rep.warnings);
  const empty = collectDiagnostics(null, "/nonexistent/cc-connect.log");
  assert.deepEqual(empty, { items: [], errors: 0, warnings: 0 });
});

test("runtime: only the current run counts (errors before the last start are ignored)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-diag-"));
  const log = path.join(dir, "cc-connect.log");
  fs.writeFileSync(log, [
    'time=2026-11-29T10:00:00.000+08:00 level=WARN msg="dingtalk: stream disconnected, reconnecting" error="{\\"code\\":\\"authFailed\\"}"',
    'time=2026-11-29T14:19:56.246+08:00 level=INFO msg="cc-connect is running" projects=3',
    'time=2026-11-29T14:20:00.000+08:00 level=INFO msg="platform ready" project=aiti-ai platform=dingtalk',
  ].join("\n"));
  assert.deepEqual(runtimeDiagnostics(log, cfg([])), []);
  fs.rmSync(dir, { recursive: true, force: true });
});
