#!/usr/bin/env node
/**
 * Browser e2e for the external-agent cold-open flow.
 *
 * Prereqs: a dev instance serving THIS worktree's extensions root (see the
 * plan doc). The script reads the placeholder registry to find the session
 * cwd, opens it in a real browser through the app's own open-session channel,
 * and asserts that browsing history does NOT start a backend process.
 *
 * Usage:
 *   PI_WEB_E2E_BASE=http://127.0.0.1:30147 node scripts/e2e-cold-open.mjs <uuid> [<uuid> ...]
 *   ... --with-start    # additionally click the veil and assert the start POST
 *
 * Exit 0 = all checks green (skips excluded); 1 = a check failed.
 */
import { createRequire } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const argv = process.argv.slice(2);
const withStart = argv.includes("--with-start");
const ids = argv.filter((a) => !a.startsWith("--") && !a.includes("="));
const base = (process.env.PI_WEB_E2E_BASE || "http://127.0.0.1:30147").replace(/\/$/, "");
const registryPath = process.env.PI_WEB_E2E_PLACEHOLDERS
  || join(homedir(), ".pi", "web", "data", "external-session-placeholders.json");
const wrapperRegistry = join(homedir(), ".pi", "agent", "agent-starter", "registry");
if (!ids.length) {
  console.error("usage: node scripts/e2e-cold-open.mjs [--with-start] <uuid> [...]");
  process.exit(2);
}

const placeholders = (() => {
  try { return JSON.parse(readFileSync(registryPath, "utf8")).sessions ?? []; }
  catch { return []; }
})();
const wrappersBefore = new Set((() => { try { return readdirSync(wrapperRegistry); } catch { return []; } })());

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`  ✅ ${name}${detail ? "  " + detail : ""}`); }
  else { fail++; console.error(`  ❌ ${name}${detail ? "  " + detail : ""}`); }
};

const browser = await chromium.launch({ headless: true });
try {
  for (const id of ids) {
    console.log(`\n── ${id}`);
    const row = placeholders.find((p) => p.uuid === id || p.extId === id);
    if (!row) { console.log(`  ⏭ skip: unknown placeholder id`); continue; }
    const extId = row.extId;

    // API baseline: cold detail must answer real history from the index.
    const detail = await fetch(`${base}/api/sessions/${encodeURIComponent(id)}?deferMedia=1&force=1`)
      .then((r) => (r.ok ? r.json() : null)).catch(() => null);
    ok("cold detail returns history", Boolean(detail && (detail.context?.messages?.length ?? 0) > 0),
      detail ? `${detail.context.messages.length} messages` : "no response");
    const lease = await fetch(`${base}/api/agent/${encodeURIComponent(id)}/lease`, { method: "POST" })
      .then((r) => r.json()).catch(() => null);
    ok("backend is dormant before open", lease?.alive === false);
    const catalog = await fetch(`${base}/api/agent/${encodeURIComponent(id)}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "list_models" }),
    }).then((r) => r.json()).catch(() => null);
    ok("cold list_models is answered from static catalog", Boolean(catalog?.success && Array.isArray(catalog.data?.models)));

    const context = await browser.newContext();
    const page = await context.newPage();
    const requests = [];
    page.on("request", (r) => {
      const url = new URL(r.url());
      if (url.pathname.startsWith("/api/")) {
        requests.push({ method: r.method(), path: url.pathname, body: r.postData() || "" });
      }
    });
    page.on("pageerror", (e) => console.log(`  [pageerror] ${e.message.slice(0, 140)}`));
    try {
      // No `?cwd=` here: local absolute paths never travel in a URL (gate rule).
      // The open-session channel resolves the session's own workspace instead.
      await page.goto(`${base}/`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForTimeout(4000);
      for (let attempt = 0; attempt < 3; attempt++) {
        await page.evaluate((sid) => window.dispatchEvent(new CustomEvent("pi-web:open-session", { detail: { id: sid } })), id);
        await page.waitForTimeout(2000);
        if (requests.some((r) => r.path.includes(encodeURIComponent(id)))) break;
      }
      // The veil is the observable proof that the client received alive:false.
      let veilSeen = false;
      try {
        await page.waitForFunction(
          () => document.body.innerText.includes("no tokens consumed"),
          undefined,
          { timeout: 30_000 },
        );
        veilSeen = true;
      } catch { /* checked below */ }
      await page.waitForTimeout(1500);
      ok("cold start veil rendered", veilSeen);

      const startCalls = requests.filter((r) => r.method === "POST" && /^\/api\/agent\/[^/]+$/.test(r.path)
        && r.body.includes('"start"'));
      ok("opening never calls explicit start", startCalls.length === 0, `${startCalls.length} start POST(s)`);

      const listCalls = requests.filter((r) => r.method === "POST" && r.body.includes("list_models"));
      // The picker may still ask for list_models, but the server guard answers it
      // from the provider's static catalog — the load-bearing assertion below
      // is that no backend wrapper/process appears while merely browsing.
      console.log(`  ℹ ${listCalls.length} list_models POST(s) during open (static catalog guard applies)`);

      const wrappersAfter = new Set((() => { try { return readdirSync(wrapperRegistry); } catch { return []; } })());
      const added = [...wrappersAfter].filter((f) => !wrappersBefore.has(f) && f.includes(extId.split(":")[1]?.slice(0, 8) || "@@none@@"));
      ok("no wrapper spawned while browsing", added.length === 0, added.join(",") || "none");

      if (withStart) {
        const btn = page.locator("button", { hasText: /Start session/ }).first();
        if (await btn.count()) {
          await btn.click();
          await page.waitForTimeout(4000);
          const started = requests.filter((r) => r.method === "POST" && /^\/api\/agent\/[^/]+$/.test(r.path) && r.body.includes('"start"'));
          ok("veil click issues explicit start", started.length === 1, `${started.length} start POST(s)`);
        } else {
          ok("veil click issues explicit start", false, "start button not found");
        }
      }
    } catch (e) {
      ok("browser session completed", false, e instanceof Error ? e.message.slice(0, 140) : String(e));
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
}
console.log(`\n==== cold-open e2e: ${pass} pass / ${fail} fail ====`);
process.exit(fail ? 1 : 0);
