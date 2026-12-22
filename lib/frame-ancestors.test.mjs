import assert from "node:assert/strict";
import test, { after, beforeEach } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";
import { NextRequest } from "next/server.js";

const original = {
  password: process.env.PI_WEB_PASSWORD,
  ancestors: process.env.PI_WEB_FRAME_ANCESTORS,
  baseDomain: process.env.PI_WEB_BASE_DOMAIN,
  agentDir: process.env.PI_CODING_AGENT_DIR,
  dataDir: process.env.PI_WEB_DATA_DIR,
};
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-frame-ancestors-"));
process.env.PI_CODING_AGENT_DIR = path.join(tmp, "agent");
// Isolate the persisted frame-ancestor allow-list too: a real deployment's
// time-boxed entries (renewed by vhost traffic) must never leak into assertions.
process.env.PI_WEB_DATA_DIR = path.join(tmp, "data");
const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { proxy } = await jiti.import("../proxy.ts");
const { frameAncestorSources, pageFramingHeaders, registerFrameAncestor, originMayFrame } = await jiti.import("./frame-ancestors.ts");

// The runtime allow-list lives on globalThis so the middleware and route-handler graphs share it;
// a test run must not inherit entries another test registered.
function clearRuntimeAllowList() {
  const map = globalThis.__piWebFrameAncestorSources;
  if (map instanceof Map) map.clear();
}

function restore(key, value) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

beforeEach(() => {
  delete process.env.PI_WEB_PASSWORD;
  delete process.env.PI_WEB_FRAME_ANCESTORS;
  delete process.env.PI_WEB_BASE_DOMAIN;
  clearRuntimeAllowList();
});
after(() => {
  restore("PI_WEB_PASSWORD", original.password);
  restore("PI_WEB_FRAME_ANCESTORS", original.ancestors);
  restore("PI_WEB_BASE_DOMAIN", original.baseDomain);
  restore("PI_CODING_AGENT_DIR", original.agentDir);
  restore("PI_WEB_DATA_DIR", original.dataDir);
  fs.rmSync(tmp, { recursive: true, force: true });
});

