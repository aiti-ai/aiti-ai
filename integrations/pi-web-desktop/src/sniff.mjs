// Root-redirect sniffing for base-path'd pi-web instances.
//
// A pi-web serving under a base path answers `/api/ping` with a 404 outside
// that path — a plain root probe reads "foreign" — but Next.js announces the
// real base path at the root: `/` → 307 → `/<basePath>/`. Sniffing that
// same-origin redirect is how discovery finds instances under any base path
// (/dev, /win, /mac, …) without assuming any of them.

import http from "node:http";

/** One plain GET; resolves { status, headers } or null (down/error). */
function defaultRequest(url) {
  return new Promise((resolve) => {
    const req = http.get(url, { agent: false, timeout: 2500 }, (res) => {
      res.resume();
      resolve({ status: res.statusCode, headers: res.headers });
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
  });
}

/** The base path a basePath'd pi-web announces at the root. Returns the
 * redirect target path (trailing slash stripped, "/" never), or null: not a
 * redirect, not same-origin, or the port is down. */
export async function sniffRootRedirect(port, { request = defaultRequest } = {}) {
  const result = await request(`http://127.0.0.1:${port}/`).catch(() => null);
  if (!result || !result.status || result.status < 300 || result.status >= 400) return null;
  const location = result.headers ? result.headers.location : null;
  if (typeof location !== "string" || !location) return null;
  let resolved;
  try {
    resolved = new URL(location, `http://127.0.0.1:${port}/`);
  } catch {
    return null;
  }
  // A basePath announcement is same-origin (/win/, http://127.0.0.1:p/win); a
  // redirect to another host is an auth proxy or similar — not ours to follow.
  if (resolved.origin !== `http://127.0.0.1:${port}`) return null;
  if (!resolved.pathname.startsWith("/") || resolved.pathname === "/") return null;
  return resolved.pathname.replace(/\/+$/g, "");
}
