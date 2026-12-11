/**
 * DOM.snapshot contract tests (design: aiti-dev docs/aiti-devtools-dom-snapshot-plan.md).
 *
 * Runs the REAL shipped artifact (src/client/cdp-core.js) inside Chromium via playwright,
 * on a fixture page, and asserts the agent-facing snapshot contract:
 *   - role + accessible name (semantic, not `<tag>`)
 *   - credential masking (password / OTP)
 *   - pruning (hidden, aria-hidden, decorative img, label duplication)
 *   - stable refs across snapshots + ref-addressed actions
 *   - diff (`since` token) and node/char budget
 *   - subtree scope and iframe inlining
 *   - parity: the shared snapshot block must stay identical in cdp-core.js and index.js
 *
 * Skips (does not fail) when playwright or its browser binary is unavailable.
 * Run: node --test packages/aiti-devtools-inject/test/dom-snapshot.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const CDP_CORE = resolve(ROOT, "src/client/cdp-core.js");
const INDEX_JS = resolve(ROOT, "src/client/index.js");

// ── parity: one shared snippet, two files ───────────────────────────────────
function snapshotBlock(file) {
  const src = readFileSync(file, "utf8");
  const m = /\/\/ ===== snapshot-core begin[\s\S]*?\/\/ ===== snapshot-core end =====/.exec(src);
  assert.ok(m, `snapshot block missing in ${file}`);
  return m[0].split("\n").map((l) => l.trim()).filter(Boolean).join("\n");
}

test("snapshot-core block is identical in cdp-core.js and index.js", () => {
  assert.equal(snapshotBlock(INDEX_JS), snapshotBlock(CDP_CORE));
});

// ── browser-backed contract tests ───────────────────────────────────────────
let chromium = null;
try {
  ({ chromium } = await import("playwright"));
} catch {
  /* playwright not installed on this machine */
}

const FIXTURE = `<!doctype html><html><head><title>Fixture</title></head><body>
  <header>
    <a href="/" aria-label="Home"><svg></svg></a>
    <a href="/docs">Docs</a>
  </header>
  <main>
    <h1>Sign in</h1>
    <form action="/session">
      <label for="login_field">Username</label><input id="login_field" name="login">
      <label for="password">Password</label><input id="password" name="password" type="password" value="hunter2">
      <input type="text" name="otp" autocomplete="one-time-code" value="123456">
      <input type="text" name="q" placeholder="Search…" value="hello world">
      <button type="submit">Sign in</button>
      <a href="/forgot">Forgot password?</a>
      <div aria-hidden="true"><button>aria hidden</button></div>
      <div style="display:none"><button>css hidden</button></div>
    </form>
    <div class="card"><span>plain text node</span><img src="x.png" alt=""><img src="y.png" alt="Logo"></div>
    <ul><li><a href="/a">A</a></li><li><a href="/b">B</a></li></ul>
    <div style="position:relative;width:200px;height:40px">
      <button id="covered" style="width:200px;height:40px">Covered action</button>
      <div style="position:absolute;inset:0;background:rgba(0,0,0,.01)"></div>
    </div>
  </main>
</body></html>`;

async function withPage(fn) {
  if (!chromium) return { skipped: "playwright not installed" };
  let browser;
  try {
    browser = await chromium.launch();
  } catch (e) {
    return { skipped: "chromium unavailable: " + (e && e.message ? String(e.message).split("\n")[0] : e) };
  }
  try {
    const page = await browser.newPage();
    await page.setContent(FIXTURE);
    await page.addScriptTag({ path: CDP_CORE });
    return await fn(page);
  } finally {
    await browser.close();
  }
}

