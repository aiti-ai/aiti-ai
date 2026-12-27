/**
 * Link confirmation regression tests: local host classification, credential masking,
 * generic URL metadata and msg-url-action topic matching. Pure functions, no DOM.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

// Private-range literals are assembled at runtime: the published package must
// not carry RFC1918 addresses as plain text.
const r172 = (n) => `172.${n}.0.1`;
const r192 = (n) => `192.${n}.1.1`;
import {
  localHostKind, analyzeUrl, maskUrl, isOpenableUrl, describeUrl, matchingUrlActions,
} from "../client/src/url-info.js";

test("localHostKind: loopback forms", () => {
  for (const host of ["127.0.0.1", "127.8.9.10", "localhost", "LOCALHOST", "app.localhost", "::1", "[::1]", "0:0:0:0:0:0:0:1", "0.0.0.0", "::ffff:127.0.0.1"]) {
    assert.equal(localHostKind(host), "loopback", host);
  }
});

test("localHostKind: private / link-local ranges and their boundaries", () => {
  const cases = [
    ["10.0.0.1", "private"], ["10.255.255.255", "private"],
    [r172(16), "private"], [r172(31), "private"], [r172(32), null], [r172(15), null],
    [r192(168), "private"], [r192(169), null],
    ["169.254.1.1", "link-local"], ["100.64.0.1", "private"], ["100.127.255.255", "private"], ["100.128.0.1", null],
    ["fd12:3456::1", "private"], ["fc00::1", "private"], ["fe80::1", "link-local"], ["fec0::1", null],
  ];
  for (const [host, want] of cases) assert.equal(localHostKind(host), want, host);
});

test("localHostKind: local names vs public hosts", () => {
  assert.equal(localHostKind("printer.local"), "local-name");
  assert.equal(localHostKind("nas.lan"), "local-name");
  assert.equal(localHostKind("intranet"), "local-name");
  assert.equal(localHostKind("example.com"), null);
  assert.equal(localHostKind("sub.example.com"), null);
  assert.equal(localHostKind("8.8.8.8"), null);
  assert.equal(localHostKind("2001:4860:4860::8888"), null);
  assert.equal(localHostKind(""), null);
});

test("analyzeUrl: scheme, port fallback and local flag", () => {
  const a = analyzeUrl("http://127.0.0.1:30146/dev/x?q=1");
  assert.equal(a.local, true);
  assert.equal(a.kind, "loopback");
  assert.equal(a.port, 30146);
  assert.equal(a.explicitPort, true);
  assert.equal(a.url.pathname, "/dev/x");
  assert.equal(analyzeUrl("https://example.com/").port, 443);
  assert.equal(analyzeUrl("http://example.com/").port, 80);
  assert.equal(analyzeUrl("mailto:a@b.c"), null);
  assert.equal(analyzeUrl("not a url"), null);
  // WHATWG normalizes odd IPv4 spellings before we classify them.
  assert.equal(analyzeUrl("http://127.1:8080/").kind, "loopback");
  assert.equal(analyzeUrl("http://0x7f.0.0.1/").kind, "loopback");
  assert.equal(analyzeUrl("http://localhost.:8080/").kind, "loopback");
});

test("maskUrl: password masked, everything else intact", () => {
  assert.equal(maskUrl("http://user:secret@host:8080/x?y=1#z"), "http://user:***@host:8080/x?y=1#z");
  assert.equal(maskUrl("http://user@host/x"), "http://user@host/x");
  assert.equal(maskUrl("http://host/x"), "http://host/x");
  assert.equal(maskUrl("http://:secret@host/x"), "http://:***@host/x");
});

test("describeUrl: plain metadata handed to msg-url-action providers", () => {
  assert.equal(describeUrl("not a url"), null);
  assert.deepEqual(describeUrl("http://127.0.0.1:5173/dev/x?q=1#h"), {
    href: "http://127.0.0.1:5173/dev/x?q=1#h",
    host: "127.0.0.1",
    port: 5173,
    protocol: "http",
    pathname: "/dev/x",
    search: "?q=1",
    hash: "#h",
    local: true,
    kind: "loopback",
  });
  assert.equal(describeUrl("https://example.com/").local, false);
  assert.equal(describeUrl("https://example.com/").port, 443);
});

test("matchingUrlActions: filters malformed / non-matching items, isolates throws, sorts by order", () => {
  const url = "http://127.0.0.1:5173/";
  const info = describeUrl(url);
  const items = [
    null,
    { id: "no-click", match: () => true },
    { id: "late", order: 30, label: "Late", onClick: () => {} },
    { id: "throws", match: () => { throw new Error("boom"); }, onClick: () => {} },
    { id: "match-no", match: () => false, onClick: () => {} },
    { id: "default-order", label: "Default", onClick: () => {} },
    { id: "early", order: 10, label: "Early", match: (u, i) => u === url && i.local === true, onClick: () => {} },
    { id: "no-match-fn", label: "Always", onClick: () => {} },
  ];
  assert.deepEqual(matchingUrlActions(items, url, info).map((x) => x.id), ["early", "late", "default-order", "no-match-fn"]);
  assert.deepEqual(matchingUrlActions(null, url, info), []);
  const received = [];
  const item = { id: "probe", onClick: (u, i) => received.push([u, i.port]) };
  for (const x of matchingUrlActions([item], url, info)) x.onClick(url, info);
  assert.deepEqual(received, [[url, 5173]]);
});

test("isOpenableUrl: only http(s)", () => {
  assert.equal(isOpenableUrl("https://x/"), true);
  assert.equal(isOpenableUrl("http://127.0.0.1/"), true);
  assert.equal(isOpenableUrl("tcp://1.2.3.4:22"), false);
  assert.equal(isOpenableUrl(""), false);
});

test("URL action routes through the confirm panel, never opens directly", async () => {
  const src = await readFile(new URL("../client/src/index.js", import.meta.url), "utf8");
  assert.match(src, /keepOpen: true/);
  assert.match(src, /openUrlPanel\(view, url\)/);
  assert.doesNotMatch(src, /onClick: \(\) => \{ try \{ window\.open\(url/);
  // window.open only lives in the single confirm helper
  assert.equal((src.match(/window\)\.open\(/g) || []).length, 1);
});

test("bare anchors route through the same confirmation panel", async () => {
  const src = await readFile(new URL("../client/src/index.js", import.meta.url), "utf8");
  assert.match(src, /closest\("a\[href\]"\)/);
  assert.match(src, /bareUrl: rawHref/);
  // A bare link must still confirm inside user messages (the recognition guard is exempted).
  assert.match(src, /messageRole === "user" && !info\.bareUrl/);
  // Only absolute http(s) anchors are intercepted; relative app links stay native.
  assert.ok(src.includes("i.test(rawHref)"));
});
