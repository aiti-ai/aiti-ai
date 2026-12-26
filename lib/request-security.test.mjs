import assert from "node:assert/strict";
import test from "node:test";

// Tests must be hermetic regardless of the deployment machine's environment:
// the systemd unit exports API_ALLOW_ORIGINS (e.g. "*" for the aiti-devtools
// bridge), which intentionally allows cross-site origins. The origin-gate
// tests below assert the *default* rejection behavior, so neutralize the
// deployment override for the whole file (restored per-test where used).
delete process.env.API_ALLOW_ORIGINS;

async function loadSubject() {
  return import("./request-security.ts");
}


test("allows same-origin and non-browser API requests", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  assert.equal(isApiRequestAllowed(new Request("http://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "localhost:30141",
      origin: "http://localhost:30141",
      "sec-fetch-site": "same-origin",
    },
  })), true);
  assert.equal(isApiRequestAllowed(new Request("http://localhost:30141/api/test", {
    method: "POST",
    headers: { host: "localhost:30141" },
  })), true);
});

test("allows LAN same-origin requests when Next.js uses an internal localhost URL", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const request = new Request("http://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "10.203.10.7:30141",
      origin: "http://10.203.10.7:30141",
      "sec-fetch-site": "same-origin",
    },
  });
  assert.equal(isApiRequestAllowed(request), true);
});

test("allows IPv6 and an explicitly configured hostname", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const ipv6 = new Request("http://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "[::1]:30141",
      origin: "http://[::1]:30141",
      "sec-fetch-site": "same-origin",
    },
  });
  const configured = new Request("http://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "pi-web.internal:30141",
      origin: "http://pi-web.internal:30141",
      "sec-fetch-site": "same-origin",
    },
  });
  assert.equal(isApiRequestAllowed(ipv6), true);
  assert.equal(isApiRequestAllowed(configured, ["pi-web.internal"]), true);
});

test("rejects cross-origin browser API requests", async () => {
  const { isApiRequestAllowed, shouldCheckApiRequestOrigin } = await loadSubject();
  const post = new Request("http://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "localhost:30141",
      origin: "https://attacker.example",
      "sec-fetch-site": "cross-site",
    },
  });
  const crossSiteGet = new Request("http://localhost:30141/api/sessions", {
    headers: { host: "localhost:30141", "sec-fetch-site": "cross-site" },
  });
  // Another local server on a sibling port (e.g. localhost:8080) or a sibling
  // subdomain sends `Sec-Fetch-Site: same-site` and omits `Origin` on GET.
  const sameSiteGet = new Request("http://localhost:30141/api/sessions", {
    headers: { host: "localhost:30141", "sec-fetch-site": "same-site" },
  });
  const sameSiteScriptGet = new Request("http://localhost:30141/api/web-plugins?session=s1&tool=ask_user", {
    headers: {
      host: "localhost:30141",
      "sec-fetch-site": "same-site",
      "sec-fetch-mode": "no-cors",
      "sec-fetch-dest": "script",
    },
  });
  const directNavigationGet = new Request("http://localhost:30141/api/sessions", {
    headers: {
      host: "localhost:30141",
      "sec-fetch-site": "none",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    },
  });
  const sameOriginGet = new Request("http://localhost:30141/api/sessions", {
    headers: {
      host: "localhost:30141",
      "sec-fetch-site": "same-origin",
      "sec-fetch-mode": "cors",
      "sec-fetch-dest": "empty",
    },
  });
  assert.equal(shouldCheckApiRequestOrigin(post), true);
  assert.equal(isApiRequestAllowed(post), false);
  assert.equal(shouldCheckApiRequestOrigin(crossSiteGet), true);
  assert.equal(isApiRequestAllowed(crossSiteGet), false);
  assert.equal(shouldCheckApiRequestOrigin(sameSiteGet), true);
  assert.equal(isApiRequestAllowed(sameSiteGet), false);
  assert.equal(isApiRequestAllowed(sameSiteScriptGet), false);
  assert.equal(isApiRequestAllowed(directNavigationGet), true);
  assert.equal(isApiRequestAllowed(sameOriginGet), true);
  // User-initiated top-level navigations to export/PDF still pass when marked same-site.
  assert.equal(isApiRequestAllowed(new Request("http://localhost:30141/api/sessions/s1/export?inline=1", {
    headers: {
      host: "localhost:30141",
      "sec-fetch-site": "same-site",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
      "sec-fetch-user": "?1",
    },
  })), true);
});

