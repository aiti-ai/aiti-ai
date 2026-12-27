import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * End-to-end coverage for the ai-decide tool loop:
 *   mock OpenAI-compatible server returns a tool sequence
 *     {"tool":"page.snapshot"} → {"tool":"page.click",...} → {"value":"..."}
 *   the real runner executes the tools against a real page, and the decision is
 *   written back with toolCalls audited in status.json.
 */

const CLI = new URL("../cli/aiti-video-studio.mjs", import.meta.url).pathname;

/** Desktop env pinned by run-tests.mjs (a test that mutates process.env must not leak). */
const desktopEnv = {
  ...(process.env.AITI_TEST_DISPLAY ? { DISPLAY: process.env.AITI_TEST_DISPLAY } : {}),
  ...(process.env.AITI_TEST_XAUTHORITY ? { XAUTHORITY: process.env.AITI_TEST_XAUTHORITY } : {}),
};

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, ...env, AITI_TEST_USE_HOST_DESKTOP: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function fixtureServer() {
  return createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body>
      <h1 id="title">Tool fixture</h1>
      <input id="name" value="" />
      <button id="go" onclick="document.getElementById('status').textContent='clicked'">Go</button>
      <p id="status">idle</p>
    </body></html>`);
  });
}

function mockAiServer(script, sink = null) {
  let call = 0;
  return createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      if (sink) sink.push(body);
      const reply = script[Math.min(call, script.length - 1)];
      call++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "mock", choices: [{ message: { role: "assistant", content: reply } }] }));
    });
  });
}

test("ai-decide tool loop drives the live page and records the audit", { timeout: 120_000 }, async () => {
  const fixture = fixtureServer();
  const bodies = [];
  const ai = mockAiServer([
    JSON.stringify({ tool: "page.info" }),
    JSON.stringify({ tool: "page.snapshot" }),
    JSON.stringify({ tool: "page.click", args: { selector: "#go" } }),
    JSON.stringify({ tool: "page.waitFor", args: { selector: "#status", state: "visible" } }),
    JSON.stringify({ value: "tool-loop-ok" }),
  ], bodies);
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  await new Promise((r) => ai.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-ai-tools-"));
  const project = join(root, "demo");
  mkdirSync(project, { recursive: true });
  const url = `http://127.0.0.1:${fixture.address().port}/`;
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "AI tool loop",
    target: { url, viewport: { width: 640, height: 360 }, headless: true, browserLanguage: "en-US" },
    capture: { mode: "jpeg-stitch", fps: 10 },
    pacing: { preStepMs: 30, settleMs: 60, minStepMs: 150, holdScale: 1, postStepMs: 30 },
    vars: { picked: "" },
    steps: [
      { action: "goto", url: "{{target.url}}" },
      { action: "ai-decide", id: "pick", prompt: "Click Go then report the status marker", output: "var:picked", context: ["dom"], timeout: 60 },
      { action: "wait", ms: 80 },
    ],
  }, null, 2));
  try {
    const res = await runCli(
      ["record", project, "--json", "--no-compose", "--ai-url", `http://127.0.0.1:${ai.address().port}/v1`, "--ai-model", "mock"],
      { AITI_VS_DATA_ROOT: join(root, "data") },
    );
    assert.equal(res.code, 0, res.stderr);
    const events = res.stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(events.some((e) => e.resolved === "decision" && e.via === "ai"), res.stdout.slice(-1500));
    assert.ok(events.some((e) => e.toolCalls >= 1), "expected a toolCalls progress event");
    const runDir = join(project, "runs");
    const { readdirSync } = await import("node:fs");
    const dirs = readdirSync(runDir).filter((d) => !d.startsWith("."));
    assert.ok(dirs.length >= 1, "run directory missing");
    const status = JSON.parse(readFileSync(join(runDir, dirs[0], "status.json"), "utf8"));
    assert.ok(Array.isArray(status.toolCalls) && status.toolCalls.length >= 3, JSON.stringify(status.toolCalls));
    const names = status.toolCalls.map((c) => c.name);
    assert.ok(names.includes("page.info"), names.join(","));
    assert.ok(names.includes("page.snapshot"), names.join(","));
    assert.ok(names.includes("page.click"), names.join(","));
    assert.ok(status.toolCalls.every((c) => c.ok), JSON.stringify(status.toolCalls));
    // the resolved answer must survive in status.json (vars are invisible afterwards)
    assert.equal(status.decisions?.pick?.value, "tool-loop-ok", JSON.stringify(status.decisions));
    // ... and survive a later compose pass over the same run directory
    const composed = await runCli(["compose", project, "--json"], { AITI_VS_DATA_ROOT: join(root, "data") });
    assert.equal(composed.code, 0, composed.stderr);
    const afterCompose = JSON.parse(readFileSync(join(runDir, dirs[0], "status.json"), "utf8"));
    assert.equal(afterCompose.decisions?.pick?.value, "tool-loop-ok", `compose dropped the audit: ${JSON.stringify(afterCompose.decisions)}`);
    // two AI steps in one scene must not overwrite each other's audit trail
    assert.equal(names.filter((n) => n === "page.snapshot").length, 1, names.join(","));
    // Protocol guard: the host text channel returns empty completions when the history
    // carries `assistant` turns (found against a real provider — mocks do not care).
    assert.ok(bodies.length >= 4, `expected >=4 AI turns, got ${bodies.length}`);
    for (const b of bodies) {
      const parsed = JSON.parse(b);
      const roles = (parsed.messages || []).map((m) => m.role);
      assert.ok(!roles.includes("assistant"), `assistant role must not appear in tool-loop history: ${roles.join(",")}`);
    }
  } finally {
    fixture.close();
    ai.close();
  }
});

