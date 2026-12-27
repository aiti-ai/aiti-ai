#!/usr/bin/env node
// wait-npm-visible.mjs — block until published npm specs are actually readable.
//
// Why this exists: npm scans every publish at upload time (rolled out 2026-07). A
// successful `npm publish` only means "accepted for processing" — the version stays
// 404 for a while afterwards. Measured on this repo: 23 minutes for the 39.7 MB main
// package (@aiti-ai/pi-web 0.21.0-aiti.4), ~6.5 minutes for a normal package per
// public reports; 25+ minutes has been observed upstream.
//
// Downstream release steps (the Docker build's deps guard, the release archive build)
// read these versions from npmjs, so a fixed sleep either wastes time (version visible
// in 6 minutes) or still fails (25+ minutes). Waiting on the actual condition is the
// documented guidance: automation should poll/retry for availability.
//
// This is a release-orchestration wait (the same class as the e2e harness waits), not
// product runtime polling; AGENTS.md's no-polling rule and its registered exceptions
// cover this case.
//
// A spec without a version ("@aiti-ai/ext-shared") is satisfied by a readable latest:
// dist-tags.latest must exist and that exact version's metadata plus tarball must be
// fetchable.
//
// Usage:
//   node scripts/wait-npm-visible.mjs \
//     --spec @aiti-ai/pi-web@0.21.0-aiti.4 \
//     --spec @aiti-ai/ext-shared --spec @aiti-ai/aiti-bridge \
//     --timeout 2400
//   node scripts/wait-npm-visible.mjs --spec @aiti-ai/pi-web@next --once   # one probe, local check
//   ... --registry https://registry.npmmirror.com --json
//
// Exit codes: 0 = every spec is visible; 1 = timed out; 2 = bad usage / hard error.
//
// Verification is two-step on purpose: a 200 version document, then a tarball HEAD
// (200/206). The version document alone can be served from a stale edge while the
// tarball 404s; the tarball alone does not prove the packument carries the version.

import { pathToFileURL } from "node:url";

const DEFAULTS = {
  registry: "https://registry.npmjs.org",
  timeoutSec: 2400, // 40 minutes: measured 23 min here, 25+ min reported upstream
  // Backoff in seconds; the last value repeats. Starts short so a fast publish moves on
  // in seconds, then caps at 60s: a slow publish can stay 404 for 20+ minutes, and a
  // longer interval only delays noticing it without saving meaningful registry load.
  backoff: [15, 15, 30, 30, 60],
};

export function parseSpec(raw) {
  const s = String(raw ?? "").trim();
  if (!s) throw new Error("empty --spec");
  const at = s.lastIndexOf("@");
  // An @ at index 0 is part of the scope ("@scope/name"), never a version separator.
  if (at > 0) return { raw: s, name: s.slice(0, at), version: s.slice(at + 1) };
  return { raw: s, name: s, version: "" };
}

export function nextDelay(attempt) {
  const seq = DEFAULTS.backoff;
  return seq[Math.min(attempt, seq.length - 1)] * 1000;
}