test("does not globally trust opaque iframe or alternate loopback origins", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const previewUrl = "http://localhost:30141/api/files/tmp/test.docx?type=preview";
  const opaqueIframe = new Request(previewUrl, {
    headers: {
      host: "localhost:30141",
      origin: "null",
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "iframe",
    },
  });
  const alternateLoopback = new Request(previewUrl, {
    headers: {
      host: "localhost:30141",
      origin: "http://127.0.0.1:30141",
      "sec-fetch-site": "cross-site",
    },
  });

  assert.equal(isApiRequestAllowed(opaqueIframe), false);
  assert.equal(isApiRequestAllowed(alternateLoopback), false);
});

test("allows only user-initiated session export document navigations from a PWA", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const navigationHeaders = {
    host: "127.0.0.1:30141",
    "sec-fetch-site": "cross-site",
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
    "sec-fetch-user": "?1",
  };

  assert.equal(isApiRequestAllowed(new Request(
    "http://127.0.0.1:30141/api/sessions/session-id/export?inline=1",
    { headers: navigationHeaders },
  )), true);
  assert.equal(isApiRequestAllowed(new Request(
    "http://127.0.0.1:30141/api/sessions",
    { headers: navigationHeaders },
  )), false);
  assert.equal(isApiRequestAllowed(new Request(
    "http://127.0.0.1:30141/api/sessions/session-id/export?inline=1",
    { headers: { ...navigationHeaders, "sec-fetch-dest": "empty" } },
  )), false);
  assert.equal(isApiRequestAllowed(new Request(
    "http://127.0.0.1:30141/api/sessions/session-id/export?inline=1",
    {
      headers: {
        ...navigationHeaders,
        "sec-fetch-user": "",
      },
    },
  )), false);
  assert.equal(isApiRequestAllowed(new Request(
    "http://127.0.0.1:30141/api/sessions/session-id/export?inline=1",
    { method: "POST", headers: navigationHeaders },
  )), false);
  assert.equal(isApiRequestAllowed(new Request(
    "http://127.0.0.1:30141/api/sessions/session-id/export?inline=1",
    { headers: { ...navigationHeaders, host: "attacker.example:30141" } },
  )), false);
});

test("allows operator-configured host forwarded via X-Forwarded-Host (nginx deployment)", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const request = new Request("http://127.0.0.1:3000/api/agent/new", {
    method: "POST",
    headers: {
      host: "web.example.com:8443",
      "x-forwarded-host": "web.example.com:8443",
      "x-forwarded-proto": "https",
      origin: "https://web.example.com:8443",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
  });
  // PI_WEB_ALLOWED_HOSTS is operator-trusted; XFH must be trusted too, otherwise
  // every same-origin API call behind nginx (which forwards X-Forwarded-Host)
  // gets rejected while the page itself (host gate only) still loads.
  assert.equal(isApiRequestAllowed(request, ["web.example.com", "backup.example.com"]), true);
});

test("rejects forged X-Forwarded-Host that only matches a configured host, not the Origin", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const forged = new Request("http://127.0.0.1:3000/api/agent/new", {
    method: "POST",
    headers: {
      host: "127.0.0.1:3000",
      "x-forwarded-host": "web.example.com:8443",
      "x-forwarded-proto": "https",
      origin: "https://attacker.example",
      "sec-fetch-site": "same-site",
    },
  });
  assert.equal(isApiRequestAllowed(forged, ["web.example.com"]), false);
});

