/**
 * Lazy archived bucket channel (round 3) regression test.
 *
 * - refreshSessions requests the live-only channel (`archived=0`): sessions apply,
 *   archivedCount updates, archivedLoaded stays false (no archived rows shipped).
 * - refreshArchived requests `archived=1` on demand, caches ETag/304, flips archivedLoaded.
 * - A legacy combined response (carrying `archived`, e.g. an old server ignoring the new
 *   param) still populates both buckets and marks archivedLoaded.
 *
 * Run: node client/tests/archived-lazy.test.mjs (seconds)
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "../../node_modules/esbuild/lib/main.js";

const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = join(here, "..", "src");
const serverRoot = join(here, "..", "..", "server");

const HOST_SHIM_STUB = [
  "export function useState<T>(_v: T) { return [undefined, () => {}] as [T, (v: T) => void]; }",
  "export function useEffect(_f: () => unknown, _d?: unknown[]) { /* noop */ }",
  "export function useSyncExternalStore(_sub: () => () => void, get: () => unknown) { return get(); }",
  "export function apiUrl(p: string) { return \"/dev\" + p; }",
  "export function getExtService<T>(_k: string): T | undefined { return undefined; }",
  "export function t(k: string) { return k; }",
  "export function getLocale() { return \"en\"; }",
].join("\n");
const EXT_FLOAT_STUB = [
  "export function present() { return {} as Record<string, unknown>; }",
  "export function presentState() { return \"closed\" as const; }",
  "export function openFloat() { /* test stub */ }",
  "export function closePanel() { /* test stub */ }",
].join("\n");

function setupIsolation() {
  const dir = mkdtempSync(join(tmpdir(), "sm-archived-lazy-"));
  const sm = join(dir, "sm");
  const clientSrc = join(sm, "client", "src");
  mkdirSync(join(clientSrc, "sidebar"), { recursive: true });
  writeFileSync(join(clientSrc, "store.ts"), readFileSync(join(srcRoot, "store.ts"), "utf8"));
  writeFileSync(join(clientSrc, "float-yield.pure.ts"), readFileSync(join(srcRoot, "float-yield.pure.ts"), "utf8"));
  writeFileSync(join(clientSrc, "running-activity.pure.ts"), readFileSync(join(srcRoot, "running-activity.pure.ts"), "utf8"));
  writeFileSync(join(clientSrc, "host-shim.ts"), HOST_SHIM_STUB);
  writeFileSync(join(clientSrc, "sidebar", "pure.ts"), readFileSync(join(srcRoot, "sidebar", "pure.ts"), "utf8"));
  mkdirSync(join(dir, "node_modules", "@aiti-ai", "ext-shared"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "@aiti-ai", "ext-shared", "package.json"), JSON.stringify({ name: "@aiti-ai/ext-shared", type: "module" }));
  writeFileSync(join(dir, "node_modules", "@aiti-ai", "ext-shared", "ext-float-dock-lite.ts"), EXT_FLOAT_STUB);
  writeFileSync(join(dir, "node_modules", "@aiti-ai", "ext-shared", "ext-float-dock.ts"), EXT_FLOAT_STUB);
  writeFileSync(join(dir, "node_modules", "@aiti-ai", "ext-shared", "dedupe-fetch.ts"), readFileSync(join(here, "..", "..", "..", "_shared", "dedupe-fetch.ts"), "utf8"));
  mkdirSync(join(sm, "server"), { recursive: true });
  writeFileSync(join(sm, "server", "payload.ts"), readFileSync(join(serverRoot, "payload.ts"), "utf8"));
  return dir;
}

const isoDir = setupIsolation();
const bundleOut = join(isoDir, "bundle", "store.mjs");
await build({
  entryPoints: [join(isoDir, "sm", "client", "src", "store.ts")],
  bundle: true, format: "esm", platform: "node",
  outfile: bundleOut, logLevel: "silent",
});

const mod = await import(pathToFileURL(bundleOut).href + "?" + Date.now());
const { store, refreshSessions, refreshArchived } = mod;

const calls = [];
/** Queued responses per URL predicate. */
let responder = () => new Response("{}", { status: 500 });
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  calls.push({ u, headers: init.headers || {} });
  if (u.includes("/api/agent/running")) {
    return new Response(JSON.stringify({ runningSessionIds: [] }), { status: 200 });
  }
  return responder(u, init);
};

const liveRow = { id: "live-1", cwd: "/c", modified: "2026-12-01T00:00:00Z", messageCount: 1, firstMessage: "hi", lastMessage: "yo" };
const archRow = { id: "arch-1", cwd: "/c", modified: "2026-11-01T00:00:00Z", messageCount: 2, firstMessage: "old", lastMessage: "bye", archived: true };

test("refreshSessions uses archived=0 and does not mark the archived bucket loaded", async () => {
  responder = () => new Response(JSON.stringify({
    sessions: [liveRow], rev: "rev-live-1", archivedCount: 3, archiveAgents: ["claude"],
  }), { status: 200, headers: { etag: '"rev-live-1"' } });
  await refreshSessions({ force: true, refresh: true });
  const feed = calls.filter((c) => c.u.includes("/session-manager/sessions"));
  assert.equal(feed.length, 1);
  assert.ok(feed[0].u.includes("archived=0"), "full channel requests the live-only variant");
  assert.deepEqual(store.sessions.map((r) => r.id), ["live-1"]);
  assert.equal(store.archivedLoaded, false, "live-only response does not load archived rows");
  assert.equal(store.archived.length, 0);
  assert.equal(store.archivedCount, 3, "server-reported count is tracked before rows load");
});

test("refreshArchived loads the archive channel on demand and reuses the ETag via 304", async () => {
  responder = () => new Response(JSON.stringify({ archived: [archRow], rev: "rev-arch-1" }), {
    status: 200, headers: { etag: '"rev-arch-1"' },
  });
  await refreshArchived();
  let feed = calls.filter((c) => c.u.includes("archived=1"));
  assert.equal(feed.length, 1, "archive channel hit");
  assert.equal(store.archivedLoaded, true);
  assert.deepEqual(store.archived.map((r) => r.id), ["arch-1"]);
  assert.equal(store.archivedCount, 1);

  responder = () => new Response(null, { status: 304, headers: { etag: '"rev-arch-1"' } });
  await refreshArchived();
  feed = calls.filter((c) => c.u.includes("archived=1"));
  assert.equal(feed.length, 2);
  assert.equal(feed[1].headers["if-none-match"], '"rev-arch-1"', "second load sends If-None-Match");
  assert.deepEqual(store.archived.map((r) => r.id), ["arch-1"], "304 keeps the loaded rows");
});

test("legacy combined response (old server) still applies both buckets and marks archived loaded", async () => {
  store.archivedLoaded = false;
  store.archived = [];
  const legacyArch = { ...archRow, id: "arch-legacy" };
  responder = () => new Response(JSON.stringify({
    sessions: [liveRow], archived: [legacyArch], rev: "rev-both-2",
  }), { status: 200, headers: { etag: '"rev-both-2"' } });
  await refreshSessions({ force: true, refresh: true });
  assert.deepEqual(store.sessions.map((r) => r.id), ["live-1"]);
  assert.equal(store.archivedLoaded, true, "legacy payload carried the bucket → loaded");
  assert.deepEqual(store.archived.map((r) => r.id), ["arch-legacy"]);
  assert.equal(store.archivedCount, 1);
});
