// One window per title — a launcher policy, never a shell policy.
//
// aiti-desktop-widget has no single-instance notion on purpose: video-studio
// captions, floating icons and desktop pets are meant to run side by side, and
// a lock keyed by the app identifier would make them exclude each other. The
// desktop app is the one case that wants "one window": it hides on close
// (--close-to-tray), so a second click on the menu icon would stack hidden
// windows and tray icons.
//
// This module keeps that policy here, scoped by the window title (the same key
// the shell uses for geometry). The first launch owns a tiny local control
// endpoint named after the title; a later launch with the same title hands it
// one JSONL control message (show, or navigate to the URL it just started) and
// exits. Other titles — the upgrade-assistant window — and other integrations
// never meet it.
//
// Endpoint: a Unix domain socket under the desktop state dir (Windows: a named
// pipe). A socket file left behind by a killed launcher is recognised by the
// refused connection and replaced.

import net from "node:net";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** `sun_path` is 108 bytes on Linux; leave room for the trailing NUL. */
const MAX_UNIX_PATH = 100;

/** Socket-safe form of the window title. */
export function instanceKey(title) {
  const key = String(title ?? "pi-web").replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 64);
  return key || "pi-web";
}

export function endpointFor({ stateDir, key, platform = process.platform, uid = process.getuid?.() }) {
  if (platform === "win32") return `\\\\.\\pipe\\pi-web-desktop-${key}`;
  const path = join(stateDir, "instances", `${key}.sock`);
  if (Buffer.byteLength(path) <= MAX_UNIX_PATH) return path;
  // A long home or XDG state path would overflow sun_path: fall back to the
  // per-user temp dir with a stable hash of the key.
  const hash = createHash("sha1").update(key).digest("hex").slice(0, 12);
  return join(tmpdir(), `pi-web-desktop-${uid}-${hash}.sock`);
}

function connectTo(endpoint, platform) {
  return new Promise((resolve) => {
    const socket = net.connect(endpoint);
    socket.once("connect", () => resolve(socket));
    socket.once("error", () => resolve(null));
    // A peer that never completes the handshake must not hold the launcher.
    socket.setTimeout(2000, () => {
      socket.destroy();
      resolve(null);
    });
  });
}

function listenOn(endpoint, platform) {
  return new Promise((resolve, reject) => {
    if (platform !== "win32") mkdirSync(dirname(endpoint), { recursive: true, mode: 0o700 });
    const server = net.createServer();
    server.once("error", reject);
    server.listen(endpoint, () => {
      server.removeListener("error", reject);
      resolve(server);
    });
  });
}

/** Send one control message and read the owner's one-line acknowledgement. */
function handOff(socket, message) {
  return new Promise((resolve, reject) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
    });
    socket.on("end", () => {
      try {
        resolve(JSON.parse(buffer));
      } catch {
        resolve(null);
      }
    });
    socket.on("error", reject);
    socket.end(`${JSON.stringify(message)}\n`);
  });
}

/**
 * Claim the window slot for `key`.
 * Resolves `{ owned: true, endpoint, release }` for the launch that owns the
 * window (incoming messages go to `onCommand`), or `{ owned: false, endpoint,
 * handOff }` when a window with that title is already open.
 *
 * `orphaned` lets the caller flag a slot holder whose spawning shell is gone
 * (re-parented pid): a "show" delivered there would go to a ghost. The ack
 * then carries `orphan: true` and the holder releases, so the incoming launch
 * can claim the slot and take over.
 */
export async function acquireInstance({ key, stateDir, platform = process.platform, onCommand = () => {}, orphaned = null, log = () => {} }) {
  const endpoint = endpointFor({ stateDir, key, platform });
  const existing = await connectTo(endpoint, platform);
  if (existing) return { owned: false, endpoint, handOff: (message) => handOff(existing, message) };

  let server;
  try {
    server = await listenOn(endpoint, platform);
  } catch (error) {
    if (!["EADDRINUSE", "EEXIST"].includes(error.code)) throw error;
    // Either another launcher won the race since our connect attempt, or a
    // killed launcher left its socket file behind.
    const racer = await connectTo(endpoint, platform);
    if (racer) return { owned: false, endpoint, handOff: (message) => handOff(racer, message) };
    if (platform === "win32") throw error;
    rmSync(endpoint, { force: true });
    server = await listenOn(endpoint, platform);
  }

  server.on("connection", (socket) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      const index = buffer.indexOf("\n");
      if (index < 0) return;
      let message = null;
      try {
        message = JSON.parse(buffer.slice(0, index));
      } catch {
        message = null;
      }
      const ghost = Boolean(orphaned?.());
      socket.end(`${JSON.stringify({ ok: !!message, pid: process.pid, ...(ghost ? { orphan: true } : {}) })}\n`);
      if (message) onCommand(message, { orphan: ghost });
    });
    socket.on("error", () => {});
  });
  server.on("error", (error) => log(`control endpoint error: ${error.message}`));
  log(`window slot ${key} held at ${endpoint}`);
  return {
    owned: true,
    endpoint,
    release: () =>
      new Promise((resolve) => {
        server.close(() => {
          if (platform !== "win32") rmSync(endpoint, { force: true });
          resolve();
        });
      }),
  };
}
