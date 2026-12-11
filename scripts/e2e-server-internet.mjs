// E2E: server-side internet loss should raise the banner while the browser
// stays online and pi-web itself keeps answering. Drives scripts/network-demo.mjs
// (control page on 9334) with headless Chrome over raw CDP.
//
// Run the demo rig first (`node scripts/network-demo.mjs`) and pi-web with
// PIWEB_NETWORK_PROBE_URL=http://127.0.0.1:30146/generate_204, then:
//   node scripts/e2e-server-internet.mjs
//
// Env: CHROME_PATH, DEMO_APP_URL, DEMO_CONTROL_URL.
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = process.env.CHROME_PATH ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const DEBUG_PORT = 9337;
const APP_URL = process.env.DEMO_APP_URL ?? "http://127.0.0.1:30143/";
const CONTROL = process.env.DEMO_CONTROL_URL ?? "http://127.0.0.1:9334";
const SCREENSHOT = join(tmpdir(), "piweb-e2e-server-no-internet.png");

const profile = mkdtempSync(join(tmpdir(), "piweb-e2e-inet-"));
const chrome = spawn(CHROME, [
  "--headless=new",
  "--disable-gpu",
  "--no-first-run",
  "--no-default-browser-check",
  `--remote-debugging-port=${DEBUG_PORT}`,
  `--user-data-dir=${profile}`,
  APP_URL,
], { stdio: "ignore" });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, { timeoutMs = 15000, intervalMs = 250, label = "condition" } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await sleep(intervalMs);
  }
}

async function json(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return response.json();
}

let pageWs;
let nextId = 0;
const pending = new Map();

function cdp(method, params = {}) {
  const id = ++nextId;
  pageWs.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}

async function evalJs(expression) {
  const result = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text ?? "evaluate failed");
  return result.result?.value;
}

const BANNER = `(() => {
  const el = document.querySelector("[data-piwe-network-banner]");
  return {
    state: el ? el.getAttribute("data-piwe-network-banner") : null,
    text: el ? el.textContent.trim() : null,
    online: navigator.onLine,
  };
})()`;

const results = { timeline: [] };
const t0 = Date.now();

try {
  await waitFor(async () => {
    try {
      return (await json(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).find((t) => t.type === "page")?.webSocketDebuggerUrl;
    } catch {
      return null;
    }
  }, { label: "chrome page target" });

  const targets = await json(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
  const page = targets.find((t) => t.type === "page");
  pageWs = new WebSocket(page.webSocketDebuggerUrl);
  pageWs.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    }
  });
  await new Promise((resolve, reject) => {
    pageWs.addEventListener("open", resolve, { once: true });
    pageWs.addEventListener("error", reject, { once: true });
  });
  await cdp("Runtime.enable");
  await cdp("Page.enable");

  await waitFor(async () => (await evalJs("document.readyState")) === "complete", { label: "page load" });
  // The server state may already be down from an earlier run; restore first and wait for "online".
  await fetch(`${CONTROL}/internet/restore`);
  await waitFor(async () => (await evalJs(BANNER)).state === null, { timeoutMs: 30000, label: "baseline online" });
  await sleep(1000);
  results.initial = await evalJs(BANNER);
  results.timeline.push({ atMs: Date.now() - t0, step: "initial", ...results.initial });

  await fetch(`${CONTROL}/internet/cut`);
  await fetch(`${CONTROL}/internet/check`); // re-run detection now instead of waiting for the 60s heartbeat
  const shown = await waitFor(async () => {
    const value = await evalJs(BANNER);
    return value.state === "server-no-internet" ? value : null;
  }, { label: "server-no-internet banner" });
  results.serverDown = { ...shown, atMs: Date.now() - t0 };
  results.timeline.push({ atMs: results.serverDown.atMs, step: "cut", ...shown });

  const shot = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(SCREENSHOT, Buffer.from(shot.data, "base64"));

  await fetch(`${CONTROL}/internet/restore`);
  const recovered = await waitFor(async () => {
    const value = await evalJs(BANNER);
    return value.state === null ? value : null;
  }, { timeoutMs: 20000, label: "banner cleared" });
  results.recovered = { ...recovered, atMs: Date.now() - t0 };
  results.timeline.push({ atMs: results.recovered.atMs, step: "restore", ...recovered });
  results.screenshot = SCREENSHOT;
} finally {
  try {
    const version = await json(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
    const browserWs = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((resolve) => {
      browserWs.addEventListener("open", () => {
        browserWs.send(JSON.stringify({ id: 1, method: "Browser.close" }));
        resolve();
      });
      setTimeout(resolve, 2000);
    });
  } catch {
    chrome.kill();
  }
}

console.log(JSON.stringify(results, null, 2));
