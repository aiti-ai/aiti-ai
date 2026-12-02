#!/usr/bin/env node
/**
 * Cold-install pi subprocess agent start probe (release-chain companion to
 * the extension panel sweep).
 *
 * Creates a REAL local pi session on a cold-install sandbox instance —
 * POST /api/agent/new, the exact path every "Pi (built-in)" session takes —
 * and asserts the subprocess runtime actually came up:
 *   - the route must answer 200 with success:true and a sessionId.
 *     startRpcSession awaits the wrapper spawn AND a get_state RPC round-trip,
 *     so a 200 means the pi subprocess started and speaks the wire protocol;
 *   - the session must be visible via GET /api/sessions/<id>;
 *   - the probe then deletes the session (stops the idle subprocess and
 *     removes the file) so no orphan pi processes outlive the sandbox.
 *
 * This is the regression net for bugs the panel sweep cannot see: extension
 * panels render fine while session creation 500s. Real case (aiti-pi-agent
 * 0.1.19, 2026-12): a bare `home` reference in ensureBridgeMcpEntry crashed
 * every tier-2 session spawn with PI_CODING_AGENT_DIR unset — i.e. always in
 * production, never in tests that set the variable, and invisible to a
 * render-only sweep.
 *
 * Requirements: the pi CLI must be reachable on the PATH of the sandbox
 * server's env (the smoke orchestrator inherits it), and the server env must
 * NOT pin PI_CODING_AGENT_DIR (the unset fallback is the path this probe
 * exists to cover).
 *
 * Usage:
 *   node scripts/e2e-cold-pi-agent-start.mjs --base http://127.0.0.1:30461
 *   ... --cwd <dir>       # use this existing directory as the session cwd
 *
 * Exit 0 = green, 1 = probe failed, 2 = usage/environment error.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const argv = process.argv.slice(2);
const getOpt = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const base = (getOpt("--base") || process.env.PI_WEB_E2E_BASE || "http://127.0.0.1:30147").replace(/\/$/, "");
const explicitCwd = getOpt("--cwd");

const log = (s) => process.stdout.write(s + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (explicitCwd && !existsSync(explicitCwd)) {
  process.stderr.write(`[pi-agent] --cwd does not exist: ${explicitCwd}\n`);
  process.exit(2);
}

const probedCwd = explicitCwd || mkdtempSync(join(tmpdir(), "pi-agent-start-probe-"));
let sessionId = null;
let failed = false;

try {
  // ---- 1) create a real local pi session (awaited spawn + RPC handshake) ----
  log(`[pi-agent] POST /api/agent/new (cwd=${probedCwd}) …`);
  const res = await fetch(`${base}/api/agent/new`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cwd: probedCwd, type: "ensure_session" }),
    signal: AbortSignal.timeout(60_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body?.success || !body?.sessionId) {
    failed = true;
    log(`  ✗ create failed: HTTP ${res.status} ${JSON.stringify(body).slice(0, 300)}`);
    if (res.status >= 500) {
      log(`  (a 5xx here is the session-spawn regression class — e.g. aiti-pi-agent`);
      log(`   0.1.19's \`home is not defined\` crashed exactly this route. Check the`);
      log(`   server log; also confirm the pi CLI is on the server env's PATH —`);
      log(`   a missing CLI surfaces here as a spawn error too.)`);
    }
  } else {
    sessionId = body.sessionId;
    log(`  ✓ session ${sessionId} spawned and answered get_state`);
  }

  // ---- 2) the session must be resolvable through the session API ----
  if (sessionId && !failed) {
    let visible = false;
    let lastStatus = 0;
    for (let attempt = 0; attempt < 3 && !visible; attempt++) {
      const detail = await fetch(`${base}/api/sessions/${encodeURIComponent(sessionId)}`, { signal: AbortSignal.timeout(15_000) });
      lastStatus = detail.status;
      if (detail.ok) visible = true;
      else await sleep(2000);
    }
    if (visible) log(`  ✓ session visible via GET /api/sessions/<id>`);
    else {
      failed = true;
      log(`  ✗ session not resolvable after create: HTTP ${lastStatus}`);
    }
  }

  // ---- 3) cleanup: stop the idle subprocess and delete the session ----
  if (sessionId) {
    let stopped = false;
    for (let attempt = 0; attempt < 3 && !stopped; attempt++) {
      const del = await fetch(`${base}/api/sessions/${encodeURIComponent(sessionId)}`, {
        method: "DELETE",
        signal: AbortSignal.timeout(30_000),
      });
      if (del.ok || del.status === 404) { stopped = true; break; }
      // 409 = the wrapper is still settling; give it a moment and retry.
      await sleep(3000);
    }
    if (stopped) log(`  ✓ session stopped and deleted (no orphan pi processes)`);
    else {
      failed = true;
      log(`  ✗ could not delete the probe session — an orphan pi process may outlive the sandbox`);
    }
  }
} catch (e) {
  failed = true;
  log(`[pi-agent] probe error: ${e?.message ?? e}`);
} finally {
  if (!explicitCwd) {
    try { rmSync(probedCwd, { recursive: true, force: true, maxRetries: 2 }); } catch { /* best effort */ }
  }
}

log(failed ? "[pi-agent] FAIL" : "[pi-agent] GREEN");
process.exit(failed ? 1 : 0);
