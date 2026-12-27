#!/usr/bin/env node
/**
 * Test runner for the 48 development host.
 *
 * By default all GUI tests run on the aiti-ui-env virtual desktop (headless
 * Xvfb/openbox/picom). Set AITI_TEST_USE_HOST_DESKTOP=1 to keep the caller's
 * DISPLAY (for an explicit host-desktop run).
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const UI_ENV = process.env.AITI_UI_ENV_URL || "http://127.0.0.1:30142/dev/api/extensions/aiti-ui-env";

async function jsonFetch(url, body) {
  let last;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body || {}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) throw new Error(`${url}: HTTP ${res.status} ${data.error || ""}`);
      return data;
    } catch (e) {
      last = e;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw last;
}

async function virtualDesktopEnv() {
  await jsonFetch(`${UI_ENV}/headless`, { action: "start" });
  const resolved = await jsonFetch(`${UI_ENV}/resolve`, { prefer: "headless" });
  if (!resolved.env?.DISPLAY) throw new Error("aiti-ui-env resolve returned no DISPLAY");
  return resolved.env;
}

function run(file, args, env) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { stdio: "inherit", env });
    child.once("error", (e) => { console.error(e.message); resolve(1); });
    child.once("close", (code) => resolve(code ?? 1));
  });
}

const useHost = process.env.AITI_TEST_USE_HOST_DESKTOP === "1";
let env = { ...process.env };
// One temp root owned by this suite: every test's mkdtemp lands here and the whole
// tree is removed when the run ends, even when an individual test forgets its own
// cleanup. Set AITI_VS_TEST_KEEP_TMP=1 to keep it for debugging.
const testTmp = mkdtempSync(join(tmpdir(), "vs-test-run-"));
env = { ...env, TMPDIR: testTmp, TMP: testTmp, TEMP: testTmp };
const cleanupTestTmp = () => {
  if (process.env.AITI_VS_TEST_KEEP_TMP === "1") {
    console.warn(`[test] keeping temp root: ${testTmp}`);
    return;
  }
  try { rmSync(testTmp, { recursive: true, force: true }); } catch { /* best effort */ }
};
process.on("exit", cleanupTestTmp);
process.on("SIGINT", () => { cleanupTestTmp(); process.exit(130); });
process.on("SIGTERM", () => { cleanupTestTmp(); process.exit(143); });
if (!useHost) {
  try {
    const virtual = await virtualDesktopEnv();
    env = { ...env, ...Object.fromEntries(Object.entries(virtual).filter(([, v]) => typeof v === "string" && v !== "")) };
    console.log(`[test] aiti-ui-env virtual desktop ${env.DISPLAY} (${env.XAUTHORITY || "no XAUTHORITY"})`);
  } catch (e) {
    console.error(`[test] cannot start aiti-ui-env virtual desktop: ${e.message}`);
    console.error("[test] set AITI_TEST_USE_HOST_DESKTOP=1 to use the caller's DISPLAY explicitly");
    process.exit(1);
  }
} else {
  console.log(`[test] host desktop ${process.env.DISPLAY || "(no DISPLAY)"}`);
}

// Warm the dev instance: an extension reload rebuilds module state, and a request
// arriving before the new instance finished activating answers "workspaces not
// initialized". One cheap GET makes the suite deterministic right after a deploy.
{
  const uiUrl = process.env.AITI_VIDEO_STUDIO_UI_URL || "http://127.0.0.1:30142/dev/";
  const probe = `${uiUrl.replace(/\/$/, "")}/api/extensions/aiti-video-studio/workspaces`;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(probe, { signal: AbortSignal.timeout(5000) });
      if (r.ok) break;
    } catch { /* dev instance not running: tests skip themselves */ }
    await new Promise((r) => setTimeout(r, 1500));
  }
}

// Pin the desktop env for the whole suite: a test that mutates process.env.DISPLAY
// (caption/widget tests) or a restarted Xvfb must not leak into later GUI tests.
if (env.DISPLAY) env.AITI_TEST_DISPLAY = env.DISPLAY;
if (env.XAUTHORITY) env.AITI_TEST_XAUTHORITY = env.XAUTHORITY;

const files = readdirSync(join(import.meta.dirname)).filter((f) => f.endsWith(".test.mjs")).sort().map((f) => join(import.meta.dirname, f));
// The shared Xvfb occasionally dies mid-suite; re-check before each GUI-heavy run so a
// dead display is reported as a skip, not a false failure. Tests also re-check at start.
async function ensureDisplay() {
  if (useHost) return;
  try { await jsonFetch(`${UI_ENV}/headless`, { action: "start" }); } catch { /* reported by the run */ }
}
await ensureDisplay();

/** Run node --test over a file list, echoing output and returning the exit code. */
function runTests(list) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, ["--test", "--test-concurrency=1", ...list], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => { out += d.toString(); process.stdout.write(d); });
    child.stderr.on("data", (d) => { out += d.toString(); process.stderr.write(d); });
    child.once("close", (c) => resolvePromise({ code: c ?? 1, out }));
  });
}

let { code, out } = await runTests(files);
if (code !== 0) {
  // Several suites share one Xvfb and one dev server; a browser closing mid-run or a
  // leftover window over a probe surfaces as a failure that has nothing to do with the
  // change under test. Retry only the failing files once — a real regression keeps
  // failing when isolated, a flake goes green.
  const failed = [...new Set([...out.matchAll(/test at (tools\/[\w.-]+\.test\.mjs):/g)].map((m) => m[1]))];
  if (failed.length) {
    console.warn(`[test] retrying ${failed.length} failing file(s) in isolation: ${failed.join(", ")}`);
    await ensureDisplay();
    const retry = await runTests(failed.map((f) => join(import.meta.dirname, "..", f)));
    if (retry.code === 0) {
      console.warn(`[test] flaky on the full run, green in isolation: ${failed.join(", ")}`);
      code = 0;
    } else {
      code = retry.code;
    }
  }
}
if (code === 0) code = await run(process.execPath, ["--experimental-strip-types", join(import.meta.dirname, "cjk-audit.mjs"), "--strict"], env);
process.exit(code);
