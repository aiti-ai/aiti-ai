/**
 * Inspect-description contract (host-protocol describe()).
 *
 * The AI-facing element description must be semantic and small: role + accessible name in
 * the head line, one locator (selector preferred, xpath only when there is no selector),
 * no CSS by default, no empty attributes, no constant bridge line, masked credentials.
 *
 * This matrix test covers the element kinds users actually pick, so a change to describe()
 * is verified in one run instead of one manual pick at a time.
 *
 * Skips when playwright / its browser binary is unavailable.
 * Run: node --test packages/aiti-devtools-core/test/host-protocol-describe.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ASSET = resolve(HERE, "../src/host-protocol.js");

let chromium = null;
try {
  ({ chromium } = await import("playwright"));
} catch {
  /* playwright not installed */
}

const base = {
  rect: { w: 820, h: 48, x: 629, y: 522 },
  docRect: { x: 629, y: 522, w: 820, h: 48 },
  scroll: { x: 0, y: 0 },
  attributes: { class: "markdown-body markdown-bidi", "data-clickable-paragraph": "" },
  computed: { display: "block", color: "rgb(1,2,3)" },
  framework: { framework: "next", component: "tZ", usedAt: { component: "tU" } },
  pageId: "px178/host",
  bridge: "/api/extensions/aiti-devtools/mcp",
};

