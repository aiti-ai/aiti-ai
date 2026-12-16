#!/usr/bin/env node
/**
 * agent-starter wrapper — hosts one agent process outside pi-web's lifetime.
 *
 *   pi-web wrapper --config <launch.json>
 *
 * Responsibilities (each one is a facade detail — callers only see stdio):
 *   1. own the agent process lifecycle (spawn with the recorded options),
 *   2. serve a unix socket so pi-web instances can attach/detach freely,
 *   3. journal output (4 MB ring; stdin included) so an attach replays the
 *      agent's history AND every user prompt,
 *   4. serve N concurrent writers (multi-attach, dtach/tmux style): stdout and
 *      stderr broadcast to every client, each client's stdin forwards to the
 *      agent and mirrors to the other clients (ch4) — the explicit replacement
 *      for terminal echo, since conversational protocols do not echo prompts,
 *   5. clean up (socket, ready marker, registry entry) when the agent is gone,
 *   6. idle reap: with no client attached, the agent is stopped once it has
 *      been abandoned for cfg.idleTimeoutMs — unless that window carried real
 *      work (output above a byte-rate floor, i.e. a turn in flight), which
 *      buys one more window; a hard cap (2× the timeout from the last detach)
 *      ends even an honestly streaming orphan. Any client attached disables
 *      the reaper. Byte volume, not message identity, is the signal: the
 *      wrapper never parses the agent's protocol, and backends stream
 *      telemetry heartbeats (zcode: a resource sample every 60s) that would
 *      otherwise renew the deadline forever. The SIGTERM lets a mid-turn
 *      agent finish orderly before the SIGKILL grace.
 *
 * Framing: [1 byte channel][4 byte BE length][payload]
 *   ch0 stdin (client -> agent, mirrored as ch4), ch1 stdout, ch2 stderr,
 *   ch3 control JSON, ch4 peer stdin (another writer's stdin).
 */
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import childProcess from "node:child_process";

const CH_STDIN = 0;
const CH_STDOUT = 1;
const CH_STDERR = 2;
const CH_CTRL = 3;
const CH_PEER_STDIN = 4;
/** Component-UI frames (the agent's ctx.ui.custom socket, relayed verbatim). */
const CH_UI = 5;
const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const JOURNAL_LIMIT = 4 * 1024 * 1024;
/**
 * The UI ring is separate from the journal above on purpose: journalBytes is a
 * stdio-only byte budget (protocol-bridging backends gate history replay on it),
 * and a card's module source is large (up to 2 MB), so mixing the two would both
 * break that contract and evict agent history on every card.
 */
const UI_JOURNAL_LIMIT = 8 * 1024 * 1024;
const LOG_LIMIT = 4 * 1024 * 1024;
const CLIENT_BUFFER_LIMIT = 8 * 1024 * 1024;
const EXIT_LINGER_MS = 15000;
const KILL_GRACE_MS = 3000;
const IDLE_LOG_MARK = "wrapper: idle reap (no client)\n";
// Idle activity gate (see the idle reap note). An orphaned agent is kept alive
// only by output dense enough to be a turn in flight: telemetry heartbeats
// trickle (zcode: 271 B/min ≈ 4.5 B/s) while a token stream is orders of
// magnitude denser. Byte volume rather than message identity — the wrapper
// never parses the agent's protocol, and heartbeat payloads carry counters
// (uptime, elapsedMs), so identical repeats are rare anyway.
const IDLE_ACTIVE_MIN_BPS = 16;
const IDLE_ACTIVE_MIN_BYTES = 512;
// Hard cap from the last detach: even an honestly streaming orphan is stopped
// after this many idle timeouts, because nobody can be reading it.
const IDLE_MAX_WITHOUT_CLIENT_FACTOR = 2;

function parseArgs(argv) {
  let config = "";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--config") config = argv[++i] || "";
  }
  return { config };
}

function readConfig(file) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  // One-shot: the file carries the full agent env (credentials included).
  try { fs.unlinkSync(file); } catch (e) { /* already gone */ }
  return raw;
}

