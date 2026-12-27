#!/usr/bin/env node
/**
 * backfill-session-names — stamp sessionName into cmd-logs index lines.
 *
 * The pi-cmd-log plugin records the session display name only since 0.1.2;
 * lines written by older versions lack the field and render as bare session
 * ids in the aiti-cmd-log picker. This tool patches those lines from the
 * session-manager name map (explicit `name`, else a cleaned `firstMessage`
 * slice — the same convention the sidebar uses).
 *
 * Idempotent per line (only lines missing sessionName are touched; torn
 * lines are left as-is). The store directory comes from the viewer API
 * response, so this tool owns no directory resolution of its own.
 *
 * Usage: node tools/backfill-session-names.mjs [apiOrigin]
 *   apiOrigin defaults to http://127.0.0.1:20341 (prod; use the /dev origin
 *   for the dev instance).
 */
import { readFileSync, writeFileSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";

const origin = (process.argv[2] || "http://127.0.0.1:20341").replace(/\/$/, "");
const API = origin + "/api/extensions/aiti-cmd-log";
const SM = origin + "/api/extensions/session-manager/sessions?fmt=2";

const d0 = await (await fetch(API + "/sessions")).json();
if (!d0?.dir) { console.error("cannot resolve the store dir (server error?)"); process.exit(1); }
const IDX = join(d0.dir, "index");

const j = await (await fetch(SM)).json();
const names = new Map();
for (const s of j.sessions || []) {
  if (!s.id) continue;
  const n = (s.name || (s.firstMessage || "").replace(/\s+/g, " ").trim().slice(0, 60));
  if (n) names.set(s.id, n);
}
console.log("name map entries:", names.size);

let filesPatched = 0, linesPatched = 0, filesSkipped = 0;
for (const f of readdirSync(IDX)) {
  if (!f.endsWith(".jsonl")) continue;
  const sid = f.slice(0, -6);
  const name = names.get(sid);
  if (!name) { filesSkipped++; continue; }
  const path = join(IDX, f);
  const lines = readFileSync(path, "utf8").split("\n");
  let changed = 0;
  const out = lines.map((line) => {
    if (!line.trim()) return line;
    try {
      const obj = JSON.parse(line);
      if (obj.sessionName === undefined) { obj.sessionName = name; changed++; return JSON.stringify(obj); }
    } catch { /* torn line: leave as-is */ }
    return line;
  });
  if (changed) {
    writeFileSync(path + ".tmp", out.join("\n"));
    renameSync(path + ".tmp", path);
    filesPatched++; linesPatched += changed;
  } else filesSkipped++;
}
console.log(`backfill done: ${filesPatched} file(s) patched, ${linesPatched} line(s), ${filesSkipped} skipped`);