test("unlisted tool names are rejected and audited; the loop recovers", { timeout: 120_000 }, async () => {
  const fixture = fixtureServer();
  // The catalog only advertises page.*/cdp.* — a model that hallucinates (or is
  // prompt-injected into) "shell.exec" must get a tool-error, never an execution.
  const ai = mockAiServer([
    JSON.stringify({ tool: "shell.exec", args: { cmd: "rm -rf /" } }),
    JSON.stringify({ value: "recovered" }),
  ]);
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  await new Promise((r) => ai.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-ai-tools-negative-"));
  const project = join(root, "demo");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "AI tool negative",
    target: { url: `http://127.0.0.1:${fixture.address().port}/`, viewport: { width: 640, height: 360 }, headless: true },
    capture: { mode: "jpeg-stitch", fps: 10 },
    pacing: { preStepMs: 20, settleMs: 50, minStepMs: 120, holdScale: 1, postStepMs: 20 },
    vars: { picked: "" },
    steps: [
      { action: "goto", url: "{{target.url}}" },
      { action: "ai-decide", id: "pick", prompt: "Report ok", output: "var:picked", context: ["dom"], timeout: 60 },
    ],
  }, null, 2));
  try {
    const res = await runCli(
      ["record", project, "--json", "--no-compose", "--ai-url", `http://127.0.0.1:${ai.address().port}/v1`, "--ai-model", "mock"],
      { AITI_VS_DATA_ROOT: join(root, "data") },
    );
    assert.equal(res.code, 0, res.stderr);
    const { readdirSync } = await import("node:fs");
    const dirs = readdirSync(join(project, "runs")).filter((d) => !d.startsWith("."));
    const status = JSON.parse(readFileSync(join(project, "runs", dirs[0], "status.json"), "utf8"));
    assert.ok(Array.isArray(status.toolCalls), "toolCalls missing");
    const forbidden = status.toolCalls.find((c) => c.name === "shell.exec");
    assert.ok(forbidden, "forbidden tool should be recorded");
    assert.equal(forbidden.ok, false, "forbidden tool must fail");
    assert.match(String(forbidden.error || ""), /not allowed/i);
  } finally {
    fixture.close();
    ai.close();
  }
});

test("ai-fix tool loop can inspect the page then return a patch", { timeout: 120_000 }, async () => {
  const fixture = fixtureServer();
  const ai = mockAiServer([
    JSON.stringify({ tool: "page.snapshot" }),
    JSON.stringify({ tool: "page.click", args: { selector: "#go" } }),
    JSON.stringify({ patch: { selector: "#go", timeoutMs: 3000 } }),
  ]);
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  await new Promise((r) => ai.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-ai-fix-tools-"));
  const project = join(root, "demo");
  mkdirSync(project, { recursive: true });
  const url = `http://127.0.0.1:${fixture.address().port}/`;
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "AI fix tools",
    onError: "ai-fix",
    heal: { maxFixes: 2 },
    target: { url, viewport: { width: 640, height: 360 }, headless: true },
    capture: { mode: "jpeg-stitch", fps: 10 },
    pacing: { preStepMs: 20, settleMs: 50, minStepMs: 120, holdScale: 1, postStepMs: 20 },
    steps: [
      { action: "goto", url: "{{target.url}}" },
      { action: "click", selector: "#does-not-exist", timeoutMs: 400 },
      { action: "wait", ms: 60 },
    ],
  }, null, 2));
  try {
    const res = await runCli(
      ["record", project, "--json", "--no-compose", "--ai-url", `http://127.0.0.1:${ai.address().port}/v1`, "--ai-model", "mock"],
      { AITI_VS_DATA_ROOT: join(root, "data") },
    );
    assert.equal(res.code, 0, res.stderr);
    const { readdirSync } = await import("node:fs");
    const dirs = readdirSync(join(project, "runs")).filter((d) => !d.startsWith("."));
    const status = JSON.parse(readFileSync(join(project, "runs", dirs[0], "status.json"), "utf8"));
    const names = (status.toolCalls || []).map((c) => c.name);
    assert.ok(names.includes("page.snapshot"), names.join(","));
    assert.ok(names.includes("page.click"), names.join(","));
    const scene = JSON.parse(readFileSync(join(project, "scene.json"), "utf8"));
    assert.equal(scene.steps[1].selector, "#go", "patch should be written back to scene.json");
  } finally {
    fixture.close();
    ai.close();
  }
});

test("desktop surface exposes desktop tools and a window-based decision", { timeout: 120_000, skip: process.platform !== "linux" ? "desktop tools are Linux/X11-tested here" : false }, async () => {
  if (!process.env.DISPLAY) return; // the package test runner injects the ui-env display
  const ai = mockAiServer([
    JSON.stringify({ tool: "desktop.windows" }),
    JSON.stringify({ tool: "desktop.screenshot" }),
    JSON.stringify({ value: "desktop-ok" }),
  ]);
  await new Promise((r) => ai.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-ai-desktop-"));
  const project = join(root, "demo");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "AI desktop tools",
    surface: "desktop",
    target: { display: "host" },
    system: { capture: { region: { x: 0, y: 0, width: 640, height: 480 }, fps: 10 } },
    vars: { picked: "" },
    steps: [
      { action: "ai-decide", id: "pick", prompt: "List the windows, then answer", output: "var:picked", timeout: 60 },
      { action: "os-wait", ms: 80 },
    ],
  }, null, 2));
  try {
    const res = await runCli(
      ["record", project, "--json", "--no-compose", "--ai-url", `http://127.0.0.1:${ai.address().port}/v1`, "--ai-model", "mock"],
      { AITI_VS_DATA_ROOT: join(root, "data") },
    );
    assert.equal(res.code, 0, res.stderr);
    const { readdirSync } = await import("node:fs");
    const dirs = readdirSync(join(project, "runs")).filter((d) => !d.startsWith("."));
    const status = JSON.parse(readFileSync(join(project, "runs", dirs[0], "status.json"), "utf8"));
    const names = (status.toolCalls || []).map((c) => c.name);
    assert.ok(names.includes("desktop.windows"), names.join(","));
    assert.ok(names.includes("desktop.screenshot"), names.join(","));
  } finally {
    ai.close();
  }
});

