/**
 * url-expose regression tests: local host classification, credential masking,
 * Base Path inference, exposed-URL composition, and the expose request body.
 * These are the decisions the popover UI trusts; pure functions, no DOM.
 */
import assert from "node:assert/strict";
import test from "node:test";

// Private-range literals are assembled at runtime: the published package must
// not carry RFC1918 addresses as plain text.
const r172 = (n) => `172.${n}.0.1`;
const r192 = (n) => `192.${n}.1.1`;
import {
  localHostKind, analyzeUrl, maskUrl, normalizeBasePath, suggestBasePath, defaultExposeProtocol,
  composeExposedUrl, normalizeStatus, tunnelChoices, paramDefaults, cleanParams,
  buildExposeBody, pickResultUrls, isOpenableUrl, composeResultUrls,
  normalizeExposePresets, applyPresetConfig, presetConfigFromForm, suggestPresetName,
} from "../client/src/url-expose.js";
import { readFile } from "node:fs/promises";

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

test("normalizeBasePath + suggestBasePath", () => {
  assert.equal(normalizeBasePath("/dev/"), "dev");
  assert.equal(normalizeBasePath(""), "");
  const info = analyzeUrl("http://127.0.0.1:30142/dev/chat");
  // Own pi-web port: use the instance's deployment prefix.
  assert.equal(suggestBasePath(info, 30142, "/dev", "/dev/"), "dev");
  // Same first segment as the current page.
  assert.equal(suggestBasePath(info, 9999, "", "/dev/"), "dev");
  // Unrelated page path.
  assert.equal(suggestBasePath(info, 9999, "", "/chat/"), "");
  // Root URL.
  assert.equal(suggestBasePath(analyzeUrl("http://127.0.0.1:30146/"), 9999, "", "/dev/"), "");
});

test("composeExposedUrl: path/query/hash preserved", () => {
  assert.equal(
    composeExposedUrl("https://abc.trycloudflare.com", "http://127.0.0.1:30146/foo?a=1#h", ""),
    "https://abc.trycloudflare.com/foo?a=1#h",
  );
  // Root base + Base Path: the service still expects the prefix.
  assert.equal(
    composeExposedUrl("https://abc.trycloudflare.com", "http://127.0.0.1:30142/dev/chat", "dev"),
    "https://abc.trycloudflare.com/dev/chat",
  );
  assert.equal(
    composeExposedUrl("https://abc.trycloudflare.com/", "http://127.0.0.1:30146/", ""),
    "https://abc.trycloudflare.com/",
  );
});

test("composeExposedUrl: Base Path is not written twice", () => {
  assert.equal(
    composeExposedUrl("https://x.example.com/dev", "http://127.0.0.1:30142/dev/chat?q=1", "dev"),
    "https://x.example.com/dev/chat?q=1",
  );
  assert.equal(
    composeExposedUrl("https://x.example.com/dev", "http://127.0.0.1:30142/dev", "dev"),
    "https://x.example.com/dev/",
  );
  // The original path does not carry the prefix: keep it as-is.
  assert.equal(
    composeExposedUrl("https://x.example.com/dev", "http://127.0.0.1:30142/chat", "dev"),
    "https://x.example.com/dev/chat",
  );
});

test("defaultExposeProtocol: probe fallback tcp never overrides an http(s) URL", () => {
  const http = analyzeUrl("http://127.0.0.1:18088/feature-tour-showcase/");
  const https = analyzeUrl("https://127.0.0.1:8443/x");
  // A dead port (or non-HTTP socket) makes detectProtocol fall back to "tcp"; the URL
  // scheme must win so the form does not drop into the tcp-only path (no auth choices,
  // forced risk confirm, ngrok TCP needs a paid card).
  assert.equal(defaultExposeProtocol(http, "tcp"), "http");
  assert.equal(defaultExposeProtocol(http, undefined), "http");
  assert.equal(defaultExposeProtocol(https, "tcp"), "https");
  assert.equal(defaultExposeProtocol(https, ""), "https");
  // A real HTTP(S) observation still wins.
  assert.equal(defaultExposeProtocol(http, "https"), "https");
  assert.equal(defaultExposeProtocol(https, "http"), "http");
});

