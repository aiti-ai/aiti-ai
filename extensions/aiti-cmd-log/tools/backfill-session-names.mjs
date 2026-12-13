import { readFileSync, writeFileSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";

import { agentDir } from "@aiti-ai/ext-shared/paths";

// Same resolution as the viewer: PI_CMD_LOG_DIR wins, else <agentDir>/cmd-logs.
const IDX = join(process.env.PI_CMD_LOG_DIR?.trim() || join(agentDir(), "cmd-logs"), "index");
const API = "http://127.0.0.1:30142/dev/api/extensions/session-manager/sessions?fmt=2";

const j = await (await fetch(API)).json();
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
