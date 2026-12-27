/**
 * Cross-process CLI claim for one project directory.
 *
 * pi-web and the CLI run in separate processes, so the in-memory jobs map cannot
 * prevent both from recording the same project. This file is intentionally
 * CLI-scoped: the server does not auto-create locks (existing projects stay
 * unmarked), while CLI runs fail fast on a live claim.
 */
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const LOCK = ".aiti-video-studio.lock";

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export function acquireProjectLock(projectDir, owner = "cli") {
  const file = join(projectDir, LOCK);
  const token = randomUUID();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, JSON.stringify({ pid: process.pid, owner, token, startedAt: Date.now() }), { encoding: "utf8", flag: "wx" });
      return {
        ok: true,
        release() {
          try {
            const cur = JSON.parse(readFileSync(file, "utf8"));
            if (cur?.token === token) unlinkSync(file);
          } catch { /* stale or already removed */ }
        },
      };
    } catch (e) {
      if (e?.code !== "EEXIST") return { ok: false, error: String(e?.message || e) };
      try {
        const cur = JSON.parse(readFileSync(file, "utf8"));
        if (alive(Number(cur?.pid))) return { ok: false, error: `project is already claimed by ${cur?.owner || "another process"} (pid ${cur?.pid})` };
      } catch { /* malformed/stale */ }
      try { unlinkSync(file); } catch { /* raced */ }
    }
  }
  return { ok: false, error: "could not acquire project lock" };
}