test("page.snapshot masks redacted element text before it reaches the model", { timeout: 120_000 }, async () => {
  const secret = "HUNTER2-SECRET-VALUE";
  const fixture = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body>
      <h1 id="title">Redact fixture</h1>
      <input id="token" value="${secret}" />
      <p id="safe">public text</p>
    </body></html>`);
  });
  const bodies = [];
  const ai = mockAiServer([
    JSON.stringify({ tool: "page.snapshot" }),
    JSON.stringify({ value: "done" }),
  ], bodies);
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  await new Promise((r) => ai.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-ai-redact-"));
  const project = join(root, "demo");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "AI redact",
    redact: [{ selector: "#token", mode: "blur" }],
    target: { url: `http://127.0.0.1:${fixture.address().port}/`, viewport: { width: 640, height: 360 }, headless: true },
    capture: { mode: "jpeg-stitch", fps: 10 },
    pacing: { preStepMs: 20, settleMs: 50, minStepMs: 120, holdScale: 1, postStepMs: 20 },
    vars: { picked: "" },
    steps: [
      { action: "goto", url: "{{target.url}}" },
      { action: "ai-decide", id: "pick", prompt: "Inspect the page", output: "var:picked", context: ["dom"], timeout: 60 },
    ],
  }, null, 2));
  try {
    const res = await runCli(
      ["record", project, "--json", "--no-compose", "--ai-url", `http://127.0.0.1:${ai.address().port}/v1`, "--ai-model", "mock"],
      { AITI_VS_DATA_ROOT: join(root, "data") },
    );
    assert.equal(res.code, 0, res.stderr);
    // The DOM the model receives must not contain the secret; the plain value is masked.
    const { readdirSync } = await import("node:fs");
    const dirs = readdirSync(join(project, "runs")).filter((d) => !d.startsWith("."));
    const status = JSON.parse(readFileSync(join(project, "runs", dirs[0], "status.json"), "utf8"));
    const snapshotCall = (status.toolCalls || []).find((c) => c.name === "page.snapshot");
    assert.ok(snapshotCall?.ok, JSON.stringify(status.toolCalls));
    // nothing in the run directory should contain the secret in a model-facing artifact
    const domFile = join(project, "runs", dirs[0], "shots");
    let leaked = false;
    const walk = (dir) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".html") || e.name.endsWith(".json")) {
          try { if (readFileSync(p, "utf8").includes(secret) && /ai-tools|snapshot/.test(e.name)) leaked = true; } catch { /* binary */ }
        }
      }
    };
    try { walk(domFile); } catch { /* no shots dir */ }
    assert.equal(leaked, false, "redacted value leaked into an AI-facing snapshot");
    assert.ok(bodies.length >= 2, `expected >=2 AI requests, got ${bodies.length}`);
    for (const b of bodies) {
      assert.ok(!b.includes(secret), "redacted value leaked into a model request payload");
    }
  } finally {
    fixture.close();
    ai.close();
  }
});

test("ai.tools.mutations=false blocks page mutations end to end", { timeout: 120_000 }, async () => {
  const fixture = fixtureServer();
  const ai = mockAiServer([
    JSON.stringify({ tool: "page.snapshot" }),
    JSON.stringify({ tool: "page.click", args: { selector: "#go" } }),
    JSON.stringify({ value: "read-only-ok" }),
  ]);
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  await new Promise((r) => ai.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-ai-tools-ro-"));
  const project = join(root, "demo");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "AI tools read-only",
    target: { url: `http://127.0.0.1:${fixture.address().port}/`, viewport: { width: 640, height: 360 }, headless: true },
    capture: { mode: "jpeg-stitch", fps: 10 },
    pacing: { preStepMs: 20, settleMs: 50, minStepMs: 120, holdScale: 1, postStepMs: 20 },
    vars: { picked: "" },
    steps: [
      { action: "goto", url: "{{target.url}}" },
      { action: "ai-decide", id: "pick", prompt: "Inspect, then answer", output: "var:picked", context: ["dom"], timeout: 60 },
    ],
  }, null, 2));
  try {
    const res = await runCli(
      ["record", project, "--json", "--no-compose", "--ai-url", `http://127.0.0.1:${ai.address().port}/v1`, "--ai-model", "mock"],
      { AITI_VS_DATA_ROOT: join(root, "data"), AITI_VS_FEATURES: JSON.stringify({ "ai.tools.mutations": false }) },
    );
    assert.equal(res.code, 0, res.stderr);
    const { readdirSync } = await import("node:fs");
    const dirs = readdirSync(join(project, "runs")).filter((d) => !d.startsWith("."));
    const status = JSON.parse(readFileSync(join(project, "runs", dirs[0], "status.json"), "utf8"));
    const calls = status.toolCalls || [];
    const snapshot = calls.find((c) => c.name === "page.snapshot");
    const click = calls.find((c) => c.name === "page.click");
    assert.ok(snapshot?.ok, "read tools must still work: " + JSON.stringify(calls));
    assert.ok(click, "the attempted mutation must be audited: " + JSON.stringify(calls));
    assert.equal(click.ok, false, "mutation must be blocked");
    assert.match(String(click.error || ""), /not allowed/i);
  } finally {
    fixture.close();
    ai.close();
  }
});

test("desktop surface ai-fix patches a failing step and retries", { timeout: 120_000, skip: process.platform !== "linux" ? "desktop fix is Linux/X11-tested here" : false }, async () => {
  if (!process.env.DISPLAY) return;
  const ai = mockAiServer([
    JSON.stringify({ tool: "desktop.windows" }),
    JSON.stringify({ patch: { app: "xmessage" } }),
  ]);
  await new Promise((r) => ai.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-ai-desktop-fix-"));
  const project = join(root, "demo");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "Desktop ai-fix",
    surface: "desktop",
    onError: "ai-fix",
    heal: { maxFixes: 1 },
    target: { display: "host" },
    system: { capture: { region: { x: 0, y: 0, width: 640, height: 480 }, fps: 10 } },
    steps: [
      // not in the AITI_OS_APPS whitelist → doOs throws (deterministic failure)
      { action: "os-launch", app: "definitely-not-whitelisted" },
      { action: "os-wait", ms: 60 },
    ],
  }, null, 2));
  try {
    const res = await runCli(
      ["record", project, "--json", "--no-compose", "--ai-url", `http://127.0.0.1:${ai.address().port}/v1`, "--ai-model", "mock"],
      { AITI_VS_DATA_ROOT: join(root, "data") },
    );
    const { readdirSync } = await import("node:fs");
    const dirs = readdirSync(join(project, "runs")).filter((d) => !d.startsWith("."));
    const runDir = join(project, "runs", dirs[0]);
    const status = JSON.parse(readFileSync(join(runDir, "status.json"), "utf8"));
    const names = (status.toolCalls || []).map((c) => c.name);
    assert.ok(names.includes("desktop.windows"), `expected desktop.windows tool call, got ${names.join(",")}`);
    // The desktop patch surface must accept os-* fields (app/args/title/...), which is
    // what the desktop ai-fix whitelist adds on top of the Playwright keys.
    const scene = JSON.parse(readFileSync(join(project, "scene.json"), "utf8"));
    assert.equal(scene.steps[0].app, "xmessage", "desktop patch must be written back to scene.json");
    const events = res.stdout.trim().split("\n").map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(events.some((e) => e.resolved === "fix" && e.patch && e.patch.app === "xmessage"), "expected a resolved fix event carrying the desktop patch");
  } finally {
    ai.close();
  }
});