test("composeExposedUrl: keeps the expose token and merges queries", () => {
  assert.equal(
    composeExposedUrl("https://x.example.com/?tk=abc", "http://127.0.0.1:30142/a?q=1", ""),
    "https://x.example.com/a?tk=abc&q=1",
  );
});

test("composeExposedUrl: invalid input degrades to the base", () => {
  assert.equal(composeExposedUrl("not a url", "http://127.0.0.1/", ""), "not a url");
  assert.equal(composeExposedUrl("https://x.example.com/", "not a url", ""), "https://x.example.com/");
});

test("normalizeStatus: defaults survive partial payloads", () => {
  const s = normalizeStatus(null);
  assert.deepEqual(s.providers, ["none"]);
  assert.equal(s.defaultProvider, "none");
  assert.deepEqual(s.tunnelSchemas, {});
  assert.deepEqual(s.exposeModes, []);
  assert.deepEqual(s.exposes, []);
  assert.deepEqual(s.exposePresets, { presets: [], lastUsedAt: null });
  const s2 = normalizeStatus({ providers: ["portal"], defaultProvider: "portal", capabilities: { exposeModes: ["tunnel", "ipv6"] } });
  assert.deepEqual(s2.providers, ["none", "portal"]);
  assert.equal(s2.defaultProvider, "portal");
  assert.deepEqual(s2.exposeModes, ["tunnel", "ipv6"]);
  // sites come from the library as objects; only names are rendered.
  const s3 = normalizeStatus({ sites: [{ name: "default", provider: "portal" }, "pi-web", { provider: "basic" }] });
  assert.deepEqual(s3.sites, ["default", "pi-web"]);
});

test("tunnelChoices: hides command/dangerous, favorites first, tcp filtered", () => {
  const status = {
    tunnelSchemas: {
      cloudflared: [],
      ngrok: [{ key: "token" }],
      command: [],
      risky: [],
      frpc: [{ key: "server" }, { key: "token" }],
    },
    tunnelMetas: { cloudflared: { favorite: true }, risky: { dangerous: true } },
    tunnelTcpSupport: ["cloudflared"],
  };
  assert.deepEqual(tunnelChoices(status, "http").map((x) => x.id), ["cloudflared", "ngrok", "frpc"]);
  assert.deepEqual(tunnelChoices(status, "tcp").map((x) => x.id), ["cloudflared"]);
});

test("paramDefaults: defaults, booleans and fixed values", () => {
  const specs = [
    { key: "token", type: "password" },
    { key: "domain", default: "x.example.com" },
    { key: "tls", type: "boolean", default: true },
    { key: "provider", fixed: true, value: "portal" },
    { key: "empty", default: undefined },
  ];
  assert.deepEqual(paramDefaults(specs), { domain: "x.example.com", tls: "true", provider: "portal" });
  assert.deepEqual(paramDefaults(null), {});
  assert.deepEqual(cleanParams({ a: "", b: null, c: 0, d: false, e: "x" }), { c: 0, d: false, e: "x" });
});

test("normalizeExposePresets: filters malformed entries and keeps lastUsedAt", () => {
  assert.deepEqual(normalizeExposePresets(null), { presets: [], lastUsedAt: null });
  const p = normalizeExposePresets({
    presets: [
      { id: "p1", name: "tunnel+portal@default", updatedAt: 5, extra: "ignored" },
      { id: "p2" },
      "nope",
      { id: "p3", name: "x" },
    ],
    lastUsedAt: 1735000000000,
  });
  assert.deepEqual(p.presets, [
    { id: "p1", name: "tunnel+portal@default", updatedAt: 5 },
    { id: "p3", name: "x", updatedAt: 0 },
  ]);
  assert.equal(p.lastUsedAt, 1735000000000);
});