// A stored (uncompressed) zip: enough of a .docx for mammoth to read.
function storedZip(files) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBuf = Buffer.from(name);
    const data = Buffer.from(text);
    const fields = (header) => {
      header.writeUInt32LE(crc32(data), 14);
      header.writeUInt32LE(data.length, 18);
      header.writeUInt32LE(data.length, 22);
      header.writeUInt16LE(nameBuf.length, 26);
      return header;
    };
    const local = fields(Buffer.alloc(30));
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(centrals.length / 2, 8);
  end.writeUInt16LE(centrals.length / 2, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

function request(path, headers = {}) {
  return new NextRequest(`http://127.0.0.1:30141${path}`, {
    headers: { Host: "127.0.0.1:30141", ...headers },
  });
}

test("a cross-site frame lands on the embed guide instead of the real page", async () => {
  const response = await proxy(request("/", {
    "Sec-Fetch-Site": "cross-site",
    "Sec-Fetch-Dest": "iframe",
    Referer: "https://attacker.example/",
  }));
  // The real page is never sent to an embedder that may not frame it: the frame navigates to the
  // guide, whose redirect names its parent so it is not blocked midway.
  assert.equal(response.status, 307);
  const location = new URL(response.headers.get("location"));
  assert.equal(location.pathname, "/frame-check");
  assert.equal(location.searchParams.get("from"), "https://attacker.example");
  assert.equal(location.searchParams.get("redirect"), "/");
  assert.equal(response.headers.get("content-security-policy"), "frame-ancestors *");
  assert.equal(response.headers.get("x-frame-options"), null);
});

test("the service worker's frame marker stands in for Sec-Fetch-Dest", async () => {
  // Pi Web's worker re-issues navigations itself; the browser drops the Sec-Fetch-* headers on
  // that request, so sw.js marks the frame. Without honouring the marker an embedded AI window
  // receives the raw page and the browser's blank refusal instead of the embed guide.
  const blocked = await proxy(request("/x", {
    "x-pi-web-frame-destination": "iframe",
    Referer: "https://attacker.example/",
  }));
  assert.equal(blocked.status, 307);
  const location = new URL(blocked.headers.get("location"));
  assert.equal(location.pathname, "/frame-check");
  assert.equal(location.searchParams.get("redirect"), "/x");
  assert.equal(location.searchParams.get("from"), "https://attacker.example");

  registerFrameAncestor("https://pi.example.com:57442", 60 * 60 * 1000);
  const allowed = await proxy(request("/", {
    "x-pi-web-frame-destination": "iframe",
    Referer: "https://pi.example.com:57442/",
  }));
  assert.equal(allowed.headers.get("x-middleware-next"), "1");
});

test("an allowed embedder gets the real page and the guide is framable by any origin", async () => {
  registerFrameAncestor("https://pi.example.com:57442", 60 * 60 * 1000);
  const framed = await proxy(request("/", { "Sec-Fetch-Dest": "iframe", Referer: "https://pi.example.com:57442/" }));
  assert.equal(framed.headers.get("x-middleware-next"), "1");
  assert.match(framed.headers.get("content-security-policy"), /frame-ancestors 'self' https:\/\/pi\.example\.com:57442/);

  const guide = await proxy(request("/frame-check?from=https://attacker.example"));
  assert.equal(guide.headers.get("content-security-policy"), "frame-ancestors *");
  assert.equal(guide.headers.get("x-frame-options"), null);
});

// skipTrailingSlashRedirect means Next never normalizes `/frame-check/`. An exact comparison missed
// it, the guide then fell through to the unauthorised-frame branch and redirected to itself with a
// longer `redirect` param on every hop — the Location header grew until nginx answered 502.
test("the guide page with a trailing slash is served, never redirected into itself", async () => {
  for (const path of ["/frame-check/", "/frame-check/?redirect=%2F&from=https://attacker.example"]) {
    const guide = await proxy(request(path, { "Sec-Fetch-Dest": "iframe", Referer: "https://attacker.example/" }));
    assert.equal(guide.headers.get("location"), null, path);
    assert.equal(guide.headers.get("x-middleware-next"), "1", path);
    assert.equal(guide.headers.get("content-security-policy"), "frame-ancestors *", path);
  }
});

test("the guide's return path is app-relative and does not echo a looping value", async () => {
  const response = await proxy(request("/a/b?x=1", { "Sec-Fetch-Dest": "iframe", Referer: "https://attacker.example/" }));
  const target = new URL(response.headers.get("location"));
  assert.equal(target.searchParams.get("redirect"), "/a/b?x=1");
  // A hostile caller cannot smuggle an unbounded value into the Location header.
  const huge = await proxy(request("/" + "a".repeat(4000), { "Sec-Fetch-Dest": "iframe", Referer: "https://attacker.example/" }));
  assert.equal(new URL(huge.headers.get("location")).searchParams.get("redirect"), "/");
});

test("a service vhost registers its origin for one sliding hour", () => {
  assert.equal(registerFrameAncestor("https://pi.example.com:57442", 60 * 60 * 1000), "https://pi.example.com:57442");
  assert.equal(originMayFrame("https://pi.example.com:57442"), true);
  assert.equal(originMayFrame("https://attacker.example"), false);
  // A source that could end the directive is refused, not stored.
  assert.equal(registerFrameAncestor("https://a.example; script-src *"), null);
});

test("every page answer carries the policy, redirects and the login page included", async () => {
  assert.equal((await proxy(request("/login"))).status, 307);
  assert.equal((await proxy(request("/login"))).headers.get("content-security-policy"), "frame-ancestors 'self'");

  process.env.PI_WEB_PASSWORD = "secret";
  for (const path of ["/", "/login"]) {
    assert.equal((await proxy(request(path))).headers.get("content-security-policy"), "frame-ancestors 'self'", path);
  }
});

test("API answers are not pages and get no framing policy", async () => {
  const response = await proxy(request("/api/sessions"));
  assert.equal(response.headers.get("content-security-policy"), null);
  assert.equal(response.headers.get("x-frame-options"), null);
});

test("PI_WEB_FRAME_ANCESTORS lets the named origins frame the app", async () => {
  process.env.PI_WEB_FRAME_ANCESTORS = "https://portal.example, http://localhost:*";
  const response = await proxy(request("/"));
  assert.equal(
    response.headers.get("content-security-policy"),
    "frame-ancestors 'self' https://portal.example http://localhost:*",
  );
  // X-Frame-Options cannot name another origin, so it must not block them.
  assert.equal(response.headers.get("x-frame-options"), null);
});

// Service vhosts (`pi.example.com:57442`) embed Pi Web's AI window from another
// origin; they live under the deployment domain, so they need no env entry.
test("every service vhost under PI_WEB_BASE_DOMAIN may frame the app", async () => {
  process.env.PI_WEB_BASE_DOMAIN = "pi.example.com:57442, home.example.com";
  const response = await proxy(request("/"));
  assert.equal(
    response.headers.get("content-security-policy"),
    "frame-ancestors 'self' https://*.pi.example.com:57442 https://*.home.example.com",
  );
  assert.equal(response.headers.get("x-frame-options"), null);
});

test("base-domain sources keep an explicit scheme, drop IPs and duplicates", () => {
  process.env.PI_WEB_BASE_DOMAIN = "http://st.localhost:4180, 127.0.0.1:20341, https://*.example.com";
  process.env.PI_WEB_FRAME_ANCESTORS = "https://*.example.com";
  assert.deepEqual(frameAncestorSources(), ["https://*.example.com", "http://*.st.localhost:4180"]);
});

test("accepts CSP source expressions and drops anything that could reach past the directive", async () => {
  assert.deepEqual(
    frameAncestorSources("*, https:, *.example.com, https://a.example:8443, http://[::1]:3000, http://127.0.0.1:*"),
    ["*", "https:", "*.example.com", "https://a.example:8443", "http://[::1]:3000", "http://127.0.0.1:*"],
  );
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.deepEqual(
      frameAncestorSources("https://ok.example, https://a.example; script-src *, 'unsafe-inline', 'none', https://a.example/path?x, a b"),
      ["https://ok.example"],
    );
    assert.deepEqual(pageFramingHeaders(" , ;"), [
      ["Content-Security-Policy", "frame-ancestors 'self'"],
      ["X-Frame-Options", "SAMEORIGIN"],
    ]);
  } finally {
    console.warn = warn;
  }
});

