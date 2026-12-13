/**
 * xfyun-bridge unit test - a loopback listener is not a trust boundary: a WS upgrade
 * must carry the per-instance token injected by the host middleware (header or query),
 * otherwise the connection is dropped.
 *
 * Run: node --test extensions/aiti-ai-input/xfyun-bridge.test.mjs
 * (Node 24 strips .ts types natively; no extra loader.)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureXfBridge, stopXfBridge, xfBridgeToken } from "./xfyun-bridge.ts";

/** Raw WS upgrade probe: resolves with the first response line (or "closed"). */
function probe(port, path, extraHeaders = "") {
  return new Promise((resolve) => {
    const s = net.connect(port, "127.0.0.1", () => {
      s.write(
        `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${extraHeaders}\r\n`,
      );
    });
    let buf = "";
    s.on("data", (d) => { buf += d.toString(); if (buf.includes("\r\n")) s.destroy(); });
    s.on("close", () => resolve(buf.split("\r\n")[0] || "closed"));
    s.on("error", () => { /* closed by the server = expected for a rejected upgrade */ });
    setTimeout(() => s.destroy(), 1000);
  });
}

test("the bridge rejects WS upgrades without its per-instance token", async () => {
  const r = await ensureXfBridge({ port: 0, configPath: join(tmpdir(), "xf-test-missing-config.json") });
  assert.equal(r.ok, true);
  const token = xfBridgeToken();
  assert.match(token, /^[a-f0-9]{48}$/, "192-bit hex token");
  try {
    assert.equal(await probe(r.port, "/ws/vad"), "closed");
    assert.equal(await probe(r.port, "/ws/vad", "X-Aiti-Xf-Bridge-Token: wrong\r\n"), "closed");
    assert.match(await probe(r.port, "/ws/vad", `X-Aiti-Xf-Bridge-Token: ${token}\r\n`), /^HTTP\/1\.1 101/);
    assert.match(await probe(r.port, `/ws/vad?__xf_token=${token}`), /^HTTP\/1\.1 101/);
  } finally {
    stopXfBridge();
  }
});