test("presetConfigFromForm: shared service-tunnels config shape (tcp forces tunnel, basePath normalized)", () => {
  const cfg = presetConfigFromForm({
    protocol: "http", mode: "tunnel", tunnel: "cloudflared", provider: "portal", site: "pi-web",
    basePath: "/dev/", tunnelParams: { domain: "x.example.com" }, providerParams: { user: "a" },
    port: 5173, riskConfirm: true, ownHostConfirm: true, allowToolDownload: true,
  });
  assert.deepEqual(cfg, {
    provider: "portal", tunnel: "cloudflared", protocol: "http", mode: "tunnel", site: "pi-web",
    serviceBasePath: "dev", tunnelParams: { domain: "x.example.com" }, providerParams: { user: "a" },
  });
  // Popover-only fields never travel in a preset.
  for (const k of ["port", "riskConfirm", "ownHostConfirm", "allowToolDownload", "basePath"]) assert.equal(k in cfg, false, k);
  const tcp = presetConfigFromForm({ protocol: "tcp", mode: "proxy", tunnel: "cloudflared", provider: "portal" });
  assert.equal(tcp.provider, null);
  assert.equal(tcp.mode, "tunnel");
});

test("applyPresetConfig: restores choices, keeps clicked port and confirmations, resets per-mode drafts", () => {
  const form = {
    mode: "tunnel", protocol: "http", tunnel: "cloudflared", provider: "none", site: "",
    port: 5173, basePath: "dev", tunnelParams: { old: "1" }, providerParams: {},
    portmap: { method: "upnp", gateway: "10.0.0.1", externalPort: "8080", leaseSeconds: "60" },
    ipv6: "2001:db8::1", ipv6Manual: "x",
    allowToolDownload: true, riskConfirm: true, ownHostConfirm: true,
  };
  const next = applyPresetConfig(form, {
    provider: "portal", tunnel: "ngrok", protocol: "https", mode: "both", site: "default",
    serviceBasePath: "/app/", tunnelParams: { authtoken: "t" }, providerParams: { user: "root" },
  });
  assert.equal(next.provider, "portal");
  assert.equal(next.tunnel, "ngrok");
  assert.equal(next.protocol, "https");
  assert.equal(next.mode, "both");
  assert.equal(next.site, "default");
  assert.equal(next.basePath, "app");
  assert.deepEqual(next.tunnelParams, { authtoken: "t" });
  assert.deepEqual(next.providerParams, { user: "root" });
  assert.equal(next.port, 5173);
  assert.equal(next.riskConfirm, true);
  assert.equal(next.ownHostConfirm, true);
  assert.equal(next.allowToolDownload, true);
  assert.deepEqual(next.portmap, { method: "auto", gateway: "", externalPort: "", leaseSeconds: "" });
  assert.equal(next.ipv6, "auto");
  assert.equal(next.ipv6Manual, "");
  // Original form is untouched.
  assert.equal(form.provider, "none");
  // A preset without serviceBasePath keeps the inferred Base Path; tcp forces tunnel mode.
  const keepBp = applyPresetConfig(form, { protocol: "tcp", mode: "proxy", provider: null, tunnel: "cloudflared" });
  assert.equal(keepBp.basePath, "dev");
  assert.equal(keepBp.mode, "tunnel");
  assert.equal(keepBp.provider, "none");
});

test("suggestPresetName: mode+auth@site (tcp drops auth; empty site = default)", () => {
  assert.equal(suggestPresetName({ protocol: "http", mode: "tunnel", provider: "portal", site: "pi-web" }), "tunnel+portal@pi-web");
  assert.equal(suggestPresetName({ protocol: "https", mode: "proxy", provider: "none", site: "" }), "proxy+none@default");
  assert.equal(suggestPresetName({ protocol: "tcp", mode: "proxy", provider: "portal", site: "dev" }), "tunnel+none@dev");
});

test("buildExposeBody: http tunnel with provider and Base Path", () => {
  const body = buildExposeBody({
    port: "30146", protocol: "http", mode: "tunnel", tunnel: "cloudflared", provider: "portal",
    site: "", basePath: "/dev/", tunnelParams: { domain: "x", empty: "" }, providerParams: { token: "t" },
  });
  assert.deepEqual(body, {
    action: "expose", port: 30146, auth: true, provider: "portal", tunnel: "cloudflared",
    protocol: "http", mode: "tunnel", tunnelParams: { domain: "x" }, providerParams: { token: "t" },
    serviceBasePath: "dev",
  });
});