test("step.until rejects a premature answer and feeds the reason back", { timeout: 120_000 }, async () => {
  const fixture = fixtureServer();
  // 1) claims success while #status still says "idle" → until rejects it
  // 2) then actually clicks Go
  // 3) answers again, now the assertion holds
  const ai = mockAiServer([
    JSON.stringify({ value: "done" }),
    JSON.stringify({ tool: "page.click", args: { selector: "#go" } }),
    JSON.stringify({ value: "done" }),
  ]);
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  await new Promise((r) => ai.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-ai-until-"));
  const project = join(root, "demo");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "AI until",
    target: { url: `http://127.0.0.1:${fixture.address().port}/`, viewport: { width: 640, height: 360 }, headless: true },
    capture: { mode: "jpeg-stitch", fps: 10 },
    pacing: { preStepMs: 20, settleMs: 50, minStepMs: 120, holdScale: 1, postStepMs: 20 },
    vars: { result: "" },
    steps: [
      { action: "goto", url: "{{target.url}}" },
      {
        action: "ai-decide", id: "press-go", prompt: "Click Go so the status becomes clicked",
        output: "var:result", context: ["dom"], timeout: 90,
        until: { selector: "#status", state: "text", text: "clicked", timeoutMs: 1500, retries: 2 },
      },
    ],
  }, null, 2));
  try {
    const res = await runCli(
      ["record", project, "--json", "--no-compose", "--ai-url", `http://127.0.0.1:${ai.address().port}/v1`, "--ai-model", "mock"],
      { AITI_VS_DATA_ROOT: join(root, "data") },
    );
    assert.equal(res.code, 0, res.stderr);
    const events = res.stdout.trim().split("\n").map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(events.some((e) => e.retry === 1 && /does not contain|visible/i.test(String(e.reason || ""))),
      "expected a retry event carrying the assertion reason: " + JSON.stringify(events.filter((e) => e.retry)));
    const { readdirSync } = await import("node:fs");
    const dirs = readdirSync(join(project, "runs")).filter((d) => !d.startsWith("."));
    const status = JSON.parse(readFileSync(join(project, "runs", dirs[0], "status.json"), "utf8"));
    const names = (status.toolCalls || []).map((c) => c.name);
    assert.ok(names.includes("page.click"), `expected the corrective click, got ${names.join(",")}`);
    assert.ok(status.warnings.some((w) => /rejected by until/.test(w)), JSON.stringify(status.warnings));
  } finally {
    fixture.close();
    ai.close();
  }
});

test("step.until with retries=0 fails fast instead of looping", { timeout: 120_000 }, async () => {
  const fixture = fixtureServer();
  const ai = mockAiServer([JSON.stringify({ value: "done" })]);
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  await new Promise((r) => ai.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-ai-until0-"));
  const project = join(root, "demo");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "AI until zero",
    target: { url: `http://127.0.0.1:${fixture.address().port}/`, viewport: { width: 640, height: 360 }, headless: true },
    capture: { mode: "jpeg-stitch", fps: 10 },
    pacing: { preStepMs: 20, settleMs: 50, minStepMs: 120, holdScale: 1, postStepMs: 20 },
    vars: { result: "" },
    steps: [
      { action: "goto", url: "{{target.url}}" },
      {
        action: "ai-decide", id: "press-go", prompt: "Click Go",
        output: "var:result", context: ["dom"], timeout: 60, onTimeout: "abort",
        until: { selector: "#status", state: "text", text: "clicked", timeoutMs: 500, retries: 0 },
      },
    ],
  }, null, 2));
  try {
    const res = await runCli(
      ["record", project, "--json", "--no-compose", "--ai-url", `http://127.0.0.1:${ai.address().port}/v1`, "--ai-model", "mock"],
      { AITI_VS_DATA_ROOT: join(root, "data") },
    );
    assert.notEqual(res.code, 0, "run must fail when until never holds and retries=0");
    assert.match(res.stderr, /until/i);
  } finally {
    fixture.close();
    ai.close();
  }
});

