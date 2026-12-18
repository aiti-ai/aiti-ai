#!/usr/bin/env node
/**
 * aiti-ui-env · per-monitor VNC (RFB) server for Windows.
 *
 * Linux gets one x11vnc per Xvfb screen because every screen is its own X
 * server. Windows has a single session framebuffer, so the only way to give
 * each virtual monitor its own VNC endpoint is to run one capture+RFB server
 * per monitor. This is that server:
 *
 *   ffmpeg -f gdigrab (monitor rect) --raw BGRA--> in-memory frame
 *     -> RFB 3.8 server (None auth, loopback only)
 *     -> the existing vnc-bridge.mjs serves noVNC + WS + cookie auth in front
 *
 * Encodings: Raw and Hextile (solid tiles are 5 bytes, complex tiles fall back
 * to Raw). Updates are client-driven by FramebufferUpdateRequest: no timers
 * poll anything; a pending request is answered when the next captured frame
 * arrives.
 *
 * Usage: node win-vnc.mjs --port <rfb> --x <x> --y <y> --w <w> --h <h> [--name <label>]
 * Env:   UI_ENV_FFMPEG (ffmpeg path), UI_ENV_CAPTURE_FPS (default 6)
 *
 * View-only: pointer/keyboard events are consumed but not injected (the window
 * placement path is the supported way to drive a monitor).
 */
import { spawn } from "node:child_process";
import { createServer } from "node:net";

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf("--" + name);
  return i >= 0 ? args[i + 1] : undefined;
};
const PORT = Number(opt("port"));
const X = Number(opt("x") || 0);
const Y = Number(opt("y") || 0);
const W = Number(opt("w") || 0);
const H = Number(opt("h") || 0);
const NAME = String(opt("name") || `Windows monitor ${W}x${H} at ${X},${Y}`);
const FPS = Math.max(1, Math.min(15, Number(process.env.UI_ENV_CAPTURE_FPS) || 6));
const FFMPEG = process.env.UI_ENV_FFMPEG || "ffmpeg";

if (!PORT || !W || !H) {
  console.error("win-vnc: --port, --w and --h are required");
  process.exit(2);
}

const FRAME_BYTES = W * H * 4;
const TILE = 16;
const TILE_COLS = Math.ceil(W / TILE);
const TILE_ROWS = Math.ceil(H / TILE);

function log(...a) { try { process.stderr.write("[win-vnc] " + a.join(" ") + "\n"); } catch { /* ignore */ } }

// ─────────────────────────── frame source (ffmpeg) ───────────────────────────

let latest = null;          // Buffer (BGRA)
let frameSeq = 0;
const clients = new Set();