// [name, payload, expectations]
const MATRIX = [
  ["p element", { ...base, tag: "p", text: "已经查到根本原因了，代码本身没有问题。", selector: "div.markdown-body>p:nth-child(13)", xpath: "/html/body/div[2]/p[1]" },
    { head: /^p "已经查到根本原因了/, noXpath: true, maxChars: 320 }],
  ["wrapper div", { ...base, tag: "div", text: "已经查到根本原因了…", selector: "div.markdown-body.markdown-bidi", xpath: "/html/body/div[2]/div[1]" },
    { head: /^div "/, noXpath: true, maxChars: 320 }],
  ["link", { ...base, tag: "a", role: "link", name: "Docs", text: "Docs", selector: 'a[href="https://docs.github.com"]', attributes: { href: "https://docs.github.com", class: "Link" } },
    { head: /^a "Docs"$/, maxChars: 240 }],
  ["button input", { ...base, tag: "input", role: "button", name: "Sign in", selector: 'input[name="commit"]', attributes: { name: "commit", type: "submit", class: "btn-primary" }, computed: {} },
    { head: /^input\[type=submit\] "Sign in"$/, maxChars: 240 }],
  ["textbox", { ...base, tag: "input", role: "textbox", name: "Username or email address", selector: "#login_field", attributes: { id: "login_field", name: "login" }, computed: {} },
    { head: /^input "Username or email address"$/, maxChars: 260 }],
  ["password", { ...base, tag: "input", role: "textbox", name: "Password", pwdMask: true, selector: "#password", attributes: { id: "password", type: "password", value: "***" }, computed: {} },
    { head: /^input\[type=password\] "Password"$/, mustContain: [/值已隐藏/], mustNotContain: [/hunter2/, /value=/], maxChars: 260 }],
  ["heading", { ...base, tag: "h1", role: "heading", name: "Sign in to GitHub", selector: "h1", computed: {} },
    { head: /^h1 "Sign in to GitHub"$/, maxChars: 240 }],
  ["long text block", { ...base, tag: "div", text: "这是一段很长的正文内容。".repeat(40), selector: "div.markdown-body", computed: {} },
    { head: /^div$/, noXpath: true, mustContain: [/· 文本: 这是一段很长的正文内容/], maxChars: 900 }],
  ["huge text block (truncated)", { ...base, tag: "div", text: "啊".repeat(3000), selector: "div.md", computed: {} },
    { head: /^div$/, mustContain: [/…\[\+1500 字符未显示/], maxChars: 1900 }],
  ["html pick (markup preserved)", { ...base, tag: "div", selector: '[data-aiti-pick="k3f2"]', pick: "k3f2", include: { html: true }, html: '<p>对，就是它。</p><table><tbody><tr><td>a</td><td>b</td></tr></tbody></table><pre><code>const a = 1;</code></pre>', text: "对，就是它。\n\na\tb\n\nconst a = 1;", computed: {} },
    { head: /^div$/, mustContain: [/· pick: k3f2 → selector/, /· html: <p>对，就是它。<\/p><table>/, /<pre><code>const a = 1;<\/code><\/pre>/], mustNotContain: [/&lt;table&gt;/, /· 文本:/, /· .*data-aiti-pick="k3f2"$/], maxChars: 700 }],
  ["html pick (default OFF -> text only)", { ...base, tag: "div", text: "对，就是它。", html: "<p>对，就是它。</p><table><tbody><tr><td>a</td><td>b</td></tr></tbody></table>", computed: {} },
    { head: /^div "对，就是它。"/, mustNotContain: [/· html:/], maxChars: 400 }],
  ["legacy payload (no role/name)", { ...base, tag: "p", text: "旧客户端载荷", selector: "div.markdown-body>p:nth-child(7)", xpath: "/html/body/div[2]/p[7]" },
    { head: /^p "旧客户端载荷"/, noXpath: true }],
];

async function describeBatch() {
  if (!chromium) return { skipped: "playwright not installed" };
  let browser;
  try {
    browser = await chromium.launch();
  } catch (e) {
    return { skipped: "chromium unavailable: " + String((e && e.message) || e).split("\n")[0] };
  }
  try {
    const page = await browser.newPage();
    await page.setContent("<!doctype html><html><body></body></html>");
    await page.addScriptTag({ path: ASSET });
    return await page.evaluate((payloads) => {
      const api = window.AitiHostProtocol.create({});
      return payloads.map((p) => api.describe(p));
    }, MATRIX.map(([, payload]) => payload));
  } finally {
    await browser.close();
  }
}

const OUT = await describeBatch();

test("every described element is compact, semantic and free of noise", async (t) => {
  if (OUT.skipped) return t.skip(OUT.skipped);
  MATRIX.forEach(([label, , exp], i) => {
    const text = OUT[i];
    assert.ok(text, label + ": empty description");
    if (exp.head) assert.match(text.split("\n")[0], exp.head, label + ": head line");
    assert.ok(!/^\s*· xpath:/m.test(text) || !exp.noXpath, label + ": xpath must not be sent when a selector exists");
    assert.ok(!/样式:/.test(text), label + ": CSS is opt-in and must not be sent by default");
    assert.ok(!/bridge:/.test(text), label + ": bridge endpoint is redundant with the [发自:] annotation");
    assert.ok(!/data-clickable-paragraph=/.test(text), label + ": empty attributes must be dropped");
    assert.ok(!/· 文档位置:/.test(text), label + ": position is merged into one line");
    assert.ok(!/· 调用处:/.test(text), label + ": call site folded into the framework line");
    if (!exp.mustContain || !exp.mustContain.some((r) => String(r).includes("文本"))) {
      // Only picks whose text is much longer than the head get a text block
      const wantsBody = (MATRIX[i][1].text || "").length > 120;
      assert.equal(/· 文本:/.test(text), wantsBody, label + ": text block presence");
    }
    (exp.mustContain || []).forEach((re) => assert.match(text, re, label + ": expected content"));
    (exp.mustNotContain || []).forEach((re) => assert.ok(!re.test(text), label + ": forbidden content " + re));
    if (exp.maxChars) assert.ok(text.length <= exp.maxChars, label + ": " + text.length + " chars > budget " + exp.maxChars);
  });
});

test("describe never exceeds the token budget for a typical pick", async (t) => {
  if (OUT.skipped) return t.skip(OUT.skipped);
  const sizes = MATRIX.map(([label], i) => [label, OUT[i].length]);
  const worst = sizes.reduce((a, b) => (b[1] > a[1] ? b : a));
  assert.ok(worst[1] <= 1900, "worst case " + worst[0] + " = " + worst[1] + " chars");
});