test("console/network tools surface page errors and failed requests", { timeout: 120_000 }, async () => {
  const fixture = createServer((req, res) => {
    if (req.url === "/missing") { res.writeHead(404); res.end("nope"); return; }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body>
      <h1 id="title">Diag fixture</h1>
      <script>
        console.warn("warn-marker-42");
        console.error("error-marker-7");
        setTimeout(() => { throw new Error("boom-marker-9"); }, 50);
        fetch("/missing").catch(() => {});
      </script>
    </body></html>`);
  });
  const bodies = [];
  const ai = mockAiServer([
    JSON.stringify({ tool: "page.console", args: { level: "error", limit: 10 } }),
    JSON.stringify({ tool: "page.network", args: { limit: 10 } }),
    JSON.stringify({ tool: "cdp.snapshot", args: { maxChars: 2000 } }),
    JSON.stringify({ value: "diag-ok" }),
  ], bodies);
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  await new Promise((r) => ai.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-ai-diag-"));
  const project = join(root, "demo");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "AI diag",
    target: { url: `http://127.0.0.1:${fixture.address().port}/`, viewport: { width: 640, height: 360 }, headless: true },
    capture: { mode: "jpeg-stitch", fps: 10 },
    pacing: { preStepMs: 20, settleMs: 50, minStepMs: 120, holdScale: 1, postStepMs: 20 },
    vars: { r: "" },
    steps: [
      { action: "goto", url: "{{target.url}}" },
      { action: "wait", ms: 400 },
      { action: "ai-decide", id: "diag", prompt: "Report the page errors", output: "var:r", context: ["dom"], timeout: 60 },
    ],
  }, null, 2));
  try {
    const res = await runCli(
      ["record", project, "--json", "--no-compose", "--ai-url", `http://127.0.0.1:${ai.address().port}/v1`, "--ai-model", "mock"],
      { AITI_VS_DATA_ROOT: join(root, "data") },
    );
    assert.equal(res.code, 0, res.stderr);
    const { readdirSync } = await import("node:fs");
    const dirs = readdirSync(join(project, "runs")).filter((d) => !d.startsWith("."));
    const runDir = join(project, "runs", dirs[0]);
    const log = readFileSync(join(runDir, "ai-tools.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const consoleCall = log.find((r) => r.name === "page.console");
    assert.ok(consoleCall?.ok, JSON.stringify(log.map((r) => r.name)));
    const entries = consoleCall.result.entries || [];
    assert.ok(entries.some((e) => /error-marker-7/.test(e.text)), `console entries: ${JSON.stringify(entries)}`);
    const netCall = log.find((r) => r.name === "page.network");
    assert.ok((netCall.result.entries || []).some((e) => e.status === 404 || /404/.test(String(e.error))),
      `network entries: ${JSON.stringify(netCall?.result)}`);
    const snap = log.find((r) => r.name === "cdp.snapshot");
    assert.ok(Array.isArray(snap?.result?.console), "cdp.snapshot must carry the console tail");
    // The diagnostics must also reach the model up front (initial evidence), not just
    // through an explicit tool call — ai-fix needs them without asking.
    assert.ok(bodies.some((b) => /error-marker-7/.test(b)), "console errors must be part of the initial evidence");
  } finally {
    fixture.close();
    ai.close();
  }
});

test("live controls: a paused runner refuses mutating tools but still reads", { timeout: 120_000 }, async () => {
  // Drives the runner's stdin protocol directly: pause → mutating tool rejected →
  // resume → mutation allowed. This is the live-presentation safety rule.
  const fixture = fixtureServer();
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-ai-paused-"));
  const project = join(root, "demo");
  const runDir = join(project, "runs", "r1");
  mkdirSync(join(runDir, "shots"), { recursive: true });
  mkdirSync(join(runDir, ".video"), { recursive: true });
  const scene = {
    name: "paused gate",
    target: { url: `http://127.0.0.1:${fixture.address().port}/`, viewport: { width: 640, height: 360 }, headless: true },
    capture: { mode: "jpeg-stitch", fps: 10 },
    pacing: { preStepMs: 20, settleMs: 50, minStepMs: 120, holdScale: 1, postStepMs: 20 },
    vars: { r: "" },
    steps: [
      { action: "goto", url: "{{target.url}}" },
      { action: "ai-decide", id: "probe", prompt: "probe", output: "var:r", timeout: 60, onTimeout: "abort" },
    ],
  };
  const jobFile = join(runDir, "runner-job.json");
  writeFileSync(jobFile, JSON.stringify({
    mode: "record", record: false, scene, vars: {}, target: { url: scene.target.url },
    locale: null, isMobile: false, hasTouch: false, viewport: scene.target.viewport,
    headless: true, display: "host", storageStateAbs: null,
    projectDir: project, runDir, shotsDir: join(runDir, "shots"), videoDir: join(runDir, ".video"),
    narrations: [], until: null,
  }, null, 2));
  const runner = new URL("../runner/runner.mjs", import.meta.url).pathname;
  const child = spawn(process.execPath, [runner, "--job", jobFile], {
    env: { ...process.env, AITI_VS_NO_PORTABLE: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const events = [];
  const waiters = [];
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d;
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      events.push(ev);
      for (const w of waiters.slice()) w(ev);
    }
  });
  const waitFor = (pred, ms = 30000) => new Promise((resolve, reject) => {
    const hit = events.find(pred);
    if (hit) return resolve(hit);
    const timer = setTimeout(() => { waiters.splice(waiters.indexOf(fn), 1); reject(new Error(`timeout waiting; got ${events.map((e) => e.t).join(",")}`)); }, ms);
    const fn = (ev) => { if (pred(ev)) { clearTimeout(timer); waiters.splice(waiters.indexOf(fn), 1); resolve(ev); } };
    waiters.push(fn);
  });
  const send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n");
  try {
    const req = await waitFor((e) => e.t === "decision-request");
    send({ kind: "control", action: "pause" });
    await waitFor((e) => e.t === "control-state" && e.paused === true);

    send({ kind: "tool", id: "t1", name: "page.click", args: { selector: "#go" } });
    const blocked = await waitFor((e) => e.t === "tool-result" && e.id === "t1");
    assert.equal(blocked.ok, false, "mutating tool must be refused while paused");
    assert.match(String(blocked.error || ""), /paused/i);

    send({ kind: "tool", id: "t2", name: "page.info", args: {} });
    const readOk = await waitFor((e) => e.t === "tool-result" && e.id === "t2");
    assert.equal(readOk.ok, true, "read-only tools must still work while paused");

    send({ kind: "control", action: "resume" });
    await waitFor((e) => e.t === "control-state" && e.paused === false);
    send({ kind: "tool", id: "t3", name: "page.click", args: { selector: "#go" } });
    const allowed = await waitFor((e) => e.t === "tool-result" && e.id === "t3");
    assert.equal(allowed.ok, true, `mutation must work after resume: ${allowed.error || ""}`);

    send({ kind: "decision", id: req.id, value: "ok" });
    await waitFor((e) => e.t === "done", 60000);
  } finally {
    child.stdin.end();
    child.kill("SIGKILL");
    fixture.close();
  }
});

test("ai.tools.vision attaches the screenshot as an image part", { timeout: 120_000 }, async () => {
  const fixture = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    // a solid green block so the screenshot is non-trivial but small
    res.end('<!doctype html><html><body style="margin:0;background:#00c000"><h1 id="t">green</h1></body></html>');
  });
  const bodies = [];
  const ai = mockAiServer([
    JSON.stringify({ tool: "page.screenshot", args: { name: "look" } }),
    JSON.stringify({ value: "green" }),
  ], bodies);
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  await new Promise((r) => ai.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-ai-vision-"));
  const project = join(root, "demo");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "AI vision",
    target: { url: `http://127.0.0.1:${fixture.address().port}/`, viewport: { width: 320, height: 200 }, headless: true },
    capture: { mode: "jpeg-stitch", fps: 10 },
    pacing: { preStepMs: 20, settleMs: 50, minStepMs: 120, holdScale: 1, postStepMs: 20 },
    vars: { r: "" },
    steps: [
      { action: "goto", url: "{{target.url}}" },
      { action: "ai-decide", id: "look", prompt: "What colour is the page?", output: "var:r", context: ["dom"], timeout: 60 },
    ],
  }, null, 2));
  try {
    const res = await runCli(
      ["record", project, "--json", "--no-compose", "--ai-url", `http://127.0.0.1:${ai.address().port}/v1`, "--ai-model", "mock"],
      { AITI_VS_DATA_ROOT: join(root, "data"), AITI_VS_FEATURES: JSON.stringify({ "ai.tools.vision": true }) },
    );
    assert.equal(res.code, 0, res.stderr);
    const parts = bodies.map((b) => JSON.parse(b).messages).flat();
    const imageParts = parts.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((p) => p.type === "image") : []));
    assert.ok(imageParts.length >= 1, `expected an image part, got ${JSON.stringify(parts.map((m) => typeof m.content))}`);
    assert.equal(imageParts[0].mimeType, "image/png");
    assert.ok(String(imageParts[0].data).length > 100, "image data should be base64 payload");
    assert.match(String(imageParts[0].data), /^[A-Za-z0-9+/=]+$/, "image data must be raw base64");
    // text-only models keep working: the same scene without the feature sends no images
    const bodies2 = [];
    const ai2 = mockAiServer([JSON.stringify({ tool: "page.screenshot", args: { name: "look2" } }), JSON.stringify({ value: "green" })], bodies2);
    await new Promise((r) => ai2.listen(0, "127.0.0.1", r));
    const res2 = await runCli(
      ["record", project, "--json", "--no-compose", "--ai-url", `http://127.0.0.1:${ai2.address().port}/v1`, "--ai-model", "mock"],
      { AITI_VS_DATA_ROOT: join(root, "data2") },
    );
    assert.equal(res2.code, 0, res2.stderr);
    const parts2 = bodies2.map((b) => JSON.parse(b).messages).flat();
    const imageParts2 = parts2.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((p) => p.type === "image") : []));
    assert.equal(imageParts2.length, 0, "vision must be opt-in");
    ai2.close();
  } finally {
    fixture.close();
    ai.close();
  }
});

