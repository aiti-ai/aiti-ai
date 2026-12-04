#!/usr/bin/env node
// gitee-prune-releases.mjs — keep the Gitee mirror at the two-release shape:
// {stable (the promoted tag), newest release (= the current next)}; delete anything
// older. Gitee has no latest marker — its /releases/latest endpoint is chronological,
// so the mirror's shape is the only way to keep fallback downloads pointing at either
// the verified stable or the explicitly-current next.
//
// The gitee arm of promote-release.yml (run after npm/docker/github promotion).
// The token comes from AITI_GITEE_TOKEN (never hardcoded).
//
// Usage:
//   node scripts/gitee-prune-releases.mjs --tag v0.19.0-aiti.2 [--dry-run]
//        [--repo aiti-ai/aiti-ai]
import { execFileSync } from "node:child_process";

function usage(code = 0) {
  console.log(`gitee-prune-releases — keep the Gitee mirror at {stable, newest next}

Usage:
  node scripts/gitee-prune-releases.mjs --tag v0.19.0-aiti.2 [--dry-run] [--repo aiti-ai/aiti-ai]

Options:
  --tag <vX.Y.Z...>   the promoted stable tag (required)
  --dry-run           list the keep/delete plan, delete nothing
  --repo <owner/repo> Gitee repo (default aiti-ai/aiti-ai; env AITI_GITEE_REPO)
  -h, --help          this help`);
  process.exit(code);
}

const args = process.argv.slice(2);
if (args.includes("-h") || args.includes("--help")) usage(0);
const opt = (f) => {
  const i = args.indexOf(f);
  return i >= 0 ? args[i + 1] : null;
};
const has = (f) => args.includes(f);
const KNOWN = new Set(["--tag", "--dry-run", "--repo", "-h", "--help"]);
const unknown = args.filter((a, i) => a.startsWith("--") && !KNOWN.has(a) && args[i - 1] !== "--repo");
if (unknown.length) {
  console.error(`[gitee-prune] unknown flag(s): ${unknown.join(" ")} — see --help`);
  process.exit(1);
}
const TAG = opt("--tag");
const DRY = has("--dry-run");
const REPO = opt("--repo") || process.env.AITI_GITEE_REPO || "aiti-ai/aiti-ai";
if (!TAG || !/^v\d/.test(TAG)) {
  console.error("[gitee-prune] --tag <vX.Y.Z...> is required — see --help");
  process.exit(1);
}
const API_BASE = (process.env.AITI_GITEE_API_BASE || "https://gitee.com/api/v5").replace(/\/$/, ""); // overridable for sandbox tests
const TOKEN = process.env.AITI_GITEE_TOKEN;
if (!TOKEN) {
  console.error("[gitee-prune] AITI_GITEE_TOKEN is not set — cannot call the Gitee API");
  process.exit(1);
}

const api = (path, method = "GET") => {
  const sep = path.includes("?") ? "&" : "?";
  const url = `${API_BASE}${path}${sep}access_token=${encodeURIComponent(TOKEN)}`;
  const res = execFileSync("curl", ["-sS", "--max-time", "30", "-X", method, "-w", "\n%{http_code}", url], {
    encoding: "utf8", timeout: 45_000, maxBuffer: 64 * 1024 * 1024,
  });
  const nl = res.lastIndexOf("\n");
  const status = Number(res.slice(nl + 1).trim()) || 0;
  const body = res.slice(0, nl);
  // 2xx wins even with an empty body (DELETE returns 204 No Content)
  if (status >= 200 && status < 300) return { status, body };
  throw new Error(`Gitee API ${method} ${path} → HTTP ${status}: ${body.slice(0, 200) || "(empty)"}`);
};

const { body } = api(`/repos/${REPO}/releases?per_page=100`);
const releases = JSON.parse(body || "[]");
if (!Array.isArray(releases)) throw new Error(`Gitee releases list malformed: ${body.slice(0, 200)}`);

const newest = [...releases].sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""))[0];
const stable = releases.find((r) => r.tag_name === TAG);
const keepIds = new Set();
if (stable) keepIds.add(stable.id);
if (newest) keepIds.add(newest.id);

console.log(`[gitee-prune] repo=${REPO} stable=${TAG} releases=${releases.length}${DRY ? " [dry-run]" : ""}`);
console.log(`[gitee-prune] keep: ${stable ? `${TAG} (stable)` : `${TAG} (missing on Gitee — did the release mirror run?)`}${newest ? ` + ${newest.tag_name} (newest)` : ""}`);
const doomed = releases.filter((r) => !keepIds.has(r.id));
for (const r of doomed) console.log(`  ✗ delete: ${r.tag_name} (id=${r.id}, created ${r.created_at || "?"})`);

if (doomed.length === 0) {
  console.log("[gitee-prune] nothing to delete — shape already {stable, newest next}");
  process.exit(0);
}
if (DRY) {
  console.log(`[gitee-prune] dry-run — ${doomed.length} release(s) would be deleted`);
  process.exit(0);
}

let failed = 0;
for (const r of doomed) {
  try {
    const { status } = api(`/repos/${REPO}/releases/${r.id}`, "DELETE");
    console.log(`[gitee-prune] deleted ${r.tag_name} (id=${r.id}, HTTP ${status})`);
  } catch (e) {
    failed++;
    console.error(`[gitee-prune] ✗ delete ${r.tag_name} failed: ${e.message}`);
  }
}
if (failed > 0) {
  console.error(`[gitee-prune] ${failed} deletion(s) failed — re-run the job (idempotent)`);
  process.exit(1);
}
console.log(`[gitee-prune] done: kept ${[TAG, newest?.tag_name].filter(Boolean).join(", ")}`);
