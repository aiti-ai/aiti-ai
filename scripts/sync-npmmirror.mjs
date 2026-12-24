#!/usr/bin/env node
// sync-npmmirror.mjs - trigger npmmirror (the CN npm mirror) for published specs
// and wait until each version is readable there.
//
// npmmirror refreshes a package on demand: PUT its sync endpoint, then poll the
// mirror until the version document appears. This is a release-orchestration
// wait (like wait-npm-visible.mjs), not product runtime polling: propagation is
// measured in minutes and a fixed sleep either wastes time or is too short.
//
// Usage:
//   node scripts/sync-npmmirror.mjs --spec @scope/name@1.2.3 [--spec ...] \
//     [--timeout 900] [--registry https://registry.npmmirror.com] [--json]
//
// Exit codes: 0 = every spec is mirrored; 1 = timed out; 2 = bad usage.

import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseSpec } from "./wait-npm-visible.mjs";

export const MIRROR = "https://registry.npmmirror.com";
export const SYNC_BASE = "https://registry-direct.npmmirror.com";
const BACKOFF = [10, 10, 20, 30, 60, 120];

/** npmmirror's on-demand sync endpoint for one package. */
export function syncUrl(name) {
  return `${SYNC_BASE}/${name}/sync?publish=false&nodeps=true`;
}

/** Ask npmmirror to refresh `name` from npmjs. */
export async function triggerSync(fetchImpl, name) {
  const response = await fetchImpl(syncUrl(name), {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  return { ok: response.ok, status: response.status };
}

/** True when the mirror serves the exact version document. */
export async function probeMirror(fetchImpl, spec, registry = MIRROR) {
  if (!spec.version) return { spec, ok: false, reason: "a version is required" };
  const url = `${registry}/${spec.name}/${encodeURIComponent(spec.version)}`;
  let response;
  try {
    response = await fetchImpl(url);
  } catch (error) {
    return { spec, ok: false, reason: `fetch failed: ${error.message}` };
  }
  if (!response.ok) return { spec, ok: false, reason: `version document ${response.status}` };
  let body;
  try {
    body = await response.json();
  } catch {
    return { spec, ok: false, reason: "invalid JSON" };
  }
  return body?.version === spec.version
    ? { spec, ok: true, resolvedVersion: body.version }
    : { spec, ok: false, reason: `mirror has ${body?.version ?? "no version"}` };
}

/** Trigger syncs, then wait for every spec. */
export async function waitForMirror(specs, options = {}) {
  const fetchImpl = options.fetch || fetch;
  const registry = options.registry || MIRROR;
  const timeoutMs = (options.timeoutSec ?? 900) * 1000;
  const sleepFn = options.sleep || sleep;
  const now = options.now || Date.now;
  const log = options.log || (() => {});
  const deadline = now() + timeoutMs;

  for (const spec of specs) {
    const result = await triggerSync(fetchImpl, spec.name);
    log(`sync ${spec.name}: ${result.ok ? "triggered" : `HTTP ${result.status}`}`);
  }

  const pending = new Map(specs.map((spec) => [spec.raw, spec]));
  for (let attempt = 0; pending.size > 0; attempt += 1) {
    for (const [raw, spec] of [...pending]) {
      const result = await probeMirror(fetchImpl, spec, registry);
      if (result.ok) {
        pending.delete(raw);
        log(`✓ ${raw}`);
      } else {
        log(`… ${raw}: ${result.reason}`);
      }
    }
    if (pending.size === 0) return { ok: true, pending: [] };
    if (now() >= deadline) return { ok: false, pending: [...pending.keys()] };
    await sleepFn(BACKOFF[Math.min(attempt, BACKOFF.length - 1)] * 1000);
  }
  return { ok: true, pending: [] };
}

function usage() {
  console.error("usage: sync-npmmirror.mjs --spec <name@version> [--spec ...] [--timeout SECONDS] [--registry URL] [--json]");
}

async function main() {
  const args = process.argv.slice(2);
  const specs = [];
  const options = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--spec") specs.push(parseSpec(args[(i += 1)]));
    else if (arg === "--timeout") options.timeoutSec = Number(args[(i += 1)]);
    else if (arg === "--registry") options.registry = args[(i += 1)];
    else if (arg === "--json") options.json = true;
    else if (arg === "-h" || arg === "--help") {
      usage();
      return 0;
    } else {
      usage();
      return 2;
    }
  }
  if (specs.length === 0) {
    usage();
    return 2;
  }
  const result = await waitForMirror(specs, { ...options, log: options.json ? () => {} : (line) => console.log(line) });
  if (options.json) console.log(JSON.stringify(result, null, 2));
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await main());
}