test("tool budget: endless tool calls hit maxCalls then fall back", { timeout: 120_000 }, async () => {
  const fixture = fixtureServer();
  // The model never answers — it just keeps clicking. The loop must stop at maxCalls
  // and degrade to the single-shot channel instead of spinning forever.
  const bodies = [];
  const ai = mockAiServer([JSON.stringify({ tool: "page.info" })], bodies);
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  await new Promise((r) => ai.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-ai-budget-"));
  const project = join(root, "demo");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "AI budget",
    target: { url: `http://127.0.0.1:${fixture.address().port}/`, viewport: { width: 640, height: 360 }, headless: true },
    capture: { mode: "jpeg-stitch", fps: 10 },
    pacing: { preStepMs: 20, settleMs: 50, minStepMs: 120, holdScale: 1, postStepMs: 20 },
    vars: { r: "" },
    steps: [
      { action: "goto", url: "{{target.url}}" },
      { action: "ai-decide", id: "spin", prompt: "loop forever", output: "var:r", context: ["dom"], timeout: 60, onTimeout: "abort" },
    ],
  }, null, 2));
  try {
    const res = await runCli(
      ["record", project, "--json", "--no-compose", "--ai-url", `http://127.0.0.1:${ai.address().port}/v1`, "--ai-model", "mock"],
      { AITI_VS_DATA_ROOT: join(root, "data"), AITI_VS_FEATURES: JSON.stringify({ "ai.tools.maxCalls": 3 }) },
    );
    const { readdirSync } = await import("node:fs");
    const dirs = readdirSync(join(project, "runs")).filter((d) => !d.startsWith("."));
    const status = JSON.parse(readFileSync(join(project, "runs", dirs[0], "status.json"), "utf8"));
    const calls = status.toolCalls || [];
    assert.equal(calls.length, 3, `expected exactly maxCalls tool executions, got ${calls.length}`);
    // onTimeout=abort + a model that only ever calls tools → the step must fail fast,
    // not accept `{"tool":...}` as the decision value.
    assert.equal(status.state, "error", JSON.stringify(status.warnings));
    assert.match(String(status.error || ""), /tool call limit 3|not an answer/i, String(status.error));
    // and it must terminate rather than loop until the harness kills it
    const events = res.stdout.trim().split("\n").map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(events.some((e) => e.state === "error"), "job must reach a terminal state");
    void bodies;
  } finally {
    fixture.close();
    ai.close();
  }
});

test("tool args are validated: missing selectors are rejected, long values clamped", { timeout: 120_000 }, async () => {
  const fixture = fixtureServer();
  const ai = mockAiServer([
    JSON.stringify({ tool: "page.click", args: {} }),                                  // no selector → rejected
    JSON.stringify({ tool: "page.type", args: { selector: "#name", text: "x".repeat(5000) } }), // clamped to 2000
    JSON.stringify({ tool: "page.waitFor", args: { selector: "#status", state: "bogus" } }),    // unknown state → default
    JSON.stringify({ value: "validated" }),
  ]);
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  await new Promise((r) => ai.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-ai-args-"));
  const project = join(root, "demo");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "AI args",
    target: { url: `http://127.0.0.1:${fixture.address().port}/`, viewport: { width: 640, height: 360 }, headless: true },
    capture: { mode: "jpeg-stitch", fps: 10 },
    pacing: { preStepMs: 20, settleMs: 50, minStepMs: 120, holdScale: 1, postStepMs: 20 },
    vars: { r: "" },
    steps: [
      { action: "goto", url: "{{target.url}}" },
      { action: "ai-decide", id: "args", prompt: "validate", output: "var:r", context: ["dom"], timeout: 60 },
    ],
  }, null, 2));
  try {
    const res = await runCli(
      ["record", project, "--json", "--no-compose", "--ai-url", `http://127.0.0.1:${ai.address().port}/v1`, "--ai-model", "mock"],
      { AITI_VS_DATA_ROOT: join(root, "data") },
    );
    assert.equal(res.code, 0, res.stderr);
    const { readdirSync } = await import("node:fs");
    const dirs = readdirSync(join(project, "runs")).filter((d) => !d.startsWith("."));
    const log = readFileSync(join(project, "runs", dirs[0], "ai-tools.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const click = log.find((r) => r.name === "page.click");
    assert.equal(click.ok, false, "click without a selector must fail");
    assert.match(String(click.error || ""), /selector required/i);
    const type = log.find((r) => r.name === "page.type");
    assert.equal(type.ok, true, JSON.stringify(type));
    assert.equal(type.result.length, 2000, `text must clamp to 2000 chars, got ${type.result.length}`);
    const wait = log.find((r) => r.name === "page.waitFor");
    assert.equal(wait.ok, true, JSON.stringify(wait));
    assert.equal(wait.result.state, "visible", `bogus state must default to visible, got ${wait.result.state}`);
  } finally {
    fixture.close();
    ai.close();
  }
});

