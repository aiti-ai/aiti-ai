// Discovery of pi-web instances already running on this machine.
//
// Nothing about a running instance is assumed or guessed — not its port, not
// its role, not its name. The machine's own listener table is scanned
// (port-scan.mjs), every listening port whose process plausibly serves pi-web
// is checked with the identity probe (`api/ping`), and a base path the root
// probe misses is picked up from the root redirect (a basePath'd pi-web
// answers `/` → 307 → `/<basePath>/` while `/api/ping` outside the base path
// 404s). An instance is identified by its port and the serving process's work
// directory — port@cwd — which is also the name a one-click add stores.
//
// Candidate sources, in order:
//   1. this launcher's own launch records (servers.json): exact port + base
//      path, probeable directly;
//   2. every listening port whose command looks like pi-web (or whose command
//      is unknown) — foreign services and unrelated daemons are not probed;
//   3. the root redirect of ports the probe could not identify.
//
// Suggestions are strict: only a proven `{ ok: true }` from `api/ping`
// (identity "pi-web") is offered — an "unknown" verdict (auth gate, cold
// compile, TLS) is attachable but must not be suggested, or an unrelated
// password-protected service would show up as an instance. Entries the user
// already added (same port and base path) are filtered out so the list only
// ever offers something new.

import { readState } from "./server.mjs";
import { probePiWeb } from "./profiles.mjs";
import { sniffRootRedirect } from "./sniff.mjs";
import { scanListeningPorts } from "./port-scan.mjs";

/** The process serving pi-web: the same shapes service-tunnels' discovery
 * (extensions/service-tunnels/server/ports.ts PI_WEB_OWN) identifies as
 * pi-web's own — keep the two lists in sync. Users running their own next
 * app also match; the identity probe is the final arbiter. */
const PI_WEB_PROCESS_PATTERNS = [
  /next[\\/]dist[\\/]bin[\\/]next/,
  /next-server/,
  /pi-web(-options)?\.js/,
  /bin[\\/]pi-web/,
];

function looksLikePiWebProcess(command) {
  return PI_WEB_PROCESS_PATTERNS.some((re) => re.test(String(command || "")));
}

function basePathOf(url) {
  try {
    const { pathname } = new URL(url);
    return pathname.replace(/\/+$/g, "");
  } catch {
    return "";
  }
}

function normalizeBasePath(value) {
  const text = String(value ?? "").trim().replace(/\/+$/g, "");
  if (!text) return "";
  return text.startsWith("/") ? text : `/${text}`;
}

/**
 * Detect running local pi-web instances. `existing` is the user's current
 * instance list (entries with port and basePath are treated as covered).
 * Returns `[{ port, basePath, url, identity, cwd, source }]` sorted by port;
 * `source` is "records" | "listen" | "redirect", `cwd` the serving process's
 * work directory (null when the platform does not expose it).
 */
export async function discoverInstances({
  stateFile,
  existing = [],
  probe = probePiWeb,
  request,
  readRecords = readState,
  scan = scanListeningPorts,
  commandLooksPiWeb = looksLikePiWebProcess,
} = {}) {
  const hits = new Map(); // port → hit (first identity proof wins)
  const seen = new Set();
  const check = async (port, basePath, source, cwd = null) => {
    const key = `${port}|${basePath}`;
    if (seen.has(key)) return;
    seen.add(key);
    const url = `http://127.0.0.1:${port}${basePath}/`;
    if ((await probe(url)) !== "pi-web") return;
    if (!hits.has(port)) hits.set(port, { port, basePath, url, identity: "pi-web", cwd, source });
  };

  // The launcher's own records: exact port and base path, no sniffing needed.
  const records = stateFile ? readRecords(stateFile) : { servers: {} };
  for (const entry of Object.values(records.servers ?? {})) {
    if (!entry) continue;
    const port = Number(entry.port);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) continue;
    await check(port, normalizeBasePath(basePathOf(entry.url)), "records");
  }

  // Everything listening on this machine that plausibly serves pi-web.
  let rows = [];
  try {
    rows = await scan();
  } catch {
    rows = [];
  }
  const candidates = rows.filter((row) => !row.command || commandLooksPiWeb(row.command));
  for (const row of candidates) await check(row.port, "", "listen", row.cwd ?? null);
  for (const row of candidates) {
    if (hits.has(row.port)) continue;
    const basePath = await sniffRootRedirect(row.port, request ? { request } : {});
    if (basePath) await check(row.port, basePath, "redirect", row.cwd ?? null);
  }

  const covered = new Set(
    existing
      .filter((entry) => entry && entry.kind === "local" && Number.isSafeInteger(Number(entry.port)))
      .map((entry) => `${Number(entry.port)}|${normalizeBasePath(entry.basePath)}`),
  );
  return [...hits.values()]
    .filter((hit) => !covered.has(`${hit.port}|${hit.basePath}`))
    .sort((a, b) => a.port - b.port);
}