/** Registry URL path segment for a package name: keep "@", encode the slash. */
export function packagePath(name) {
  return name.replace(/\//g, "%2f");
}

export function packageUrl(registry, name) {
  return `${registry.replace(/\/+$/, "")}/${packagePath(name)}`;
}

export function distTagsUrl(registry, name) {
  return `${registry.replace(/\/+$/, "")}/-/package/${packagePath(name)}/dist-tags`;
}

/** Fallback tarball URL when the version document is unavailable. */
export function guessTarballUrl(registry, name, version) {
  const base = name.includes("/") ? name.slice(name.indexOf("/") + 1) : name;
  return `${registry.replace(/\/+$/, "")}/${packagePath(name)}/-/${base}-${version}.tgz`;
}

function withCacheBust(url) {
  return `${url}${url.includes("?") ? "&" : "?"}wait=${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

async function getJson(fetchImpl, url, { method = "GET" } = {}) {
  const res = await fetchImpl(url, { method, headers: { accept: "application/json" }, cache: "no-store" });
  if (res.status === 404) return { state: "missing" };
  if (res.status === 401 || res.status === 403) return { state: "denied", status: res.status };
  if (!res.ok) return { state: "error", status: res.status };
  try {
    return { state: "ok", status: res.status, body: await res.json() };
  } catch {
    return { state: "error", status: res.status, detail: "invalid JSON" };
  }
}

async function headOk(fetchImpl, url) {
  const res = await fetchImpl(withCacheBust(url), { method: "HEAD", cache: "no-store" });
  if (res.status === 200 || res.status === 206) return { state: "ok" };
  if (res.status === 404) return { state: "missing" };
  if (res.status === 401 || res.status === 403) return { state: "denied", status: res.status };
  return { state: "error", status: res.status };
}

/**
 * Probe one spec. Returns { spec, ok, reason }.
 * `reason` is short and log-friendly: "missing version document", "tarball missing", …
 */
export async function probeSpec(fetchImpl, registry, spec) {
  let version = spec.version;
  if (version === "next" || version === "latest" || version === undefined || version === "") {
    const tags = await getJson(fetchImpl, distTagsUrl(registry, spec.name));
    if (tags.state === "denied") return { spec, ok: false, fatal: true, reason: `dist-tags ${tags.status}` };
    if (tags.state !== "ok") return { spec, ok: false, reason: `dist-tags ${tags.state}${tags.status ? ` ${tags.status}` : ""}` };
    const wanted = spec.version || "latest";
    const picked = tags.body?.[wanted] ?? (wanted === "latest" ? tags.body?.latest : undefined);
    if (!picked) return { spec, ok: false, reason: `no ${wanted} dist-tag` };
    version = picked;
  }

  const doc = await getJson(fetchImpl, `${packageUrl(registry, spec.name)}/${encodeURIComponent(version)}`);
  if (doc.state === "denied") return { spec, ok: false, fatal: true, reason: `version document ${doc.status}` };
  if (doc.state !== "ok") return { spec, ok: false, reason: `version document ${doc.state}${doc.status ? ` ${doc.status}` : ""}` };
  if (doc.body?.version !== version) {
    return { spec, ok: false, reason: `version document mismatch (${doc.body?.version ?? "none"} != ${version})` };
  }

  const tarball = typeof doc.body?.dist?.tarball === "string" && doc.body.dist.tarball
    ? doc.body.dist.tarball
    : guessTarballUrl(registry, spec.name, version);
  const tar = await headOk(fetchImpl, tarball);
  if (tar.state !== "ok") {
    return { spec, ok: false, fatal: tar.state === "denied", reason: `tarball ${tar.state}${tar.status ? ` ${tar.status}` : ""}` };
  }
  return { spec, ok: true, resolvedVersion: version };
}

/**
 * Wait until every spec is visible or the deadline passes.
 * `sleep` and `now` are injectable so tests never touch the clock or the network.
 */
export async function waitForVisible(specs, options = {}) {
  const registry = options.registry || DEFAULTS.registry;
  const timeoutMs = (options.timeoutSec ?? DEFAULTS.timeoutSec) * 1000;
  const once = options.once === true;
  const log = options.log || (() => {});
  const sleep = options.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = options.now || (() => Date.now());
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (!fetchImpl) throw new Error("no fetch implementation available (Node 18+ required)");

  const start = now();
  const deadline = start + timeoutMs;
  let attempt = 0;
  const last = new Map();

  for (;;) {
    const results = await Promise.all(specs.map((s) => probeSpec(fetchImpl, registry, s).catch((e) => ({
      spec: s, ok: false, reason: `probe error: ${e instanceof Error ? e.message : String(e)}`,
    }))));

    for (const r of results) {
      last.set(r.spec.raw, r);
      if (r.fatal) {
        log(`[wait-npm-visible] fatal: ${r.spec.raw} — ${r.reason}`);
        return { ok: false, fatal: true, results, elapsedMs: now() - start };
      }
    }
    const pending = results.filter((r) => !r.ok);
    if (pending.length === 0) {
      const secs = Math.round((now() - start) / 1000);
      log(attempt > 0
        ? `[wait-npm-visible] all visible after ${secs}s`
        : `[wait-npm-visible] already visible: ${results.map((r) => `${r.spec.raw}${r.resolvedVersion && r.resolvedVersion !== r.spec.version ? ` -> ${r.resolvedVersion}` : ""}`).join(", ")}`);
      return { ok: true, results, elapsedMs: now() - start };
    }
    if (once) return { ok: false, results, elapsedMs: now() - start, timedOut: false };

    const elapsed = now() - start;
    if (elapsed >= timeoutMs) {
      log(`[wait-npm-visible] timed out after ${Math.round(elapsed / 1000)}s: ${pending.map((p) => `${p.spec.raw} (${p.reason})`).join(", ")}`);
      return { ok: false, results, elapsedMs: elapsed, timedOut: true };
    }
    const delay = Math.min(nextDelay(attempt), Math.max(0, deadline - now()));
    log(`[wait-npm-visible] t=${Math.round(elapsed / 1000)}s pending: ${pending.map((p) => `${p.spec.raw} (${p.reason})`).join(", ")} — retry in ${Math.round(delay / 1000)}s`);
    attempt += 1;
    if (delay > 0) await sleep(delay);
  }
}

// ---- CLI ----

export function parseArgs(argv) {
  const opts = { specs: [], registry: DEFAULTS.registry, timeoutSec: DEFAULTS.timeoutSec, once: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const value = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
      i += 1;
      return v;
    };
    if (a === "--spec") opts.specs.push(value());
    else if (a === "--registry") opts.registry = value();
    else if (a === "--timeout") opts.timeoutSec = Number(value());
    else if (a === "--once") opts.once = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (opts.timeoutSec !== undefined && (!Number.isFinite(opts.timeoutSec) || opts.timeoutSec <= 0)) {
    throw new Error("--timeout must be a positive number of seconds");
  }
  return opts;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`[wait-npm-visible] ${e.message}`);
    console.error("usage: wait-npm-visible.mjs --spec <name[@version]> [--spec ...] [--registry URL] [--timeout SECONDS] [--once] [--json]");
    process.exit(2);
  }
  if (opts.help) {
    console.log("usage: wait-npm-visible.mjs --spec <name[@version]> [--spec ...] [--registry URL] [--timeout SECONDS] [--once] [--json]");
    process.exit(0);
  }
  let specs;
  try {
    specs = opts.specs.map(parseSpec);
  } catch (e) {
    console.error(`[wait-npm-visible] ${e.message}`);
    process.exit(2);
  }
  if (!specs.length) {
    console.error("[wait-npm-visible] at least one --spec is required");
    process.exit(2);
  }

  const log = opts.json ? () => {} : (line) => console.log(line);
  const result = await waitForVisible(specs, {
    registry: opts.registry,
    timeoutSec: opts.timeoutSec,
    once: opts.once,
    log,
  }).catch((e) => ({ ok: false, fatal: true, error: e instanceof Error ? e.message : String(e), results: [] }));

  if (opts.json) {
    console.log(JSON.stringify({
      ok: result.ok,
      fatal: result.fatal === true,
      timedOut: result.timedOut === true,
      elapsedMs: result.elapsedMs ?? 0,
      registry: opts.registry,
      specs: (result.results || []).map((r) => ({
        spec: r.spec?.raw,
        ok: r.ok,
        reason: r.reason || null,
        resolvedVersion: r.resolvedVersion || null,
      })),
    }, null, 2));
  }

  if (result.ok) process.exit(0);
  if (!opts.json) {
    for (const r of result.results || []) {
      if (!r.ok) console.error(`[wait-npm-visible] ✗ ${r.spec.raw}: ${r.reason}`);
    }
    if (result.error) console.error(`[wait-npm-visible] ✗ ${result.error}`);
  }
  process.exit(1);
}