function startCapture() {
  const ff = spawn(FFMPEG, [
    "-hide_banner", "-loglevel", "error",
    "-f", "gdigrab",
    "-offset_x", String(X), "-offset_y", String(Y),
    "-video_size", `${W}x${H}`,
    "-framerate", String(FPS),
    "-i", "desktop",
    "-f", "rawvideo", "-pix_fmt", "bgra", "-",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  // Fixed-size assembly (no growing concat): one 8 MB copy per frame, and the
  // encoders run on setImmediate so the ffmpeg stream is never blocked by a
  // client's slow encode.
  const frameBuf = Buffer.alloc(FRAME_BYTES);
  let fill = 0;
  ff.stdout.on("data", (chunk) => {
    let off = 0;
    while (off < chunk.length) {
      const n = Math.min(FRAME_BYTES - fill, chunk.length - off);
      chunk.copy(frameBuf, fill, off, off + n);
      fill += n; off += n;
      if (fill === FRAME_BYTES) {
        latest = Buffer.from(frameBuf);
        fill = 0;
        frameSeq++;
        setImmediate(() => { for (const c of clients) c.onFrame(); });
      }
    }
  });
  ff.on("error", (e) => { log("cannot start ffmpeg:", e?.message || e); process.exit(1); });
  ff.stderr.on("data", (d) => log("ffmpeg:", String(d).trim().slice(0, 300)));
  ff.on("exit", (code) => {
    log("ffmpeg exited", code, "- stopping server");
    for (const c of clients) { try { c.sock.destroy(); } catch { /* ignore */ } }
    process.exit(code === 0 ? 0 : 1);
  });
  process.on("SIGTERM", () => { try { ff.kill("SIGTERM"); } catch { /* ignore */ } });
  process.on("SIGINT", () => { try { ff.kill("SIGTERM"); } catch { /* ignore */ } });
  return ff;
}

// ─────────────────────────── byte reader ───────────────────────────

class Reader {
  constructor(sock) {
    this.buf = Buffer.alloc(0);
    this.closed = false;
    this.waiters = [];
    sock.on("data", (d) => { this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d; this.wake(); });
    sock.on("close", () => { this.closed = true; this.wake(); });
    sock.on("error", () => { this.closed = true; this.wake(); });
  }
  wake() { const w = this.waiters; this.waiters = []; for (const f of w) f(); }
  async read(n) {
    while (this.buf.length < n) {
      if (this.closed) return null;
      await new Promise((r) => this.waiters.push(r));
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }
}

// ─────────────────────────── pixel format ───────────────────────────

const SERVER_PF = {
  bpp: 32, depth: 24, bigEndian: 0, trueColor: 1,
  rMax: 255, gMax: 255, bMax: 255, rShift: 16, gShift: 8, bShift: 0,
};

function writePf(buf, off, pf) {
  buf[off] = pf.bpp; buf[off + 1] = pf.depth; buf[off + 2] = pf.bigEndian; buf[off + 3] = pf.trueColor;
  buf.writeUInt16BE(pf.rMax, off + 4); buf.writeUInt16BE(pf.gMax, off + 6); buf.writeUInt16BE(pf.bMax, off + 8);
  buf[off + 10] = pf.rShift; buf[off + 11] = pf.gShift; buf[off + 12] = pf.bShift;
  buf.writeUInt16BE(0, off + 13);
}

function readPf(buf, off) {
  return {
    bpp: buf[off], depth: buf[off + 1], bigEndian: buf[off + 2], trueColor: buf[off + 3],
    rMax: buf.readUInt16BE(off + 4), gMax: buf.readUInt16BE(off + 6), bMax: buf.readUInt16BE(off + 8),
    rShift: buf[off + 10], gShift: buf[off + 11], bShift: buf[off + 12],
  };
}

// ─────────────────────────── client ───────────────────────────

function handleClient(sock) {
  log("client connected");
  sock.setNoDelay(true);
  const client = {
    sock,
    reader: new Reader(sock),
    pf: SERVER_PF,
    encodings: new Set([0]),
    pending: null,          // { incremental, x, y, w, h }
    prevHash: null,         // per-tile hashes of what this client has
    ready: false,
    busy: false,
    seq: 0,
    onFrame() { if (this.ready && this.pending && !this.busy) void this.sendUpdate(); },
    async sendUpdate() {
      if (!latest || !this.pending || this.busy) return;
      const req = this.pending;
      this.pending = null;
      this.busy = true;
      try {
        const frame = latest;
        const seq = frameSeq;
        const hashes = frameTileHashes(frame);
        const changed = [];
        const rx0 = req.x, ry0 = req.y, rx1 = req.x + req.w, ry1 = req.y + req.h;
        for (let i = 0; i < hashes.length; i++) {
          const c = i % TILE_COLS, r = (i / TILE_COLS) | 0;
          const tx = c * TILE, ty = r * TILE;
          if (tx >= rx1 || ty >= ry1 || tx + TILE <= rx0 || ty + TILE <= ry0) continue;
          if (!this.prevHash || req.incremental === false || hashes[i] !== this.prevHash[i]) changed.push(i);
        }
        if (!changed.length) {
          // Nothing new: hold the request until the next frame (client-driven, no timer).
          this.pending = req;
          this.busy = false;
          return;
        }
        // Bounding box of changed tiles.
        let c0 = TILE_COLS, r0 = TILE_ROWS, c1 = 0, r1 = 0;
        for (const i of changed) {
          const c = i % TILE_COLS, r = (i / TILE_COLS) | 0;
          if (c < c0) c0 = c; if (c > c1) c1 = c;
          if (r < r0) r0 = r; if (r > r1) r1 = r;
        }
        const bx = c0 * TILE, by = r0 * TILE;
        const bw = Math.min(W, (c1 + 1) * TILE) - bx;
        const bh = Math.min(H, (r1 + 1) * TILE) - by;
        const hextile = this.encodings.has(5);
        const payload = hextile
          ? encodeHextile(frame, this.pf, bx, by, bw, bh, this.prevHash ? hashes : null)
          : encodeRaw(frame, this.pf, bx, by, bw, bh);
        const header = Buffer.alloc(16);
        header[0] = 0; header[1] = 0;
        header.writeUInt16BE(1, 2);         // one rectangle
        header.writeUInt16BE(bx, 4); header.writeUInt16BE(by, 6);
        header.writeUInt16BE(bw, 8); header.writeUInt16BE(bh, 10);
        header.writeInt32BE(hextile ? 5 : 0, 12);
        await writeAll(sock, Buffer.concat([header, payload]));
        this.prevHash = hashes;
        this.seq = seq;
      } catch { /* client gone */ }
      finally { this.busy = false; }
    },
  };

  (async () => {
    const r = client.reader;
    // RFB: the server sends its version first, then the client answers.
    sock.write("RFB 003.008\n");
    const ver = await r.read(12);
    if (!ver) return sock.destroy();
    const text = ver.toString("latin1");
    const minor = Number(/RFB 003\.(\d+)/.exec(text)?.[1] || 8);
    if (minor >= 7) {
      // Offer exactly one security type: None (1). The bridge's cookie auth is
      // the real gate; this listener is loopback-only.
      sock.write(Buffer.from([1, 1]));
      const pick = await r.read(1);
      if (!pick || pick[0] !== 1) return sock.destroy();
      // 3.8 always sends SecurityResult; 3.7 only for non-None types.
      if (minor >= 8) sock.write(Buffer.from([0, 0, 0, 0]));
    } else {
      sock.write(Buffer.from([0, 0, 0, 1])); // 3.3: security type None directly
    }
    const shared = await r.read(1);
    if (!shared) return sock.destroy();
    const init = Buffer.alloc(24 + NAME.length);
    init.writeUInt16BE(W, 0); init.writeUInt16BE(H, 2);
    writePf(init, 4, SERVER_PF);
    init.writeUInt32BE(NAME.length, 20);
    init.write(NAME, 24, "utf8");
    sock.write(init);
    clients.add(client);
    client.ready = true;

    while (true) {
      const type = await r.read(1);
      if (!type) break;
      switch (type[0]) {
        case 0: { // SetPixelFormat
          const rest = await r.read(19);
          if (!rest) return;
          client.pf = readPf(rest, 3);
          client.prevHash = null; // format changed: resend everything
          break;
        }
        case 2: { // SetEncodings: [type][pad][count u16][encodings i32...]
          const head = await r.read(3);
          if (!head) return;
          const count = head.readUInt16BE(1);
          const list = await r.read(count * 4);
          if (!list) return;
          client.encodings = new Set();
          for (let i = 0; i < list.length; i += 4) client.encodings.add(list.readInt32BE(i));
          break;
        }
        case 3: { // FramebufferUpdateRequest
          const rest = await r.read(9);
          if (!rest) return;
          client.pending = {
            incremental: rest[0] !== 0,
            x: rest.readUInt16BE(1), y: rest.readUInt16BE(3),
            w: rest.readUInt16BE(5), h: rest.readUInt16BE(7),
          };
          if (latest && !client.busy) void client.sendUpdate();
          else if (!latest) { /* wait for the first frame */ }
          break;
        }
        case 4: { await r.read(7); break; }  // KeyEvent (view-only)
        case 5: { await r.read(5); break; }  // PointerEvent (view-only)
        case 6: { // ClientCutText
          const head = await r.read(7);
          if (!head) return;
          const len = head.readUInt32BE(3);
          if (len) await r.read(len);
          break;
        }
        default: return sock.destroy();
      }
    }
  })().catch(() => { /* client gone */ }).finally(() => {
    clients.delete(client);
    try { sock.destroy(); } catch { /* ignore */ }
  });

  sock.on("error", () => { clients.delete(client); });
}

function writeAll(sock, buf) {
  return new Promise((resolve, reject) => {
    if (sock.destroyed) return reject(new Error("closed"));
    sock.write(buf, (err) => (err ? reject(err) : resolve()));
  });
}

// ─────────────────────────── tile diff / encoders ───────────────────────────

/** FNV-1a over the 4-byte words of the tile (fast enough, low collision rate). */
function tileHash(frame, tx, ty) {
  let h = 0x811c9dc5;
  const x0 = tx * TILE, y0 = ty * TILE;
  const x1 = Math.min(W, x0 + TILE), y1 = Math.min(H, y0 + TILE);
  for (let y = y0; y < y1; y++) {
    let i = (y * W + x0) * 4;
    const end = (y * W + x1) * 4;
    for (; i < end; i++) { h ^= frame[i]; h = Math.imul(h, 0x01000193); }
  }
  return h >>> 0;
}

let hashCache = { seq: -1, hashes: null };

/** Tile hashes of a frame, computed once per captured frame and shared. */
function frameTileHashes(frame) {
  if (hashCache.seq !== frameSeq || !hashCache.hashes) hashCache = { seq: frameSeq, hashes: tileHashes(frame) };
  return hashCache.hashes;
}

function tileHashes(frame) {
  const out = new Uint32Array(TILE_COLS * TILE_ROWS);
  for (let ty = 0; ty < TILE_ROWS; ty++) {
    for (let tx = 0; tx < TILE_COLS; tx++) out[ty * TILE_COLS + tx] = tileHash(frame, tx, ty);
  }
  return out;
}

/** True when the client's pixel format is exactly the BGRA byte order the
 *  capture already produces (no per-pixel conversion needed). */
function pfIdentity(pf) {
  return pf.bpp === 32 && pf.trueColor === 1 && pf.bigEndian === 0 &&
    pf.rShift === 16 && pf.gShift === 8 && pf.bShift === 0 &&
    pf.rMax === 255 && pf.gMax === 255 && pf.bMax === 255;
}

function uniformTile(frame, tx, ty) {
  const x0 = tx * TILE, y0 = ty * TILE;
  const x1 = Math.min(W, x0 + TILE), y1 = Math.min(H, y0 + TILE);
  const i0 = (y0 * W + x0) * 4;
  const b = frame[i0], g = frame[i0 + 1], r = frame[i0 + 2], a = frame[i0 + 3];
  for (let y = y0; y < y1; y++) {
    let i = (y * W + x0) * 4;
    const end = (y * W + x1) * 4;
    for (; i < end; i += 4) {
      if (frame[i] !== b || frame[i + 1] !== g || frame[i + 2] !== r || frame[i + 3] !== a) return false;
    }
  }
  return true;
}

function tilePixel(frame, tx, ty) {
  const i = (ty * TILE * W + tx * TILE) * 4;
  return ((frame[i] << 24) | (frame[i + 1] << 16) | (frame[i + 2] << 8) | frame[i + 3]) >>> 0;
}

function toClientPixel(pf, src, i) {
  const b = src[i], g = src[i + 1], r = src[i + 2];
  const rr = pf.rMax ? Math.round((r * pf.rMax) / 255) : 0;
  const gg = pf.gMax ? Math.round((g * pf.gMax) / 255) : 0;
  const bb = pf.bMax ? Math.round((b * pf.bMax) / 255) : 0;
  return ((rr << pf.rShift) | (gg << pf.gShift) | (bb << pf.bShift)) >>> 0;
}

/** Hextile payload for a rectangle, written into one preallocated buffer.
 *  uniform tile → BackgroundSpecified + pixel (5 bytes)
 *  complex tile → Raw subencoding + tile pixels
 *  With an identity pixel format the captured BGRA rows are copied verbatim. */
function encodeHextile(frame, pf, bx, by, bw, bh) {
  const identity = pfIdentity(pf);
  const tx0 = Math.floor(bx / TILE), ty0 = Math.floor(by / TILE);
  const tx1 = Math.ceil((bx + bw) / TILE), ty1 = Math.ceil((by + bh) / TILE);
  const tiles = (tx1 - tx0) * (ty1 - ty0);
  const out = Buffer.allocUnsafe(tiles * (TILE * TILE * 4 + 1));
  let o = 0;
  for (let ty = ty0; ty < ty1; ty++) {
    for (let tx = tx0; tx < tx1; tx++) {
      const x0 = tx * TILE, y0 = ty * TILE;
      const tw = Math.min(TILE, W - x0), th = Math.min(TILE, H - y0);
      if (uniformTile(frame, tx, ty)) {
        out[o++] = 2; // BackgroundSpecified
        const px = tilePixel(frame, tx, ty);
        out.writeUInt32BE(identity ? (px & 0xffffff00) >>> 0 : toClientPixel(pf, frame, (y0 * W + x0) * 4), o);
        o += 4;
        continue;
      }
      out[o++] = 1; // Raw
      for (let y = 0; y < th; y++) {
        let i = ((y0 + y) * W + x0) * 4;
        if (identity) {
          frame.copy(out, o, i, i + tw * 4);
          o += tw * 4;
        } else {
          for (let x = 0; x < tw; x++, i += 4, o += 4) out.writeUInt32BE(toClientPixel(pf, frame, i), o);
        }
      }
    }
  }
  return out.subarray(0, o);
}

/** Raw payload for a rectangle (client pixel format, row order). */
function encodeRaw(frame, pf, bx, by, bw, bh) {
  const identity = pfIdentity(pf);
  const out = Buffer.allocUnsafe(bw * bh * 4);
  let o = 0;
  for (let y = 0; y < bh; y++) {
    let i = ((by + y) * W + bx) * 4;
    if (identity) {
      frame.copy(out, o, i, i + bw * 4);
      o += bw * 4;
    } else {
      for (let x = 0; x < bw; x++, i += 4, o += 4) out.writeUInt32BE(toClientPixel(pf, frame, i), o);
    }
  }
  return out;
}

// ─────────────────────────── main ───────────────────────────

startCapture();
const server = createServer(handleClient);
server.on("error", (e) => { log("server error:", e?.message || e); process.exit(1); });
server.listen(PORT, "127.0.0.1", () => log(`listening on 127.0.0.1:${PORT} for ${W}x${H}+${X}+${Y}`));
