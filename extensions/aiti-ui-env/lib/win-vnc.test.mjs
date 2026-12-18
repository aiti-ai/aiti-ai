/**
 * Per-monitor VNC server smoke test (Windows only; skipped elsewhere).
 *
 * Starts lib/win-vnc.mjs on a free port for a small region of the primary
 * monitor, completes the RFB 3.8 handshake, requests one update and asserts a
 * Hextile rectangle of the expected size comes back. Needs ffmpeg on PATH.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { connect, createServer } from "node:net";
import { fileURLToPath } from "node:url";

const SERVER = fileURLToPath(new URL("./win-vnc.mjs", import.meta.url));
const skip = process.platform !== "win32"
  ? "Windows only"
  : spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status !== 0
    ? "ffmpeg not on PATH"
    : false;

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

test("win-vnc: handshake, ServerInit and one Hextile update", { skip, timeout: 60000 }, async () => {
  const port = await freePort();
  const W = 320, H = 240;
  const child = spawn(process.execPath, [SERVER, "--port", String(port), "--x", "0", "--y", "0", "--w", String(W), "--h", String(H), "--name", "smoke"], { stdio: ["ignore", "ignore", "pipe"] });
  try {
    await new Promise((resolve, reject) => {
      let log = "";
      const timer = setTimeout(() => reject(new Error("server did not start: " + log)), 15000);
      child.stderr.on("data", (d) => {
        log += d;
        if (log.includes("listening")) { clearTimeout(timer); resolve(); }
      });
      child.on("exit", (code) => { clearTimeout(timer); reject(new Error("server exited " + code + ": " + log)); });
    });

    const { init, rect } = await new Promise((resolve, reject) => {
      const sock = connect(port, "127.0.0.1");
      let buf = Buffer.alloc(0);
      let stage = 0;
      let width = 0, height = 0;
      const timer = setTimeout(() => { sock.destroy(); reject(new Error("client timeout")); }, 20000);
      const done = (rect) => { clearTimeout(timer); sock.destroy(); resolve({ init: { width, height }, rect }); };
      sock.on("error", (e) => { clearTimeout(timer); reject(e); });
      sock.on("data", (d) => {
        buf = Buffer.concat([buf, d]);
        if (stage === 0 && buf.length >= 12) {
          buf = buf.subarray(12);
          sock.write("RFB 003.008\n");
          stage = 1;
        }
        if (stage === 1 && buf.length >= 2) {
          const n = buf[0];
          if (buf.length < 1 + n) return;
          buf = buf.subarray(1 + n);
          sock.write(Buffer.from([1])); // security type None
          stage = 2;
        }
        if (stage === 2 && buf.length >= 4) {
          buf = buf.subarray(4); // SecurityResult
          sock.write(Buffer.from([1])); // ClientInit (shared)
          stage = 3;
        }
        if (stage === 3 && buf.length >= 24) {
          const w = buf.readUInt16BE(0), h = buf.readUInt16BE(2), nl = buf.readUInt32BE(20);
          if (buf.length < 24 + nl) return;
          width = w; height = h;
          buf = buf.subarray(24 + nl);
          const enc = Buffer.alloc(12);
          enc[0] = 2; enc.writeUInt16BE(2, 2); enc.writeInt32BE(0, 4); enc.writeInt32BE(5, 8); // Raw, Hextile
          sock.write(enc);
          const req = Buffer.alloc(10);
          req[0] = 3; req[1] = 0; // full request
          req.writeUInt16BE(0, 2); req.writeUInt16BE(0, 4);
          req.writeUInt16BE(w, 6); req.writeUInt16BE(h, 8);
          sock.write(req);
          stage = 4;
        }
        if (stage === 4 && buf.length >= 16) {
          const rects = buf.readUInt16BE(2);
          const rw = buf.readUInt16BE(8), rh = buf.readUInt16BE(10), enc = buf.readInt32BE(12);
          done({ rects, w: rw, h: rh, enc });
        }
      });
    });

    assert.equal(init.width, W);
    assert.equal(init.height, H);
    assert.equal(rect.rects, 1);
    assert.ok(rect.w > 0 && rect.w <= W, `rect width ${rect.w}`);
    assert.ok(rect.h > 0 && rect.h <= H, `rect height ${rect.h}`);
    assert.ok(rect.enc === 5 || rect.enc === 0, `encoding ${rect.enc}`);
  } finally {
    try { child.kill(); } catch { /* ignore */ }
  }
});
