#!/usr/bin/env node
/**
 * Cold-vs-live history diff (plan §8.2). Run against a dev instance whose
 * extensions root is THIS worktree (see docs in aiti-dev):
 *
 *   PI_WEB_BASE=http://127.0.0.1:30147 node scripts/cold-read-diff.mjs <session-id> [...]
 *
 * For each id: GET the session cold, POST {type:"start"}, GET again with
 * ?fresh=1, then compare message count / roles / text and ext-N entryIds.
 * Exits non-zero on any mismatch. Starting a backend is intentional here —
 * this is an explicit verification tool, not a read path.
 */
const base = (process.env.PI_WEB_BASE || "http://127.0.0.1:30147").replace(/\/$/, "");
const ids = process.argv.slice(2);
if (!ids.length) {
  console.error("usage: node scripts/cold-read-diff.mjs <session-id> [...]");
  process.exit(2);
}

function textOf(m) {
  const c = m?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.filter((b) => b?.type === "text").map((b) => b.text).join("\n");
  return "";
}

async function detail(id, fresh = false) {
  const url = `${base}/api/sessions/${encodeURIComponent(id)}?deferThinking=1&deferMedia=1${fresh ? "&fresh=1" : ""}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${id}: detail ${res.status}`);
  return res.json();
}

let failed = 0;
for (const id of ids) {
  try {
    const cold = await detail(id);
    const before = cold.context?.messages ?? [];
    const start = await fetch(`${base}/api/agent/${encodeURIComponent(id)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "start" }),
    });
    if (!start.ok) throw new Error(`${id}: start ${start.status} ${(await start.text()).slice(0, 200)}`);
    const live = await detail(id, true);
    const after = live.context?.messages ?? [];
    const roles = (xs) => xs.map((m) => m.role).join(",");
    const texts = (xs) => xs.map(textOf).join("\n---\n");
    const problems = [];
    if (before.length !== after.length) problems.push(`count ${before.length} -> ${after.length}`);
    if (roles(before) !== roles(after)) problems.push("roles differ");
    if (texts(before) !== texts(after)) problems.push("text differs");
    const entryIds = cold.context?.entryIds ?? [];
    if (entryIds.length && entryIds[entryIds.length - 1] !== (live.context?.entryIds ?? [])[entryIds.length - 1]) {
      problems.push("ext-N tail differs");
    }
    if (problems.length) {
      failed++;
      console.log(`FAIL ${id}: ${problems.join("; ")}`);
    } else {
      console.log(`OK   ${id}: ${before.length} messages identical`);
    }
  } catch (e) {
    failed++;
    console.error(`ERR  ${id}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
process.exit(failed ? 1 : 0);