test("the documents Pi Web frames itself let the same origins be their ancestors", async () => {
  const project = path.join(tmp, "project");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, "a.docx"), storedZip({
    "[Content_Types].xml": '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    "_rels/.rels": '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    "word/document.xml": '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>hello</w:t></w:r></w:p></w:body></w:document>',
  }));
  fs.writeFileSync(path.join(project, "a.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');

  const { allowFileRoot } = await jiti.import("./allowed-roots.ts");
  const { POST } = await jiti.import("../app/api/files/[...path]/route.ts");
  const { NextRequest } = await jiti.import("next/server.js");
  allowFileRoot(project);
  // [fork] file paths never travel in a URL (the path-in-URL GET answers 404 by
  // design): the framing headers ride the POST /api/files/get body channel, whose
  // responses share the same streamFile header policy.
  async function framing(file, type) {
    const filePath = path.join(project, file);
    const response = await POST(
      new NextRequest("http://localhost/api/files/get", {
        method: "POST",
        headers: { "Content-Type": "application/json", host: "localhost", "Sec-Fetch-Site": "same-origin" },
        body: JSON.stringify({ path: filePath, type }),
      }),
      { params: Promise.resolve({ path: ["get"] }) },
    );
    assert.equal(response.status, 200, `${file} ${type}`);
    await response.body?.cancel();
    return response.headers.get("content-security-policy")?.match(/frame-ancestors [^;]*/)?.[0];
  }

  assert.equal(await framing("a.docx", "preview"), "frame-ancestors 'self'");
  assert.equal(await framing("a.svg", "read"), "frame-ancestors 'self'");
  process.env.PI_WEB_FRAME_ANCESTORS = "https://portal.example";
  assert.equal(await framing("a.docx", "preview"), "frame-ancestors 'self' https://portal.example");
  assert.equal(await framing("a.svg", "read"), "frame-ancestors 'self' https://portal.example");
});