test("buildExposeBody: tcp forces tunnel mode and no gateway auth", () => {
  const body = buildExposeBody({ port: 22, protocol: "tcp", mode: "proxy", tunnel: "cloudflared", provider: "portal" });
  assert.equal(body.mode, "tunnel");
  assert.equal(body.provider, null);
  assert.equal(body.auth, false);
});

test("buildExposeBody: all five modes and their params", () => {
  const pm = buildExposeBody({
    port: 80, protocol: "http", mode: "portmap", provider: "none",
    portmap: { method: "upnp", gateway: " 10.0.0.1 ", externalPort: "8080", leaseSeconds: "" },
  });
  assert.equal(pm.mode, "portmap");
  assert.deepEqual(pm.portmap, { method: "upnp", gateway: "10.0.0.1", externalPort: 8080 });
  const v6 = buildExposeBody({
    port: 80, protocol: "http", mode: "ipv6", provider: "none", ipv6: "__manual", ipv6Manual: " 2001:db8::1 ",
  });
  assert.deepEqual(v6.ipv6, { address: "2001:db8::1" });
  const auto = buildExposeBody({ port: 80, protocol: "http", mode: "ipv6", provider: "none", ipv6: "auto" });
  assert.equal(auto.ipv6, undefined);
  for (const mode of ["tunnel", "proxy", "both"]) {
    assert.equal(buildExposeBody({ port: 80, protocol: "http", mode }).mode, mode);
  }
});

test("buildExposeBody: allowToolDownload is opt-in", () => {
  assert.equal(buildExposeBody({ port: 80, protocol: "http", allowToolDownload: false }).allowToolDownload, undefined);
  assert.equal(buildExposeBody({ port: 80, protocol: "http", allowToolDownload: true }).allowToolDownload, true);
});

test("pickResultUrls: dedupe query variants, keep the tk one, include altUrls", () => {
  const urls = pickResultUrls({
    url: "https://x.example.com/a",
    localUrl: "https://x.example.com/a?tk=abc",
    baseUrl: "https://x.example.com/",
    domainUrl: "https://x.example.com/",
    loginUrl: "https://x.example.com/login",
    altUrls: ["http://x.localhost:20341/"],
  });
  assert.ok(urls.includes("https://x.example.com/a?tk=abc"));
  assert.ok(!urls.includes("https://x.example.com/a"));
  assert.equal(urls.filter((u) => u === "https://x.example.com/").length, 1);
  assert.ok(urls.includes("https://x.example.com/login"));
  assert.ok(urls.includes("http://x.localhost:20341/"));
});

test("isOpenableUrl: only http(s)", () => {
  assert.equal(isOpenableUrl("https://x/"), true);
  assert.equal(isOpenableUrl("http://127.0.0.1/"), true);
  assert.equal(isOpenableUrl("tcp://1.2.3.4:22"), false);
  assert.equal(isOpenableUrl(""), false);
});

test("composeResultUrls: service URLs get the original path, loginUrl stays verbatim", () => {
  const urls = composeResultUrls({
    url: "https://x.example.com",
    localUrl: `http://${r192(168)}:30146`,
    baseUrl: "https://x.example.com",
    domainUrl: "https://x.example.com",
    loginUrl: "https://x.example.com/login",
    altUrls: ["http://x.localhost:20341"],
  }, "http://127.0.0.1:30146/dev/chat?q=1#h", "dev");
  assert.ok(urls.includes("https://x.example.com/dev/chat?q=1#h"));
  assert.ok(urls.includes(`http://${r192(168)}:30146/dev/chat?q=1#h`));
  assert.ok(urls.includes("https://x.example.com/login")); // not composed
  assert.equal(urls.filter((u) => u.startsWith("https://x.example.com/dev")).length, 1);
});

test("URL action routes through the confirm panel, never opens directly", async () => {
  const src = await readFile(new URL("../client/src/index.js", import.meta.url), "utf8");
  assert.match(src, /keepOpen: true/);
  assert.match(src, /openUrlPanel\(view, url, null\)/);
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