function encodeFrame(channel, payload) {
  const header = Buffer.allocUnsafe(5);
  header.writeUInt8(channel & 0xff, 0);
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

function control(obj) {
  return encodeFrame(CH_CTRL, Buffer.from(JSON.stringify(obj), "utf8"));
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.config) {
    process.stderr.write("wrapper: --config is required\n");
    process.exit(2);
  }
  const cfg = readConfig(args.config);
  const key = String(cfg.key || "");
  const socketPath = String(cfg.socket || "");
  const readyPath = String(cfg.ready || socketPath + ".ready");
  const logPath = String(cfg.log || "");
  const entryPath = String(cfg.registryEntry || "");
  // Idle reap timeout in ms (same value pi-web's in-process GC uses, handed
  // over at spawn time). 0 disables the reaper.
  const idleTimeoutMs = Number(cfg.idleTimeoutMs) > 0 ? Number(cfg.idleTimeoutMs) : 0;
  // UI relay: the agent's component-UI socket (ctx.ui.custom frames) is served
  // HERE rather than inside a pi-web process. Frames then live in this wrapper's
  // journal, so a card survives a host restart and every attached instance sees
  // the same request — no instance owns card state.
  const uiRelay = cfg.uiRelay && typeof cfg.uiRelay === "object" ? cfg.uiRelay : null;
  const uiRelayPath = uiRelay && typeof uiRelay.socket === "string" ? uiRelay.socket : "";
  const uiRelayEnv = uiRelay && typeof uiRelay.envKey === "string" ? uiRelay.envKey : "";

  // ---- per-session stderr log (4 MB cap, truncated when it grew) -----------
  let logFd = null;
  let logBytes = 0;
  function openLog() {
    if (!logPath) return;
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
      let size = 0;
      try { size = fs.statSync(logPath).size; } catch (e) { size = 0; }
      if (size > LOG_LIMIT) {
        fs.writeFileSync(logPath, "", { mode: 0o600 });
        size = 0;
      }
      logFd = fs.openSync(logPath, "a", 0o600);
      logBytes = size;
    } catch (e) {
      logFd = null;
    }
  }
  function appendLog(buf) {
    if (logFd === null || logBytes >= LOG_LIMIT) return;
    const room = LOG_LIMIT - logBytes;
    const slice = buf.length > room ? buf.subarray(0, room) : buf;
    try {
      fs.writeSync(logFd, slice);
      logBytes += slice.length;
    } catch (e) { /* log is diagnostics only */ }
  }

  // ---- journal ring -------------------------------------------------------
  const journal = [];
  let journalBytes = 0;
  // stdout+stderr payload bytes currently in the ring. hello.journalBytes keeps
  // the stdio-only budget (protocol-bridging backends gate live processing on
  // it by counting delivered stdout/stderr bytes); stdin history frames ride
  // in the replay without extending that budget.
  let stdioBytesInRing = 0;
  function appendJournal(channel, buf) {
    if (buf.length === 0) return;
    const isStdio = channel === CH_STDOUT || channel === CH_STDERR;
    if (buf.length > JOURNAL_LIMIT) {
      journal.length = 0;
      journalBytes = 0;
      stdioBytesInRing = 0;
      const tail = buf.subarray(buf.length - JOURNAL_LIMIT);
      journal.push({ channel, buf: tail });
      journalBytes = tail.length;
      if (isStdio) stdioBytesInRing = tail.length;
      return;
    }
    journal.push({ channel, buf });
    journalBytes += buf.length;
    if (isStdio) stdioBytesInRing += buf.length;
    while (journalBytes > JOURNAL_LIMIT && journal.length > 1) {
      const dropped = journal.shift();
      journalBytes -= dropped.buf.length;
      if (dropped.channel !== CH_STDIN) stdioBytesInRing -= dropped.buf.length;
    }
  }

  // Replay only complete lines: the ring's tail can end mid-line (a huge RPC
  // response truncated by the ring limit). A partial tail would glue onto the
  // agent's next live line on every future attach, producing an unparseable
  // or oversized frame client-side. Walk back to the last newline boundary.
  function trimmedJournalForReplay() {
    const items = journal.slice();
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      const textual = item.channel === CH_STDOUT || item.channel === CH_STDERR || item.channel === CH_STDIN;
      if (!textual) break;
      const idx = item.buf.lastIndexOf(0x0a);
      if (idx >= 0) {
        if (idx + 1 < item.buf.length) items[i] = { channel: item.channel, buf: item.buf.subarray(0, idx + 1) };
        break;
      }
      items.pop();
    }
    return items;
  }

  let child = null;
  let hello = null;
  let spawnError = null;
  let exitInfo = null;
  let shuttingDown = false;
  let everConnected = false;
  let explicitStop = false;
  let lingerTimer = null;
  let killGraceTimer = null;
  let idleTimer = null;

  // ---- UI relay: ring + socket -------------------------------------------
  // Frames are relayed as bytes; nothing here understands the protocol, so a
  // new frame type reaches the hosts without touching the wrapper.
  const uiJournal = [];
  let uiJournalBytes = 0;
  let uiServer = null;
  let uiChild = null;
  /**
   * Extra connections on the UI socket. Only the agent holds the answer, but an
   * older host attaches as a *client* of this same socket to read frames and
   * proxy asks, so a connection here is not necessarily the agent. Treating one
   * as the agent (as this used to) drops the real one: writes meant for the
   * agent land on a host that already went away, every keystroke a page sends
   * for a parked component UI is lost, and the panel stops answering for good.
   */
  const uiPeers = new Set();

  function appendUiJournal(buf) {
    if (buf.length === 0) return;
    if (buf.length > UI_JOURNAL_LIMIT) {
      // A frame bigger than the whole ring could never be replayed, and keeping a
      // truncated prefix would hand a client half a JSON line. Drop it instead.
      process.stderr.write("wrapper: ui frame " + buf.length + "B exceeds the ui journal, not retained\n");
      return;
    }
    uiJournal.push(buf);
    uiJournalBytes += buf.length;
    while (uiJournalBytes > UI_JOURNAL_LIMIT && uiJournal.length > 1) {
      uiJournalBytes -= uiJournal.shift().length;
    }
  }

  /** Replay only whole lines: the ring tail can end mid-frame. */
  function trimmedUiJournalForReplay() {
    const items = uiJournal.slice();
    for (let i = items.length - 1; i >= 0; i--) {
      const idx = items[i].lastIndexOf(0x0a);
      if (idx >= 0) {
        if (idx + 1 < items[i].length) items[i] = items[i].subarray(0, idx + 1);
        break;
      }
      items.pop();
    }
    return items;
  }

  function startUiRelay() {
    if (!uiRelayPath || !uiRelayEnv) return;
    try {
      fs.mkdirSync(path.dirname(uiRelayPath), { recursive: true, mode: 0o700 });
      if (!IS_PIPE) { try { fs.unlinkSync(uiRelayPath); } catch (e) { /* absent */ } }
      uiServer = net.createServer(function (sock) {
        // The agent connects first (it is the only one that knows this path at
        // spawn time); anything later is a host attaching beside it. The slot is
        // only claimable while empty, so the agent's own reconnect still lands
        // there after a drop without an attached host stealing it.
        if (uiChild === null) uiChild = sock;
        else uiPeers.add(sock);
        sock.on("data", function (chunk) {
          if (uiChild !== sock) {
            // A host talking on this socket is answering the agent (input, result,
            // a replay request): hand it to the agent, do not journal it as agent
            // output.
            if (uiChild && !uiChild.destroyed) {
              try { uiChild.write(chunk); } catch (e) { /* agent gone */ }
            }
            return;
          }
          appendUiJournal(chunk);
          writeAllClients(encodeFrame(CH_UI, chunk));
          for (const peer of uiPeers) {
            if (peer.destroyed) continue;
            // Same slow-consumer rule the host writers get: a peer that stops reading
            // loses its connection instead of growing the wrapper's heap.
            if (peer.writableLength > CLIENT_BUFFER_LIMIT) {
              try { peer.destroy(); } catch (e) { /* ignore */ }
              uiPeers.delete(peer);
              continue;
            }
            try { peer.write(chunk); } catch (e) { /* peer gone */ }
          }
        });
        sock.on("error", function () {
          if (uiChild === sock) uiChild = null;
          uiPeers.delete(sock);
        });
        sock.on("close", function () {
          if (uiChild === sock) uiChild = null;
          uiPeers.delete(sock);
        });
      });
      uiServer.on("error", function () { uiServer = null; });
      uiServer.listen(uiRelayPath, function () {
        if (!IS_PIPE) { try { fs.chmodSync(uiRelayPath, 0o600); } catch (e) { /* ignore */ } }
      });
    } catch (e) {
      uiServer = null;
    }
  }
  // Promoted writer clients (multi-attach): records { sock, promoted,
  // handshakeSent, terminalSent }. A liveness probe never joins this set.
  const clients = new Set();

  // ---- idle reap (no client attached) -------------------------------------
  // While a client (pi-web) is attached the host manages the agent, so the
  // reaper is disarmed. When the last client goes away a window of
  // idleTimeoutMs starts; a fire reaps unless the window carried real work —
  // at least IDLE_ACTIVE_MIN_BYTES and IDLE_ACTIVE_MIN_BPS of output. Byte
  // volume is the only signal available here (the wrapper never parses the
  // agent's protocol), and it separates the two cases cleanly: ACP backends
  // trickle telemetry (zcode's `process/resourceSample`, 271 B every 60s)
  // while a streaming turn is far denser. A qualifying window buys exactly one
  // more window; IDLE_MAX_WITHOUT_CLIENT_FACTOR caps the total, so an
  // abandoned wrapper always ends. The SIGTERM lets a mid-turn agent finish
  // orderly before the SIGKILL grace.
  let idleSince = 0;          // when the last client detached (0 = a client is attached)
  let windowBytes = 0;        // agent output bytes within the current window
  let windowStartedAt = 0;
  const idleMaxWithoutClientMs = idleTimeoutMs * IDLE_MAX_WITHOUT_CLIENT_FACTOR;

  function disarmIdle() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  }
  function armIdle() {
    disarmIdle();
    if (!idleTimeoutMs || shuttingDown || !child || exitInfo) return;
    const now = Date.now();
    if (!idleSince) idleSince = now;
    windowBytes = 0;
    windowStartedAt = now;
    idleTimer = setTimeout(function () { idleTimer = null; reapIdle(); }, idleTimeoutMs);
    idleTimer.unref();
  }
  function reapIdle() {
    if (clients.size > 0 || shuttingDown || !child || exitInfo) return;
    const now = Date.now();
    const windowMs = Math.max(1, now - windowStartedAt);
    const minBytes = Math.max(IDLE_ACTIVE_MIN_BYTES, Math.ceil((windowMs / 1000) * IDLE_ACTIVE_MIN_BPS));
    const abandonedMs = idleSince ? now - idleSince : windowMs;
    // Still streaming and still inside the cap: one more window.
    if (windowBytes >= minBytes && abandonedMs < idleMaxWithoutClientMs) {
      armIdle();
      return;
    }
    appendLog(Buffer.from(IDLE_LOG_MARK, "utf8"));
    try { child.kill("SIGTERM"); } catch (e) { /* already gone */ }
    killGraceTimer = setTimeout(function () {
      try { child.kill("SIGKILL"); } catch (e) { /* already gone */ }
    }, KILL_GRACE_MS);
    killGraceTimer.unref();
  }

  /** Broadcast to every handshaked client; a slow consumer drops only itself. */
  function writeAllClients(buf) {
    for (const record of clients) {
      if (!record.handshakeSent) continue;
      const sock = record.sock;
      if (sock.writableLength > CLIENT_BUFFER_LIMIT) {
        // Slow consumer: drop the connection, keep journaling for the next attach.
        try { sock.destroy(); } catch (e) { /* ignore */ }
        continue;
      }
      try { sock.write(buf); } catch (e) { /* close handler cleans up */ }
    }
  }

  /** Tell everyone the writer count changed (join or leave). */
  function broadcastPeers() {
    const buf = control({ t: "peers", count: clients.size });
    for (const record of clients) {
      if (!record.handshakeSent) continue;
      try { record.sock.write(buf); } catch (e) { /* ignore */ }
    }
  }

  function cleanupFiles() {
    for (const p of [socketPath, readyPath, entryPath]) {
      if (!p) continue;
      try { fs.unlinkSync(p); } catch (e) { /* already gone */ }
    }
  }

  function shutdown(code) {
    if (shuttingDown) return;
    shuttingDown = true;
    if (lingerTimer) { clearTimeout(lingerTimer); lingerTimer = null; }
    if (killGraceTimer) { clearTimeout(killGraceTimer); killGraceTimer = null; }
    if (logFd !== null) {
      try { fs.closeSync(logFd); } catch (e) { /* ignore */ }
      logFd = null;
    }
    try { server.close(); } catch (e) { /* ignore */ }
    try { if (uiServer) uiServer.close(); } catch (e) { /* ignore */ }
    uiJournal.length = 0;
    uiJournalBytes = 0;
    cleanupFiles();
    process.exit(code === undefined ? 0 : code);
  }

  /** Send the terminal outcome (exit/spawn_error) to every client, then shut down. */
  function finish(terminalQueued) {
    if (clients.size > 0) {
      if (!terminalQueued) {
        const buf = spawnError
          ? control({ t: "spawn_error", message: spawnError })
          : control({ t: "exit", code: exitInfo ? exitInfo.code : null, signal: exitInfo ? exitInfo.signal : null });
        for (const record of clients) {
          if (!record.handshakeSent || record.terminalSent) continue;
          try { record.sock.write(buf); } catch (e) { /* ignore */ }
        }
      }
      const sockets = [...clients].map((record) => record.sock);
      clients.clear();
      for (const sock of sockets) {
        try { sock.end(function () { shutdown(0); }); } catch (e) { shutdown(0); }
      }
      // Safety net: never hang on a half-closed socket.
      setTimeout(function () { shutdown(0); }, 2000).unref();
      return;
    }
    // Nobody attached yet and no explicit stop: keep the socket up briefly so a
    // starting pi-web can learn the outcome instead of guessing (fail-loud).
    // Once anything attached, or on an explicit stop, exit immediately.
    if (everConnected || explicitStop) { shutdown(0); return; }
    lingerTimer = setTimeout(function () { shutdown(0); }, EXIT_LINGER_MS);
    lingerTimer.unref();
  }

  function sendHandshake(record) {
    const sock = record.sock;
    if (!sock || record.handshakeSent) return;
    const parts = [];
    if (spawnError) {
      parts.push(control({ t: "spawn_error", message: spawnError }));
    } else if (hello) {
      // Journal size travels with the handshake so a client can tell how much
      // replay to expect (diagnostics; the framing itself needs no metadata).
      parts.push(control(Object.assign({}, hello, {
        journalBytes: stdioBytesInRing,
        journalFrames: journal.length,
        writers: clients.size,
      })));
    }
    for (const item of trimmedJournalForReplay()) parts.push(encodeFrame(item.channel, item.buf));
    // UI frames after the agent's output: a card announced before this client
    // attached is part of the replay, exactly like a prompt is. Written
    // synchronously with the handshake, so nothing interleaves before
    // handshakeSent lets live frames through.
    if (uiRelayPath) {
      for (const item of trimmedUiJournalForReplay()) parts.push(encodeFrame(CH_UI, item));
    }
    if (exitInfo) parts.push(control({ t: "exit", code: exitInfo.code, signal: exitInfo.signal }));
    try {
      if (parts.length === 1) sock.write(parts[0]);
      else if (parts.length > 1) sock.write(Buffer.concat(parts));
    } catch (e) { /* close handler cleans up */ }
    record.handshakeSent = true;
    if (exitInfo || spawnError) record.terminalSent = true;
  }

  /**
   * A liveness probe (registry.probeEndpoint: connect + destroy) and the
   * stale-socket check must NOT take a writer slot: they never join the
   * client set (2026-11-23: a probe superseding the live connection killed
   * the page's event stream). An identified socket (hello_ack) JOINS the
   * writer set — multi-attach, no supersede: stdout/stderr broadcast to all,
   * each writer's stdin forwards to the agent and mirrors to the others
   * (ch4, the explicit terminal-echo replacement). A socket that stays
   * connected without a word past IDENTIFY_GRACE_MS joins too (older hosts
   * never send hello_ack; their attach waits for our hello).
   */
  const IDENTIFY_GRACE_MS = 1000;
  function attachClient(sock) {
    const record = { sock, promoted: false, handshakeSent: false, terminalSent: false };
    let promoted = false;
    let identifyTimer = null;
    let pending = Buffer.alloc(0);
    const buffered = [];
    function applyFrame(channel, payload) {
      if (channel === CH_STDIN) {
        // Journal the stdin direction too: user prompts are history (a replayed
        // adopt used to lose them entirely), forward to the agent, and mirror
        // to the other writers so their histories stay in sync.
        appendJournal(CH_STDIN, payload);
        if (child && child.stdin && child.stdin.writable) child.stdin.write(payload);
        for (const peer of clients) {
          if (peer === record || !peer.handshakeSent) continue;
          try { peer.sock.write(encodeFrame(CH_PEER_STDIN, payload)); } catch (e) { /* close handler cleans up */ }
        }
      } else if (channel === CH_UI) {
        // A host's answer/ack for a parked component UI: straight to the agent.
        // Several hosts answering the same request is the agent's own
        // first-answer-wins guard to settle (it then drops the card everywhere).
        if (uiChild && !uiChild.destroyed) {
          try { uiChild.write(payload); } catch (e) { /* agent gone */ }
        }
      } else if (channel === CH_CTRL) {
        onControl(payload);
      }
    }
    function promote() {
      if (promoted || sock.destroyed) return;
      promoted = true;
      record.promoted = true;
      if (identifyTimer) { clearTimeout(identifyTimer); identifyTimer = null; }
      everConnected = true;
      disarmIdle();
      if (lingerTimer) { clearTimeout(lingerTimer); lingerTimer = null; }
      // Multi-writer: join the set; nobody is superseded (the legacy
      // single-writer promote used to end the previous client here).
      clients.add(record);
      idleSince = 0;
      broadcastPeers();
      // Handshake at join time: the journal replay is current (frames emitted
      // while this socket was pending are in it, not lost to a gap).
      if (hello || spawnError) sendHandshake(record);
      if (exitInfo || spawnError) { finish(true); return; }
      // Commands that arrived before identification (a real client's first
      // request) run after the handshake, in order.
      for (const frame of buffered) applyFrame(frame.channel, frame.payload);
      buffered.length = 0;
    }
    function onFrame(channel, payload) {
      if (!promoted) {
        let ctrl = null;
        if (channel === CH_CTRL) {
          try { ctrl = JSON.parse(payload.toString("utf8")); } catch (e) { ctrl = null; }
        }
        if (ctrl && ctrl.t === "probe") {
          // A liveness probe: never a client. No handshake, no supersede.
          try { sock.destroy(); } catch (e) { /* ignore */ }
          return;
        }
        if (ctrl && ctrl.t === "query_peers") {
          // Read-only writer-count query (hosting panel): answer and leave,
          // never a client, never a promote.
          try { sock.write(control({ t: "peers", count: clients.size })); } catch (e) { /* ignore */ }
          try { sock.end(); } catch (e) { /* ignore */ }
          try { setTimeout(function () { sock.destroy(); }, 500).unref(); } catch (e) { /* ignore */ }
          return;
        }
        if (!(ctrl && ctrl.t === "hello_ack")) buffered.push({ channel, payload });
        promote();
        return;
      }
      applyFrame(channel, payload);
    }
    sock.on("data", function (chunk) {
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      let offset = 0;
      while (pending.length - offset >= 5) {
        const channel = pending.readUInt8(offset);
        const length = pending.readUInt32BE(offset + 1);
        if (length > MAX_FRAME_BYTES) { sock.destroy(); return; }
        const end = offset + 5 + length;
        if (pending.length < end) break;
        const payload = pending.subarray(offset + 5, end);
        offset = end;
        onFrame(channel, payload);
        if (sock.destroyed) return;
      }
      if (offset > 0) pending = pending.subarray(offset);
    });
    /**
     * Socket teardown. Only a real writer leaving hands the lifecycle back to
     * the reaper: the idle clock measures ATTACHMENT, so a liveness probe or a
     * writer-count query closing must not push the deadline forward (every
     * probe from the hosting panel used to renew the full timeout — a stale
     * wrapper then never reaped while any UI was polling it).
     */
    function release() {
      if (identifyTimer) { clearTimeout(identifyTimer); identifyTimer = null; }
      if (!clients.delete(record)) return;
      broadcastPeers();
      if (clients.size === 0) armIdle();
    }
    sock.on("error", release);
    sock.on("close", release);
    // Compatibility: an older host attaches and only reads (never identifies).
    // Promote it after the grace so its handshake still arrives.
    identifyTimer = setTimeout(promote, IDENTIFY_GRACE_MS);
    identifyTimer.unref?.();
  }

  function onControl(payload) {
    let frame = null;
    try { frame = JSON.parse(payload.toString("utf8")); } catch (e) { return; }
    if (!frame || frame.t !== "kill") return;
    if (!child || exitInfo) { finish(); return; }
    const signal = typeof frame.signal === "string" && frame.signal ? frame.signal : "SIGTERM";
    try { child.kill(signal); } catch (e) { /* already gone */ }
    killGraceTimer = setTimeout(function () {
      try { child.kill("SIGKILL"); } catch (e) { /* already gone */ }
    }, KILL_GRACE_MS);
    killGraceTimer.unref();
  }

  // ---- socket server ------------------------------------------------------
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  const server = net.createServer(function (sock) {
    // Sockets deliver Buffers by default; the frame parser needs raw bytes.
    attachClient(sock);
  });
  server.on("error", function (err) {
    // A live socket at this path means another wrapper owns the session.
    if (err && err.code === "EADDRINUSE") {
      process.stderr.write("wrapper: session already owned (" + socketPath + ")\n");
      process.exit(3);
    }
    process.stderr.write("wrapper: server error: " + (err && err.message ? err.message : String(err)) + "\n");
    try { server.close(); } catch (e) { /* ignore */ }
    cleanupFiles();
    process.exit(1);
  });

  // Windows named pipes have no filesystem entry: listen directly (a live pipe
  // makes listen fail with EADDRINUSE, which the error handler reports).
  const IS_PIPE = process.platform === "win32"; // named pipe endpoint: no fs entry
  // Stale socket file from a crashed wrapper: only unlink when nothing listens.
  function startServer() {
    if (!IS_PIPE && fs.existsSync(socketPath)) {
      const probe = net.connect({ path: socketPath });
      let settled = false;
      const retry = function () {
        if (settled) return;
        settled = true;
        try { probe.destroy(); } catch (e) { /* ignore */ }
        try { fs.unlinkSync(socketPath); } catch (e) { /* ignore */ }
        listen();
      };
      probe.once("connect", function () {
        if (settled) return;
        settled = true;
        try { probe.destroy(); } catch (e) { /* ignore */ }
        process.stderr.write("wrapper: session already owned (" + socketPath + ")\n");
        process.exit(3);
      });
      probe.once("error", retry);
      probe.setTimeout(500, retry);
      return;
    }
    listen();
  }

  function listen() {
    server.listen(socketPath, function () {
      if (!IS_PIPE) {
        try { fs.chmodSync(socketPath, 0o600); } catch (e) { /* ignore */ }
      }
      try { fs.writeFileSync(readyPath, String(process.pid), { mode: 0o600 }); } catch (e) { /* ignore */ }
      // Before the agent starts: its UI socket must already be listening when it
      // boots (the layer connects on activation, not on the first card).
      startUiRelay();
      spawnAgent();
    });
  }

  function spawnAgent() {
    const env = Object.assign({}, cfg.env && typeof cfg.env === "object" ? cfg.env : process.env);
    // The relay owns the agent's UI socket path: inject it here rather than
    // letting a host hand over one it could never serve again after a restart.
    if (uiRelayPath && uiRelayEnv) env[uiRelayEnv] = uiRelayPath;
    const opts = {
      cwd: cfg.cwd || process.cwd(),
      env: env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true, // console-less parents would otherwise pop a console window per agent
    };
    if (cfg.shell) opts.shell = cfg.shell === true ? true : cfg.shell;
    try {
      child = childProcess.spawn(String(cfg.command), Array.isArray(cfg.args) ? cfg.args.map(String) : [], opts);
    } catch (err) {
      spawnError = err && err.message ? err.message : String(err);
      if (clients.size > 0) {
        for (const record of [...clients]) if (record.promoted && !record.handshakeSent) sendHandshake(record);
        finish(true);
      } else {
        finish();
      }
      return;
    }
    child.on("spawn", function () {
      armIdle();
      hello = {
        t: "hello",
        pid: child.pid,
        wrapperPid: process.pid,
        sessionId: cfg.sessionId,
        agentKey: cfg.agentKey,
        runner: cfg.runner,
        // A host that sees this serves no UI socket of its own: it relays over ch5.
        ...(uiRelayPath ? { uiRelay: true } : {}),
      };
      for (const record of [...clients]) {
        if (record.promoted && !record.handshakeSent) sendHandshake(record);
      }
    });
    child.on("error", function (err) {
      if (exitInfo) return;
      spawnError = err && err.message ? err.message : String(err);
      if (clients.size > 0) {
        for (const record of [...clients]) if (record.promoted && !record.handshakeSent) sendHandshake(record);
        finish(true);
      } else {
        finish();
      }
    });
    if (child.stdout) {
      child.stdout.on("data", function (buf) {
        appendJournal(CH_STDOUT, buf);
        if (clients.size === 0) windowBytes += buf.length;
        if (clients.size > 0) writeAllClients(encodeFrame(CH_STDOUT, buf));
      });
      child.stdout.on("error", function () { /* child died mid-read */ });
    }
    if (child.stderr) {
      child.stderr.on("data", function (buf) {
        appendLog(buf);
        appendJournal(CH_STDERR, buf);
        if (clients.size === 0) windowBytes += buf.length;
        if (clients.size > 0) writeAllClients(encodeFrame(CH_STDERR, buf));
      });
      child.stderr.on("error", function () { /* child died mid-read */ });
    }
    if (child.stdin) {
      child.stdin.on("error", function () { /* EPIPE when the agent exits first */ });
    }
    child.on("exit", function (code, signal) {
      exitInfo = { code: typeof code === "number" ? code : null, signal: signal || null };
      // A dead agent's parked cards can never be answered: dropping the ring keeps
      // the next attach from replaying a request nobody is waiting on.
      uiJournal.length = 0;
      uiJournalBytes = 0;
      disarmIdle();
      if (killGraceTimer) { clearTimeout(killGraceTimer); killGraceTimer = null; }
      // Serve pending handshakes first: a client promoted mid-exit gets the
      // replay plus the terminal exit frame in one flush (and is then skipped
      // by finish via terminalSent).
      for (const record of [...clients]) {
        if (record.promoted && !record.handshakeSent && (hello || spawnError)) sendHandshake(record);
      }
      finish();
    });
  }

  function onSignal(signal) {
    explicitStop = true;
    if (child && !exitInfo) {
      try { child.kill(signal === "SIGINT" ? "SIGTERM" : signal); } catch (e) { /* ignore */ }
      killGraceTimer = setTimeout(function () {
        try { child.kill("SIGKILL"); } catch (e) { /* ignore */ }
      }, KILL_GRACE_MS);
      killGraceTimer.unref();
      return;
    }
    shutdown(0);
  }
  process.on("SIGTERM", function () { onSignal("SIGTERM"); });
  process.on("SIGINT", function () { onSignal("SIGINT"); });
  process.on("uncaughtException", function (err) {
    try { process.stderr.write("wrapper: uncaught: " + (err && err.stack ? err.stack : String(err)) + "\n"); } catch (e) { /* ignore */ }
    if (child && !exitInfo) {
      try { child.kill("SIGTERM"); } catch (e) { /* ignore */ }
    }
    setTimeout(function () { shutdown(1); }, 200);
  });

  openLog();
  startServer();
}

main();