test("rejects X-Forwarded-Host that is not operator-configured", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const untrusted = new Request("http://127.0.0.1:3000/api/agent/new", {
    method: "POST",
    headers: {
      host: "127.0.0.1:3000",
      "x-forwarded-host": "evil.example:443",
      "x-forwarded-proto": "https",
      origin: "https://evil.example",
      "sec-fetch-site": "same-origin",
    },
  });
  assert.equal(isApiRequestAllowed(untrusted, ["web.example.com"]), false);
});

test("rejects an origin that does not match the external request host", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const request = new Request("http://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "10.203.10.7:30141",
      origin: "http://attacker.example",
      "sec-fetch-site": "same-site",
    },
  });
  assert.equal(isApiRequestAllowed(request), false);
});

test("rejects DNS rebinding even when browser headers say same-origin", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const request = new Request("http://localhost:30141/api/skills/install", {
    method: "POST",
    headers: {
      host: "attacker.example:30141",
      origin: "http://attacker.example:30141",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
  });
  assert.equal(isApiRequestAllowed(request), false);
});

test("rejects missing, malformed, and unconfigured Host headers", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  assert.equal(isApiRequestAllowed(new Request("http://localhost:30141/api/test")), false);
  assert.equal(isApiRequestAllowed(new Request("http://localhost:30141/api/test", {
    headers: { host: "localhost@attacker.example:30141" },
  })), false);
  assert.equal(isApiRequestAllowed(new Request("http://localhost:30141/api/test", {
    headers: { host: "pi-web.internal:30141" },
  })), false);
});

test("recognizes JSON request content types", async () => {
  const { hasJsonContentType } = await loadSubject();
  assert.equal(hasJsonContentType(new Request("http://localhost", {
    headers: { "content-type": "application/json; charset=utf-8" },
  })), true);
  assert.equal(hasJsonContentType(new Request("http://localhost", {
    headers: { "content-type": "application/problem+json" },
  })), true);
  assert.equal(hasJsonContentType(new Request("http://localhost", {
    headers: { "content-type": "text/plain" },
  })), false);
});

test("API_ALLOW_ORIGINS explicitly allow-lists cross-site origins", async (t) => {
  const { isApiRequestAllowed } = await loadSubject();
  // Configured for the aiti-devtools bridge (injected pages on service
  // vhosts call the bridge API cross-origin). Explicit operator config
  // overrides the cross-site rejection — see b574439.
  const previous = process.env.API_ALLOW_ORIGINS;
  t.after(() => {
    if (previous === undefined) delete process.env.API_ALLOW_ORIGINS;
    else process.env.API_ALLOW_ORIGINS = previous;
  });

  const crossSite = (origin) => new Request("http://localhost:30141/api/agent/bridge", {
    method: "POST",
    headers: {
      host: "localhost:30141",
      origin,
      "sec-fetch-site": "cross-site",
    },
  });

  // Exact/prefix scheme://host matching — the configured origin passes,
  // anything else still rejected.
  process.env.API_ALLOW_ORIGINS = "https://8084-pi-web.example.com:8443";
  assert.equal(
    isApiRequestAllowed(crossSite("https://8084-pi-web.example.com:8443")),
    true,
  );
  assert.equal(
    isApiRequestAllowed(crossSite("https://attacker.example")),
    false,
  );

  // Wildcard allows every origin (deployment choice, fully open bridge).
  process.env.API_ALLOW_ORIGINS = "*";
  assert.equal(
    isApiRequestAllowed(crossSite("https://attacker.example")),
    true,
  );

  // Non-matching entries change nothing.
  process.env.API_ALLOW_ORIGINS = "https://other.example.com";
  assert.equal(
    isApiRequestAllowed(crossSite("https://attacker.example")),
    false,
  );
});
test("allows a proxy that reports the scheme out-of-band and rewrites Origin", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  // Azure Dev Tunnels normalizes Host and Origin onto the backend authority
  // but keeps the external scheme in x-forwarded-proto.
  const request = new Request("https://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "localhost:30141",
      origin: "http://localhost:30141",
      "x-forwarded-proto": "https",
      "sec-fetch-site": "same-origin",
    },
  });
  assert.equal(isApiRequestAllowed(request), true);
});

