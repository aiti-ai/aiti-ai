/**
 * html-audit tests — the preview trust audit (script surface + risky constructs).
 *
 * Run: node --experimental-strip-types --test extensions/aiti-editor/client/src/html-audit.test.mjs
 *
 * The audit parses with the browser's DOMParser; node has none, so the tests pass
 * jsdom's (dev dependency of the repo root, like other extension tests).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";

const { auditHtml, classifyRef } = await import("./html-audit.ts");

const dom = new JSDOM("");
const parse = (html) => new dom.window.DOMParser().parseFromString(html, "text/html");
const BASE = "http://h:3001/dev/api/extensions/aiti-editor/preview/tk/";
const audit = (html, base = BASE) => auditHtml(html, { base, parse });

// ── URL classification ──

test("classifyRef：relative/data are local, base prefix is local, other hosts external, /api is app", () => {
  assert.equal(classifyRef("a.png", BASE), "local");
  assert.equal(classifyRef("./sub/a.png", BASE), "local");
  assert.equal(classifyRef("#top", BASE), "local");
  assert.equal(classifyRef("data:image/png;base64,xx", BASE), "local");
  assert.equal(classifyRef("blob:http://h/x", BASE), "local");
  assert.equal(classifyRef("https://cdn.example/x.png", BASE), "external");
  assert.equal(classifyRef("//cdn.example/x.png", BASE), "external");
  assert.equal(classifyRef("http://h:3001/dev/api/extensions/aiti-editor/preview/tk/a.png", BASE), "local");
  assert.equal(classifyRef("/assets/a.png", BASE), "local");
  assert.equal(classifyRef("/api/sessions", BASE), "app");
  assert.equal(classifyRef("/_next/static/x.js", BASE), "app");
  assert.equal(classifyRef("file:///etc/passwd", BASE), "external");
});

// ── A plain static document is safe ──

test("audit：plain static page (text, local images, data URI, anchors, inline style without url) is safe", () => {
  const r = audit(
    '<!doctype html><html><head><meta charset="utf-8"><title>t</title>' +
    '<style>body{color:#333} .a{background:#fff}</style></head>' +
    '<body><h1>Hello</h1><p class="a">x</p>' +
    '<img src="a.png" alt="a"><img src="data:image/png;base64,AA">' +
    '<a href="#top">top</a><a href="other.html">next</a>' +
    '<video src="clip.mp4" poster="p.jpg"></video>' +
    "</body></html>",
  );
  assert.deepEqual(r.risks, []);
  assert.equal(r.scripted, false);
  assert.equal(r.safe, true);
});

test("audit：no parser is never safe (fail-safe on unknown environments)", () => {
  const r = auditHtml("<p>x</p>", { base: BASE });
  assert.equal(r.safe, false);
  assert.equal(r.scripted, true);
  assert.ok(r.risks.includes("no-parser"));
});

// ── Script surface ──

test("audit：script element in HTML and SVG, external and self-closing forms", () => {
  for (const h of [
    "<script>alert(1)</script>",
    '<SCRIPT SRC="a.js"></SCRIPT>',
    "<svg><script>alert(1)</script></svg>",
    "<script/>",
    "<template><script>alert(1)</script></template>",
  ]) {
    assert.equal(audit(h).scripted, true, h);
    assert.equal(audit(h).safe, false, h);
  }
});

test("audit：inline event handlers (any case) are scripted", () => {
  assert.equal(audit('<img src="a.png" onerror="x()">').scripted, true);
  assert.equal(audit('<div ONCLICK="x()">x</div>').scripted, true);
  assert.equal(audit('<svg onload="x()"></svg>').scripted, true);
});

test("audit：javascript:/vbscript: URLs are scripted (case, whitespace and entities do not hide them)", () => {
  for (const h of [
    '<a href="javascript:alert(1)">a</a>',
    '<a href="JaVaScRiPt:alert(1)">a</a>',
    '<a href="java&#x0A;script:alert(1)">a</a>',
    '<a href=" javascript:alert(1)">a</a>',
    '<a href="vbscript:msgbox(1)">a</a>',
    '<form action="javascript:x()"></form>',
  ]) {
    assert.equal(audit(h).scripted, true, h);
  }
});

test("audit：script-like text inside a comment is not script", () => {
  const r = audit("<!-- <script>alert(1)</script> --><p>x</p>");
  assert.equal(r.safe, true);
});

test("audit：script text inside <textarea> keeps the confirm flow (conservative regex belt)", () => {
  // The parser treats it as text, but the same stripper used when scripts are off
  // would remove it, so the audit stays conservative on purpose.
  assert.equal(audit("<textarea><script>alert(1)</script></textarea>").safe, false);
});

// ── Risky constructs (no script needed) ──

test("audit：nested documents, base, form and meta navigation are risks", () => {
  assert.ok(audit('<iframe src="x.html"></iframe>').risks.includes("frame"));
  assert.ok(audit('<object data="x.swf"></object>').risks.includes("frame"));
  assert.ok(audit('<embed src="x.swf">').risks.includes("frame"));
  assert.ok(audit('<base href="https://evil/">').risks.includes("base"));
  assert.ok(audit('<form action="/api/x"><input></form>').risks.includes("form"));
  assert.ok(audit('<meta http-equiv="refresh" content="0;url=https://evil">').risks.includes("meta-refresh"));
  assert.ok(audit('<meta http-equiv="Content-Security-Policy" content="report-uri https://evil">').risks.includes("meta-http-equiv"));
  assert.equal(audit('<meta charset="utf-8">').safe, true);
});

test("audit：external media/style/font references are risks with an explanatory entry", () => {
  const img = audit('<img src="https://cdn.example/x.png">');
  assert.equal(img.safe, false);
  assert.ok(img.risks.includes("external"));
  assert.match(img.external[0], /<img> src=https:\/\/cdn\.example\/x\.png/);
  assert.ok(audit('<video poster="https://x/p.jpg"></video>').risks.includes("external"));
  assert.ok(audit('<img srcset="a.png 1x, https://x/b.png 2x">').risks.includes("external"));
  assert.ok(audit('<link rel="stylesheet" href="https://x/a.css">').risks.includes("external"));
  assert.ok(audit('<link rel="preconnect" href="https://x">').risks.includes("external"));
  assert.ok(audit('<body background="https://x/a.png">').risks.includes("external"));
  assert.equal(audit('<link rel="stylesheet" href="../css/app.css">').safe, true, "local stylesheet is fine");
});

test("audit：root-absolute app paths are risks, plain root-absolute assets are not", () => {
  assert.ok(audit('<img src="/api/sessions">').risks.includes("app-path"));
  assert.equal(audit('<img src="/assets/logo.png">').safe, true);
});

test("audit：CSS url()/@import/expression are audited in style attributes and style bodies", () => {
  assert.ok(audit('<div style="background:url(https://x/a.png)">x</div>').risks.includes("external"));
  assert.ok(audit("<style>@import 'https://x/a.css';</style>").risks.includes("external"));
  assert.ok(audit("<style>p{background:url(https://x/a.png)}</style>").risks.includes("external"));
  assert.ok(audit('<div style="width:expression(alert(1))">x</div>').risks.includes("css-expression"));
  assert.equal(audit("<style>p{background:url(a.png)}</style>").safe, true);
  assert.equal(audit("<style>/* url(https://x/a.png) */ p{color:red}</style>").safe, true, "comments are not fetches");
});

test("audit：navigation helpers (target=_top, ping) are risks without script", () => {
  assert.ok(audit('<a href="https://x" target="_top">x</a>').risks.includes("target-top"));
  assert.ok(audit('<a href="https://x" ping="https://track">x</a>').risks.includes("ping"));
  assert.equal(audit('<a href="https://x" target="_blank">x</a>').safe, true, "a click to another site is user-initiated");
});

test("audit：SVG use/image references are checked", () => {
  assert.ok(audit('<svg><use href="https://x/s.svg#a"></use></svg>').risks.includes("external"));
  assert.equal(audit('<svg><use href="#local"></use></svg>').safe, true);
});

test("audit：attribute parsing survives quotes (browser parser is authoritative)", () => {
  assert.ok(audit('<img title="a > b" src="https://x/a.png">').risks.includes("external"));
  assert.ok(audit('<IMG SRC="https://x/a.png">').risks.includes("external"));
  // A tag cut off by EOF is dropped by the parser, so nothing renders/fetches either.
  assert.equal(audit('<img src="https://x/a.png"').safe, true);
});