test("lines carry role + accessible name + ref + selector", async () => {
  const r = await withPage(async (page) =>
    page.evaluate(() => window.__AitiCdpCore.exec("DOM.snapshot", { scope: "full" }).result),
  );
  if (r.skipped) return test.skip?.(r.skipped) ?? assert.ok(true, r.skipped);
  const text = r.text;
  assert.match(text, /^# Fixture — /, "header line");
  assert.match(text, /link "Home" @1 a\[aria-label="Home"\] →\//);
  assert.match(text, /heading "Sign in" @\d+/);
  assert.match(text, /textbox "Username" @\d+ #login_field/);
  assert.match(text, /textbox "Password" @\d+ #password/);
  assert.match(text, /button "Sign in" @\d+/);
  assert.ok(!text.includes("<tag"), "no raw tag-only lines");
  assert.ok(r.refs["@1"].startsWith("a["), "refs map resolves @1");
});

test("credentials are masked and never appear in the snapshot", async () => {
  const r = await withPage(async (page) =>
    page.evaluate(() => window.__AitiCdpCore.exec("DOM.snapshot", { scope: "full" }).result),
  );
  if (r.skipped) return;
  assert.ok(!r.text.includes("hunter2"), "password value must not leak");
  assert.ok(!r.text.includes("123456"), "OTP value must not leak");
  assert.match(r.text, /#password =\"\*\*\*\"/, "password masked inline");
});

test("prunes hidden / aria-hidden / decorative nodes and duplicate labels", async () => {
  const r = await withPage(async (page) =>
    page.evaluate(() => window.__AitiCdpCore.exec("DOM.snapshot", { scope: "full" }).result),
  );
  if (r.skipped) return;
  assert.ok(!r.text.includes("aria hidden"));
  assert.ok(!r.text.includes("css hidden"));
  const imageLines = r.text.split("\n").filter((l) => /^\s*image /.test(l));
  assert.equal(imageLines.length, 1, "only the named image is emitted (alt='' is decorative)");
  assert.match(imageLines[0], /image "Logo"/);
  const labelLines = r.text.split("\n").filter((l) => /^\s*text "Username"$/.test(l));
  assert.equal(labelLines.length, 0, "label text must not duplicate the control name");
  assert.match(r.text, /text "plain text node"/, "role-less text leaf still surfaces");
});

test("refs stay stable across snapshots and drive actions", async () => {
  const r = await withPage(async (page) =>
    page.evaluate(() => {
      const first = window.__AitiCdpCore.exec("DOM.snapshot", { scope: "full" }).result;
      const second = window.__AitiCdpCore.exec("DOM.snapshot", { scope: "full" }).result;
      const sameRefs = JSON.stringify(first.refs) === JSON.stringify(second.refs);
      const ref = Object.keys(first.refs).find((k) => first.refs[k] === "#login_field");
      const set = window.__AitiCdpCore.exec("Input.setValue", { ref, value: "alice" });
      const bad = window.__AitiCdpCore.exec("Input.setValue", { ref: "@999", value: "x" });
      const after = window.__AitiCdpCore.exec("DOM.snapshot", { scope: "full" }).result;
      return { sameRefs, set, bad, after, ref };
    }),
  );
  if (r.skipped) return;
  assert.ok(r.sameRefs, "ref numbering must be stable between snapshots");
  assert.equal(r.set.ok, true, "ref-addressed action works");
  assert.match(r.after.text, /textbox "Username" @\d+ #login_field ="alice"/);
  assert.equal(r.bad.ok, false);
  assert.match(String(r.bad.result.error), /ref not found/);
});

test("diff mode only reports changes", async () => {
  const r = await withPage(async (page) =>
    page.evaluate(() => {
      const a = window.__AitiCdpCore.exec("DOM.snapshot", { scope: "full" }).result;
      const unchanged = window.__AitiCdpCore.exec("DOM.snapshot", { scope: "full", since: a.token }).result;
      document.querySelector("#login_field").value = "bob";
      const changed = window.__AitiCdpCore.exec("DOM.snapshot", { scope: "full", since: a.token }).result;
      return { unchanged, changed };
    }),
  );
  if (r.skipped) return;
  assert.equal(r.unchanged.diff.added, 0);
  assert.match(r.unchanged.text, /no visible change/);
  assert.ok(r.changed.diff.added >= 1, "changed field shows up in the diff");
  assert.match(r.changed.text, /#login_field ="bob"/);
});

test("node/char budget truncates with a pointer to narrow the scope", async () => {
  const r = await withPage(async (page) =>
    page.evaluate(() => window.__AitiCdpCore.exec("DOM.snapshot", { scope: "full", maxNodes: 3 }).result),
  );
  if (r.skipped) return;
  assert.ok(r.stats.emitted <= 3);
  assert.match(r.text, /\[(\+\d+ more nodes|budget reached)/, "truncation footer present");
});

test("subtree scope writes a local outline without the page chrome", async () => {
  const r = await withPage(async (page) =>
    page.evaluate(() => window.__AitiCdpCore.exec("DOM.snapshot", { scope: "subtree", root: "form" }).result),
  );
  if (r.skipped) return;
  assert.match(r.text.split("\n")[1], /^form/);
  assert.ok(!r.text.includes("banner"), "page chrome excluded");
  assert.match(r.text, /#password/);
});

test("viewport scope marks actions a click would miss", async () => {
  const r = await withPage(async (page) =>
    page.evaluate(() => window.__AitiCdpCore.exec("DOM.snapshot", { scope: "viewport" }).result),
  );
  if (r.skipped) return;
  assert.match(r.text, /button "Covered action" @\d+[^\n]*\[overlay\]/, "covered control flagged");
  assert.ok(!/button "Sign in" @\d+[^\n]*\[overlay\]/.test(r.text), "uncovered control not flagged");
});

test("same-origin iframe content is inlined, cross-origin is marked", async () => {
  const r = await withPage(async (page) => {
    await page.evaluate(() => {
      const f = document.createElement("iframe");
      f.id = "same";
      f.srcdoc = '<body><button id="inner">Inner button</button></body>';
      document.body.appendChild(f);
      const x = document.createElement("iframe");
      x.id = "cross";
      x.src = "https://example.org/";
      document.body.appendChild(x);
    });
    await page.waitForTimeout(600);
    return page.evaluate(() => {
      const crossEl = document.getElementById("cross");
      let reallyCross = false;
      try { reallyCross = !crossEl.contentDocument; } catch (e) { reallyCross = true; }
      const snap = window.__AitiCdpCore.exec("DOM.snapshot", { scope: "full" }).result;
      return { ...snap, reallyCross };
    });
  });
  if (r.skipped) return;
  assert.match(r.text, /button "Inner button"/, "same-origin frame content inlined");
  if (r.reallyCross) assert.match(r.text, /iframe[^\n]*\[cross-origin\]/, "cross-origin frame marked");
  else assert.ok(r.text.includes("iframe"), "iframe line emitted (cross-origin assertion skipped: frame stayed same-origin)");
});