test("desktop until asserts a window instead of the DOM", { timeout: 120_000, skip: process.platform !== "linux" ? "desktop assertions are Linux/X11-tested here" : false }, async () => {
  if (!process.env.DISPLAY) return;
  // The scene asks for a window that does not exist; until (window state) rejects the
  // answer, the model then asserts instead of answering, and finally gives up cleanly.
  const ai = mockAiServer([
    JSON.stringify({ value: "done" }),
    JSON.stringify({ tool: "desktop.assert", args: { title: "no-such-window-xyz", state: "exists", timeoutMs: 300 } }),
    JSON.stringify({ value: "done" }),
  ]);
  await new Promise((r) => ai.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-ai-desktop-until-"));
  const project = join(root, "demo");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "Desktop until",
    surface: "desktop",
    target: { display: "host" },
    system: { capture: { region: { x: 0, y: 0, width: 320, height: 240 }, fps: 10 } },
    vars: { r: "" },
    steps: [
      {
        action: "ai-decide", id: "wait-win", prompt: "report", output: "var:r", timeout: 60, onTimeout: "ask-human",
        until: { window: "no-such-window-xyz", state: "exists", timeoutMs: 300, retries: 1 },
      },
    ],
  }, null, 2));
  try {
    const res = await runCli(
      ["record", project, "--json", "--no-compose", "--ai-url", `http://127.0.0.1:${ai.address().port}/v1`, "--ai-model", "mock"],
      { AITI_VS_DATA_ROOT: join(root, "data") },
    );
    const { readdirSync } = await import("node:fs");
    const dirs = readdirSync(join(project, "runs")).filter((d) => !d.startsWith("."));
    const runDir = join(project, "runs", dirs[0]);
    const log = readFileSync(join(runDir, "ai-tools.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const names = log.map((r) => r.name);
    assert.ok(names.includes("desktop.assert"), `expected desktop.assert, got ${names.join(",")}`);
    const assertRow = log.find((r) => r.name === "desktop.assert");
    assert.equal(assertRow.result.passed, false, JSON.stringify(assertRow.result));
    const status = JSON.parse(readFileSync(join(runDir, "status.json"), "utf8"));
    assert.ok((status.warnings || []).some((w) => /rejected by until/.test(w)), JSON.stringify(status.warnings));
    void res;
  } finally {
    ai.close();
  }
});

test("cdp.send runs allowlisted methods and rejects the rest", { timeout: 120_000 }, async () => {
  const fixture = fixtureServer();
  const ai = mockAiServer([
    JSON.stringify({ tool: "cdp.send", args: { method: "DOM.getDocument", params: { depth: 1 } } }),
    JSON.stringify({ tool: "cdp.send", args: { method: "Page.getLayoutMetrics" } }),
    JSON.stringify({ tool: "cdp.send", args: { method: "Runtime.evaluate", params: { expression: "1+1" } } }),
    JSON.stringify({ tool: "cdp.send", args: { method: "Target.createTarget", params: { url: "about:blank" } } }),
    JSON.stringify({ value: "cdp-ok" }),
  ]);
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  await new Promise((r) => ai.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-ai-cdp-"));
  const project = join(root, "demo");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "AI cdp",
    target: { url: `http://127.0.0.1:${fixture.address().port}/`, viewport: { width: 640, height: 360 }, headless: true },
    capture: { mode: "jpeg-stitch", fps: 10 },
    pacing: { preStepMs: 20, settleMs: 50, minStepMs: 120, holdScale: 1, postStepMs: 20 },
    vars: { r: "" },
    steps: [
      { action: "goto", url: "{{target.url}}" },
      { action: "ai-decide", id: "cdp", prompt: "probe cdp", output: "var:r", context: ["dom"], timeout: 60 },
    ],
  }, null, 2));
  try {
    const res = await runCli(
      ["record", project, "--json", "--no-compose", "--ai-url", `http://127.0.0.1:${ai.address().port}/v1`, "--ai-model", "mock"],
      { AITI_VS_DATA_ROOT: join(root, "data") },
    );
    assert.equal(res.code, 0, res.stderr);
    const { readdirSync } = await import("node:fs");
    const dirs = readdirSync(join(project, "runs")).filter((d) => !d.startsWith("."));
    const log = readFileSync(join(project, "runs", dirs[0], "ai-tools.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const cdp = log.filter((r) => r.name === "cdp.send");
    assert.equal(cdp.length, 4, JSON.stringify(cdp.map((c) => c.args?.method)));
    assert.equal(cdp[0].ok, true, `DOM.getDocument: ${cdp[0].error}`);
    assert.ok(cdp[0].result.result?.root, "DOM.getDocument must return a root node");
    assert.equal(cdp[1].ok, true, `Page.getLayoutMetrics: ${cdp[1].error}`);
    assert.ok(cdp[1].result.result?.cssLayoutViewport, "layout metrics expected");
    assert.equal(cdp[2].ok, false, "Runtime.evaluate must stay blocked");
    assert.match(String(cdp[2].error || ""), /not allowed/i);
    assert.equal(cdp[3].ok, false, "Target.* must stay blocked");
    assert.match(String(cdp[3].error || ""), /domain not allowed/i);
  } finally {
    fixture.close();
    ai.close();
  }
});

