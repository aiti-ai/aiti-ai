// The origin the BROWSER used, not the one Next bound to.
//
// Inside a route handler / middleware, `request.nextUrl.origin` reflects the server's bind address
// (http://0.0.0.0:30142 in a container or behind a proxy), while the browser sends
// `Origin: http://127.0.0.1:30142`. Same-origin checks must compare like with like or every
// legitimate POST looks cross-origin.

const LOOPBACK = new Set(["0.0.0.0", "::", "[::]"]);

export function externalOrigin(headers: {
  get(name: string): string | null;
}, fallback: string): string {
  const host = headers.get("x-forwarded-host") || headers.get("host");
  if (!host) return fallback;
  let proto = headers.get("x-forwarded-proto");
  if (!proto) {
    try {
      proto = new URL(fallback).protocol.replace(":", "");
    } catch {
      proto = "http";
    }
  }
  proto = proto.split(",")[0].trim();
  const hostname = host.split(":")[0];
  if (LOOPBACK.has(hostname)) {
    // Bind address leaked into the Host header: keep the browser-facing hostname from the fallback.
    try {
      const fb = new URL(fallback);
      if (!LOOPBACK.has(fb.hostname)) return `${proto}://${fb.host}`;
    } catch {
      /* ignore */
    }
  }
  return `${proto}://${host}`;
}
