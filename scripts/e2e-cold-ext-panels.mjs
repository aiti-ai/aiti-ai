#!/usr/bin/env node
/**
 * Cold-install extension panel sweep.
 *
 * Opens every extension entry point reachable from the UI (toolbar buttons,
 * the More menu, the sidebar-footer launchers) on a REAL install and asserts
 * that none of them crashes at render time. This is the regression net for
 * cold-environment bugs that never reproduce on a developer machine — e.g.
 * the extman TDZ crash shipped in 0.20.0-aiti.1: fresh installs have empty
 * update/registry state, so the first panel open took a code path (sort
 * comparator reading a not-yet-initialized const) that dev machines never hit.
 *
 * Target: an isolated npm/archive install booted with a fresh HOME (reconcile
 * completed, extensions reloaded). See AGENTS.md release chain step ⑥.
 *
 * Usage:
 *   node scripts/e2e-cold-ext-panels.mjs --base http://127.0.0.1:30461
 *   ... --discover          # print candidate buttons instead of clicking
 *   ... --lenient           # fail only on render crashes / page errors
 *                           # (default: any console error fails, except
 *                           # resource-load failures which are warnings)
 *   ... --strict-assets     # also fail on 4xx/5xx resource loads (icons etc.)
 *
 * Exit 0 = green, 1 = failures found, 2 = usage/environment error.
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const argv = process.argv.slice(2);
const getOpt = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const base = (getOpt("--base") || process.env.PI_WEB_E2E_BASE || "http://127.0.0.1:30147").replace(/\/$/, "");
const discover = argv.includes("--discover");
const lenient = argv.includes("--lenient");
const strictAssets = argv.includes("--strict-assets");

// Toolbar buttons worth clicking, by title substring. Host chrome (New /
// Search / Refresh / theme / sidebar toggles ...) is excluded by not listing
// it. The More menu items are discovered dynamically (i18n-stable enough:
// roles, not texts).
const TOOLBAR_TITLES = [
  "Open the system status panel",
  "Open the process tree",
  "Agent manager",
  "Schedule: timed tasks",
  "Read aloud",
  "AI usage report",
  "aiti-channels",
  "aiti-cmd",
  "Debug",
];

// Sidebar-footer launchers, by exact button text.
const FOOTER_TEXTS = ["Models", "Settings", "Phone", "Extensions"];

const CLICK_SETTLE_MS = 2500;

const results = [];

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

// Error collection with a per-item cursor: we snapshot counters before each
// click and diff after, so one item's noise cannot be attributed to the next.
let renderFailures = [];   // console errors matching "render failed"
let pageErrors = [];       // uncaught exceptions / unhandled rejections
let otherConsoleErrors = [];
let badResources = [];     // 4xx/5xx responses

page.on("console", (msg) => {
  if (msg.type() !== "error") return;
  const text = msg.text();
  if (text.includes("render failed")) renderFailures.push(text.slice(0, 300));
  else if (!text.includes("Failed to load resource")) otherConsoleErrors.push(text.slice(0, 300));
});
page.on("pageerror", (err) => pageErrors.push(String(err?.message || err).slice(0, 300)));
page.on("response", (res) => {
  const s = res.status();
  if (s >= 400) badResources.push(`${s} ${res.url().replace(base, "").slice(0, 140)}`);
});

try {
  await page.goto(base + "/", { waitUntil: "domcontentloaded", timeout: 30000 });
  // Let the extension boot graph settle (lazy client bundles, slot items).
  await page.waitForFunction(() => document.querySelectorAll("button").length > 10, null, { timeout: 30000 });
  await page.waitForTimeout(4000);

  const collect = () => ({ r: renderFailures.length, p: pageErrors.length, o: otherConsoleErrors.length, b: badResources.length });

  const closeAll = async () => {
    await page.evaluate(() => {
      document.querySelectorAll('[data-ext-float="1"]').forEach((f) => {
        const x = [...f.querySelectorAll("button")].find((b) => {
          const t = (b.textContent || "").trim();
          return t === "×" || t === "✕" || (b.title || "").toLowerCase().includes("close");
        });
        if (x) x.click();
      });
      document.querySelectorAll('[role="dialog"]').forEach((d) => {
        const x = [...d.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === "Close");
        if (x) x.click();
      });
    });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(500);
  };

  const clickButtonByTitle = (substr) =>
    page.evaluate((t) => {
      const b = [...document.querySelectorAll("button")].find((x) => (x.title || "").includes(t));
      if (!b) return false;
      b.click();
      return true;
    }, substr);

  const clickButtonByText = (text) =>
    page.evaluate((t) => {
      const b = [...document.querySelectorAll("button")].find((x) => (x.textContent || "").trim() === t);
      if (!b) return false;
      b.click();
      return true;
    }, text);

  const openMoreAndClickItem = async (itemText) => {
    const opened = await page.evaluate(() => {
      const b = [...document.querySelectorAll("button")].find((x) => (x.title || "") === "More");
      if (!b) return false;
      b.click();
      return true;
    });
    if (!opened) return { ok: false, err: "More button not found" };
    await page.waitForTimeout(700);
    return page.evaluate((t) => {
      const items = [...document.querySelectorAll('[role="menuitem"]')];
      const m = items.find((x) => (x.textContent || "").includes(t));
      if (!m) return { ok: false, err: "menuitem not found: " + t };
      m.click();
      return { ok: true };
    }, itemText);
  };

  const runItem = async (name, open) => {
    await closeAll();
    const before = collect();
    let clicked = true, clickErr = null;
    try {
      const r = await open();
      if (r && r.ok === false) { clicked = false; clickErr = r.err || "not found"; }
    } catch (e) { clicked = false; clickErr = String(e).slice(0, 120); }
    await page.waitForTimeout(CLICK_SETTLE_MS);
    const after = collect();
    const d = {
      r: after.r - before.r,
      p: after.p - before.p,
      o: after.o - before.o,
      b: after.b - before.b,
    };
    results.push({ name, clicked, clickErr, ...d });
  };

  // ---- discover mode: just list what we would click ----
  if (discover) {
    const titles = await page.evaluate(() => [...document.querySelectorAll("button")].map((b) => b.title || "").filter(Boolean));
    const items = await page.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].map((m) => (m.textContent || "").trim().slice(0, 60)));
    console.log("toolbar button titles:\n  " + titles.join("\n  "));
    console.log("More menu items:\n  " + items.join("\n  "));
    process.exit(0);
  }

  // ---- toolbar buttons ----
  for (const t of TOOLBAR_TITLES) {
    await runItem("toolbar: " + t, () => clickButtonByTitle(t));
  }

  // ---- More menu items (dynamic) ----
  await closeAll();
  const moreOpened = await page.evaluate(() => {
    const b = [...document.querySelectorAll("button")].find((x) => (x.title || "") === "More");
    if (!b) return false;
    b.click();
    return true;
  });
  let menuTexts = [];
  if (moreOpened) {
    menuTexts = await page.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].map((m) => (m.textContent || "").trim()));
    await page.keyboard.press("Escape");
  }
  for (const t of menuTexts) {
    await runItem("menu: " + t.slice(0, 50), () => openMoreAndClickItem(t));
  }

  // ---- sidebar-footer launchers ----
  for (const t of FOOTER_TEXTS) {
    await runItem("footer: " + t, () => clickButtonByText(t));
  }

  await browser.close();
} catch (e) {
  await browser.close().catch(() => {});
  console.error("environment error:", e);
  process.exit(2);
}

// ---- report ----
let fail = 0;
for (const r of results) {
  const renderCrash = r.r > 0 || r.p > 0;
  const anyErr = renderCrash || r.o > 0;
  const bad = renderCrash || (!lenient && r.o > 0) || (strictAssets && r.b > 0);
  if (bad) fail++;
  const mark = !r.clicked ? "SKIP" : bad ? "FAIL" : "ok  ";
  let line = `${mark} ${r.name}`;
  if (!r.clicked) line += `  (${r.clickErr})`;
  if (renderCrash) line += `  render-crash=${r.r} page-error=${r.p}`;
  if (r.o > 0) line += `  console-errors=${r.o}`;
  if (r.b > 0) line += `  bad-resources=${r.b}`;
  console.log(line);
}

// Detail dump for failures
for (const r of results) {
  const bad = (r.r > 0 || r.p > 0) || (!lenient && r.o > 0) || (strictAssets && r.b > 0);
  if (!bad) continue;
  console.log(`\n--- ${r.name} ---`);
  if (r.r > 0 || r.p > 0) {
    if (pageErrors.length) console.log("  pageerror: " + pageErrors.slice(0, 5).join("\n  pageerror: "));
  }
}
if (renderFailures.length) {
  console.log("\nrender-failure console lines:");
  for (const l of [...new Set(renderFailures)]) console.log("  " + l);
}
if (pageErrors.length) {
  console.log("\nuncaught page errors:");
  for (const l of [...new Set(pageErrors)]) console.log("  " + l);
}
if (!lenient && otherConsoleErrors.length) {
  console.log("\nother console errors:");
  for (const l of [...new Set(otherConsoleErrors)]) console.log("  " + l);
}
if (badResources.length) {
  console.log(`\n${strictAssets ? "" : "(warning) "}bad resources (${strictAssets ? "failing" : "informational"}):`);
  for (const l of [...new Set(badResources)].slice(0, 30)) console.log("  " + l);
}

console.log(`\n${results.length} entries scanned, ${fail} failing${lenient ? " (lenient)" : ""}${strictAssets ? " (strict-assets)" : ""}`);
process.exit(fail > 0 ? 1 : 0);