test("allows a self-exposed https tunnel whose backend sees a loopback Host and http forwarded proto", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  // Self-expose: nginx forwards Host=<tunnel host> and X-Forwarded-Proto=http (TLS ends at
  // the tunnel edge); the middleware pipe rewrites Host to loopback. The browser's module
  // request still carries Origin=https://<tunnel host> + same-origin fetch metadata.
  const tunnel = new Request("http://127.0.0.1:30142/api/extensions/session-manager/assets/dist/x.mjs", {
    method: "GET",
    headers: {
      host: "127.0.0.1:30142",
      "x-forwarded-host": "fresh-lamps-create.loca.lt",
      "x-forwarded-proto": "http",
      origin: "https://fresh-lamps-create.loca.lt",
      "sec-fetch-site": "same-origin",
    },
  });
  assert.equal(isApiRequestAllowed(tunnel, ["fresh-lamps-create.loca.lt"]), true);

  // Same headers with a foreign Origin must stay rejected.
  const foreign = new Request("http://127.0.0.1:30142/api/test", {
    method: "GET",
    headers: {
      host: "127.0.0.1:30142",
      "x-forwarded-host": "fresh-lamps-create.loca.lt",
      "x-forwarded-proto": "http",
      origin: "https://evil.example",
      "sec-fetch-site": "same-origin",
    },
  });
  assert.equal(isApiRequestAllowed(foreign, ["fresh-lamps-create.loca.lt"]), false);
});

test("still rejects a foreign origin when a proxy is in front", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const foreignHost = new Request("https://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "localhost:30141",
      origin: "http://attacker.example",
      "x-forwarded-proto": "https",
      "sec-fetch-site": "same-site",
    },
  });
  const foreignPort = new Request("https://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "localhost:30141",
      origin: "http://localhost:30199",
      "x-forwarded-proto": "https",
      "sec-fetch-site": "same-site",
    },
  });
  const alternateLoopback = new Request("https://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "localhost:30141",
      origin: "http://127.0.0.1:30141",
      "x-forwarded-proto": "https",
      "sec-fetch-site": "same-site",
    },
  });
  const opaque = new Request("https://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "localhost:30141",
      origin: "null",
      "x-forwarded-proto": "https",
      "sec-fetch-site": "same-site",
    },
  });

  assert.equal(isApiRequestAllowed(foreignHost), false);
  assert.equal(isApiRequestAllowed(foreignPort), false);
  assert.equal(isApiRequestAllowed(alternateLoopback), false);
  assert.equal(isApiRequestAllowed(opaque), false);
});

test("does not relax the scheme without same-origin proxy evidence", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const request = new Request("https://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "localhost:30141",
      origin: "http://localhost:30141",
      "sec-fetch-site": "same-origin",
    },
  });
  assert.equal(isApiRequestAllowed(request), false);

  request.headers.set("x-forwarded-proto", "https");
  request.headers.set("sec-fetch-site", "same-site");
  assert.equal(isApiRequestAllowed(request), false);
});

