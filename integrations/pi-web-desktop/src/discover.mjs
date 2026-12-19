// Discovery of pi-web instances already running on this machine.
//
// The home UI's instance list is user data (instances.json); a fresh install
// shows nothing even while the machine runs pi-web under systemd, in a terminal
// or from an earlier desktop launch. Discovery closes that gap without touching
// user data: it probes candidates and reports what answers like pi-web, and the
// home UI offers each hit as a one-click suggestion.
//
// Candidate sources, in order:
//   1. this launcher's own launch records (servers.json, keyed by port) —
//      covers desktop-started servers on non-default ports;
//   2. the well-known ports the launcher itself uses: the desktop default
//      (30141), the dev profile (30142, serving under /dev) and the prod
//      profile (20341, at the root).
//
// Every candidate is checked with the identity-aware probe. Suggestions are
// strict: only a proven `{ ok: true }` from `api/ping` (identity "pi-web") is
// offered — an "unknown" verdict (auth gate, cold compile, TLS) is attachable
// but must not be suggested, or an unrelated password-protected service on a
// scanned port would show up as an instance. Entries the user already added
// (same port and base path) are filtered out so the list only ever offers
// something new.

import { readState } from "./server.mjs";
import { probePiWeb } from "./profiles.mjs";

/** Well-known ports, in probe order; `paths` is the base-path preference,
 * first hit wins (the dev profile serves under /dev, prod at the root). */
export const WELL_KNOWN_PORTS = [
  { port: 30141, hint: "desktop", paths: [""] },
  { port: 30142, hint: "dev", paths: ["/dev", ""] },
  { port: 20341, hint: "prod", paths: ["", "/dev"] },
];

/** A stable role hint for naming (the UI localizes it); null for ad-hoc ports. */
export function portHint(port, basePath = "") {
  const hit = WELL_KNOWN_PORTS.find((entry) => entry.port === port);
  if (!hit) return null;
  if (hit.paths[0] === basePath) return hit.hint;
  return null;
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

/** One probe round over every candidate port/base-path pair. Only ports that
 * answer like pi-web come back; per port the first matching path wins. */
export async function probeCandidates(candidates, { probe = probePiWeb } = {}) {
  const byPort = new Map();
  for (const candidate of candidates) {
    const url = `http://127.0.0.1:${candidate.port}${candidate.basePath}/`;
    const identity = await probe(url);
    if (identity !== "pi-web") continue;
    const key = String(candidate.port);
    if (!byPort.has(key)) byPort.set(key, { ...candidate, url, identity });
  }
  return [...byPort.values()];
}

/**
 * Detect running local pi-web instances. `existing` is the user's current
 * instance list (entries with port and basePath are treated as covered).
 * Returns `[{ port, basePath, url, identity, hint, source }]` sorted by port.
 */
export async function discoverInstances({
  stateFile,
  existing = [],
  wellKnown = WELL_KNOWN_PORTS,
  probe = probePiWeb,
  readRecords = readState,
} = {}) {
  const candidates = [];
  const seen = new Set();
  const push = (port, basePath, hint, source) => {
    const key = `${port}|${basePath}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ port, basePath, hint, source });
  };

  // Launch records of desktop-started servers (their URL carries the base path).
  const records = stateFile ? readRecords(stateFile) : { servers: {} };
  for (const entry of Object.values(records.servers ?? {})) {
    if (!entry || !Number.isSafeInteger(Number(entry.port))) continue;
    const port = Number(entry.port);
    if (port < 1 || port > 65535) continue;
    push(port, normalizeBasePath(basePathOf(entry.url)), null, "records");
  }
  for (const { port, hint, paths } of wellKnown) {
    for (const basePath of paths) push(port, basePath, hint, "well-known");
  }

  const hits = await probeCandidates(candidates, { probe });
  const covered = new Set(
    existing
      .filter((entry) => entry && entry.kind === "local" && Number.isSafeInteger(Number(entry.port)))
      .map((entry) => `${Number(entry.port)}|${normalizeBasePath(entry.basePath)}`),
  );
  return hits
    .filter((hit) => !covered.has(`${hit.port}|${hit.basePath}`))
    .sort((a, b) => a.port - b.port || a.basePath.localeCompare(b.basePath));
}