test("ai.diagnostics=false keeps console noise out of the evidence", { timeout: 120_000 }, async () => {
  const fixture = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body><h1>noisy</h1>
      <script>for (let i = 0; i < 30; i++) console.error("noise-" + i);</script></body></html>`);
  });
  const bodies = [];
  const ai = mockAiServer([JSON.stringify({ value: "quiet" })], bodies);
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  await new Promise((r) => ai.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-ai-quiet-"));
  const project = join(root, "demo");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "AI quiet",
    target: { url: `http://127.0.0.1:${fixture.address().port}/`, viewport: { width: 400, height: 240 }, headless: true },
    capture: { mode: "jpeg-stitch", fps: 10 },
    pacing: { preStepMs: 20, settleMs: 50, minStepMs: 120, holdScale: 1, postStepMs: 20 },
    vars: { r: "" },
    steps: [
      { action: "goto", url: "{{target.url}}" },
      { action: "wait", ms: 300 },
      { action: "ai-decide", id: "q", prompt: "answer", output: "var:r", context: ["dom"], timeout: 60 },
    ],
  }, null, 2));
  try {
    // default: diagnostics present
    const loud = await runCli(["record", project, "--json", "--no-compose", "--ai-url", `http://127.0.0.1:${ai.address().port}/v1`, "--ai-model", "mock"], { AITI_VS_DATA_ROOT: join(root, "d1") });
    assert.equal(loud.code, 0, loud.stderr);
    assert.ok(bodies.some((b) => /noise-29/.test(b)), "diagnostics should be in the evidence by default");
    // off: no console rows at all
    const quietBodies = [];
    const ai2 = mockAiServer([JSON.stringify({ value: "quiet" })], quietBodies);
    await new Promise((r) => ai2.listen(0, "127.0.0.1", r));
    const quiet = await runCli(
      ["record", project, "--json", "--no-compose", "--ai-url", `http://127.0.0.1:${ai2.address().port}/v1`, "--ai-model", "mock"],
      { AITI_VS_DATA_ROOT: join(root, "d2"), AITI_VS_FEATURES: JSON.stringify({ "ai.diagnostics": false }) },
    );
    assert.equal(quiet.code, 0, quiet.stderr);
    assert.ok(!quietBodies.some((b) => /noise-29/.test(b)), "ai.diagnostics=false must drop console rows");
    assert.ok(!quietBodies.some((b) => /Diagnostics \(tail\)/.test(b)), "no diagnostics block expected");
    ai2.close();
  } finally {
    fixture.close();
    ai.close();
  }
});

test("until accepts a list: every assertion must hold", { timeout: 120_000 }, async () => {
  const fixture = fixtureServer();
  const ai = mockAiServer([
    JSON.stringify({ tool: "page.click", args: { selector: "#go" } }),
    JSON.stringify({ value: "done" }),   // #status holds now, but #does-not-exist never will
    JSON.stringify({ value: "done" }),
  ]);
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  await new Promise((r) => ai.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-ai-until-list-"));
  const project = join(root, "demo");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "AI until list",
    target: { url: `http://127.0.0.1:${fixture.address().port}/`, viewport: { width: 640, height: 360 }, headless: true },
    capture: { mode: "jpeg-stitch", fps: 10 },
    pacing: { preStepMs: 20, settleMs: 50, minStepMs: 120, holdScale: 1, postStepMs: 20 },
    vars: { r: "" },
    steps: [
      { action: "goto", url: "{{target.url}}" },
      {
        action: "ai-decide", id: "multi", prompt: "click go",
        output: "var:r", context: ["dom"], timeout: 60, onTimeout: "abort",
        until: [
          { selector: "#status", state: "text", text: "clicked", timeoutMs: 1200 },
          { selector: "#does-not-exist", state: "visible", timeoutMs: 400 },
        ],
      },
    ],
  }, null, 2));
  try {
    const res = await runCli(
      ["record", project, "--json", "--no-compose", "--ai-url", `http://127.0.0.1:${ai.address().port}/v1`, "--ai-model", "mock"],
      { AITI_VS_DATA_ROOT: join(root, "data") },
    );
    const { readdirSync } = await import("node:fs");
    const dirs = readdirSync(join(project, "runs")).filter((d) => !d.startsWith("."));
    const status = JSON.parse(readFileSync(join(project, "runs", dirs[0], "status.json"), "utf8"));
    // the first assertion passes, the second never can → the step must fail with the
    // second assertion identified by index
    assert.equal(status.state, "error", JSON.stringify(status.warnings));
    assert.match(String(status.error || ""), /#2\/2/, `expected the failing assertion to be reported by index: ${status.error}`);
    const events = res.stdout.trim().split("\n").map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(events.some((e) => /#2\/2/.test(String(e.reason || ""))), "retry reason should name the failed assertion");
  } finally {
    fixture.close();
    ai.close();
  }
});

test("ai-fix verifies a proposed patch and feeds a bad selector back", { timeout: 120_000 }, async () => {
  const fixture = fixtureServer();
  // 1) propose a selector that does not exist -> rejected before it is applied
  // 2) propose the real one -> accepted and written back
  const ai = mockAiServer([
    JSON.stringify({ patch: { selector: "#nope-still-missing" } }),
    JSON.stringify({ patch: { selector: "#go" } }),
  ]);
  await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
  await new Promise((r) => ai.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-ai-fix-verify-"));
  const project = join(root, "demo");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "scene.json"), JSON.stringify({
    name: "AI fix verify",
    onError: "ai-fix",
    heal: { maxFixes: 1 },
    target: { url: `http://127.0.0.1:${fixture.address().port}/`, viewport: { width: 640, height: 360 }, headless: true },
    capture: { mode: "jpeg-stitch", fps: 10 },
    pacing: { preStepMs: 20, settleMs: 50, minStepMs: 120, holdScale: 1, postStepMs: 20 },
    steps: [
      { action: "goto", url: "{{target.url}}" },
      { action: "click", selector: "#missing-on-purpose", timeoutMs: 400 },
      { action: "wait", ms: 40 },
    ],
  }, null, 2));
  try {
    const res = await runCli(
      ["record", project, "--json", "--no-compose", "--ai-url", `http://127.0.0.1:${ai.address().port}/v1`, "--ai-model", "mock"],
      { AITI_VS_DATA_ROOT: join(root, "data") },
    );
    assert.equal(res.code, 0, res.stderr);
    const scene = JSON.parse(readFileSync(join(project, "scene.json"), "utf8"));
    assert.equal(scene.steps[1].selector, "#go", "the second (verified) patch must be written back, not the first");
    const { readdirSync } = await import("node:fs");
    const dirs = readdirSync(join(project, "runs")).filter((d) => !d.startsWith("."));
    const runDir = join(project, "runs", dirs[0]);
    const log = readFileSync(join(runDir, "ai-tools.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const verifies = log.filter((r) => r.name === "page.assert" && r.args?.reason === "patch-verify");
    assert.ok(verifies.length >= 2, `expected two patch verifications, got ${verifies.length}`);
    assert.equal(verifies[0].result.passed, false, JSON.stringify(verifies[0].result));
    assert.equal(verifies[1].result.passed, true, JSON.stringify(verifies[1].result));
    const status = JSON.parse(readFileSync(join(runDir, "status.json"), "utf8"));
    assert.ok((status.warnings || []).some((w) => /proposed patch rejected/.test(w)), JSON.stringify(status.warnings));
  } finally {
    fixture.close();
    ai.close();
  }
});