test("allows only user-initiated PDF reads from Android Chrome's placeholder", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const pdfUrl = "https://pi.tailnet.ts.net/api/files/home/me/project/sample.pdf?type=read&v=1";
  // Chrome's data: placeholder opens the link with target=_blank: no Origin
  // or Referer, and the opaque initiator makes it cross-site (#1298).
  const navigationHeaders = {
    host: "pi.tailnet.ts.net",
    "sec-fetch-site": "cross-site",
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
    "sec-fetch-user": "?1",
  };
  const allowed = (url, init = {}) => isApiRequestAllowed(
    new Request(url, { ...init, headers: { ...navigationHeaders, ...init.headers } }),
    ["pi.tailnet.ts.net"],
  );

  assert.equal(allowed(pdfUrl), true);
  assert.equal(allowed("https://pi.tailnet.ts.net/api/files/C%3A/Users/me/Paper%20One.PDF?type=read"), true);
  assert.equal(allowed("https://pi.tailnet.ts.net/api/files/tmp/r%C3%A9sum%C3%A9.pdf?sessionId=s1&type=read"), true);

  for (const url of [
    "https://pi.tailnet.ts.net/api/files/home/me/project/sample.pdf?type=download",
    "https://pi.tailnet.ts.net/api/files/home/me/project/sample.pdf?type=meta",
    "https://pi.tailnet.ts.net/api/files/home/me/project/sample.pdf?type=watch",
    "https://pi.tailnet.ts.net/api/files/home/me/project/sample.pdf",
    "https://pi.tailnet.ts.net/api/files/home/me/project/sample.pdf?type=list&type=read",
    "https://pi.tailnet.ts.net/api/files/home/me/project/page.html?type=read",
    "https://pi.tailnet.ts.net/api/files/home/me/project/image.svg?type=read",
    "https://pi.tailnet.ts.net/api/files/home/me/project/sample.pdf.html?type=read",
    "https://pi.tailnet.ts.net/api/files/home/me/project/sample.pdf%00?type=read",
    "https://pi.tailnet.ts.net/api/files/home/me/project/sample.pdf/?type=read",
    "https://pi.tailnet.ts.net/api/files/home/me/%E0%A4%A.pdf?type=read",
    "https://pi.tailnet.ts.net/api/sessions/x.pdf?type=read",
    "https://pi.tailnet.ts.net/api/filesx/sample.pdf?type=read",
  ]) {
    assert.equal(allowed(url), false, url);
  }

  assert.equal(allowed(pdfUrl, { headers: { "sec-fetch-dest": "iframe" } }), false);
  assert.equal(allowed(pdfUrl, { headers: { "sec-fetch-dest": "empty", "sec-fetch-mode": "cors" } }), false);
  assert.equal(allowed(pdfUrl, { headers: { "sec-fetch-user": "?0" } }), false);
  assert.equal(allowed(pdfUrl, { method: "POST" }), false);
  assert.equal(allowed(pdfUrl, { headers: { host: "attacker.example" } }), false);
})

test("apiAccessRefusal unifies host/origin, operator login, and strict same-origin", async () => {
  const { apiAccessRefusal } = await loadSubject();
  const { createWebSessionToken } = await import("./web-auth.ts");
  const previousPassword = process.env.PI_WEB_PASSWORD;
  const previousOrigins = process.env.API_ALLOW_ORIGINS;
  process.env.PI_WEB_PASSWORD = "secret";
  process.env.API_ALLOW_ORIGINS = "*";
  try {
    const req = (headers = {}) => new Request("http://localhost:30141/api/cwd/browse", {
      method: "POST",
      headers: { host: "localhost:30141", "content-type": "application/json", ...headers },
    });
    assert.equal(apiAccessRefusal(req(), { requireJson: true, requireSameOrigin: true })?.status, 401);

    const token = createWebSessionToken("secret");
    assert.equal(apiAccessRefusal(req({ cookie: `pi_web_session=${token}` }), { requireJson: true, requireSameOrigin: true }), null);
    const basic = `Basic ${Buffer.from("pi:secret").toString("base64")}`;
    assert.equal(apiAccessRefusal(req({ authorization: basic }), { requireJson: true, requireSameOrigin: true }), null);

    // Even with API_ALLOW_ORIGINS=*, a strict route refuses a cross-site browser request.
    const cross = req({ origin: "https://evil.example", "sec-fetch-site": "cross-site", cookie: `pi_web_session=${token}` });
    assert.equal(apiAccessRefusal(cross, { requireSameOrigin: true })?.status, 403);

    const noJson = new Request("http://localhost:30141/api/cwd/browse", {
      method: "POST",
      headers: { host: "localhost:30141", cookie: `pi_web_session=${token}` },
    });
    assert.equal(apiAccessRefusal(noJson, { requireJson: true, requireSameOrigin: true })?.status, 415);
  } finally {
    if (previousPassword === undefined) delete process.env.PI_WEB_PASSWORD;
    else process.env.PI_WEB_PASSWORD = previousPassword;
    if (previousOrigins === undefined) delete process.env.API_ALLOW_ORIGINS;
    else process.env.API_ALLOW_ORIGINS = previousOrigins;
  }
});
