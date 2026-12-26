// A1 redact scan for the main-package tarball (see .github/workflows/publish.yml).
// Scans every file `npm pack` would include against the PRIV scan patterns
// (internal domains / RFC1918 hosts / usernames / private repo names) from
// AITI_RELEASE_REDACT. Exits 1 on any hit. Requires devDeps? No — uses the
// repo's own npm environment; --ignore-scripts avoids the prepack sanitize
// hook whose stdout would corrupt the --json output.
import fs from "node:fs";
import { execSync } from "node:child_process";

// AITI_RELEASE_REDACT may be either the inline secret JSON (as publish.yml passes it)
// or a path to the rules file — accept both, then fall back to the local file.
const priv = (() => {
  const raw = process.env.AITI_RELEASE_REDACT;
  if (raw?.trimStart().startsWith("{")) {
    try { return JSON.parse(raw); } catch { /* malformed inline JSON → fall through to the file */ }
  }
  try {
    return JSON.parse(fs.readFileSync(raw || process.env.HOME + "/.aiti/release-redact.json", "utf8"));
  } catch {
    return null;
  }
})();
if (!priv || !Array.isArray(priv.scan)) {
  console.error("AITI_RELEASE_REDACT.scan missing (or local config absent)");
  process.exit(1);
}
function globToRegExp(glob) {
  const src = String(glob).replace(/\\/g, "/").replace(/^\.\//, "");
  let out = "";
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "*") {
      if (src[i + 1] === "*") {
        i++;
        if (src[i + 1] === "/") { i++; out += "(?:.*/)?"; } else out += ".*";
      } else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else out += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}
const rules = priv.scan.map((r) => ({
  re: new RegExp(r.pattern, r.flags || "g"),
  label: r.label || "",
  allow: (Array.isArray(r.allow) ? r.allow : []).filter((g) => typeof g === "string" && g.trim()).map((g) => globToRegExp(g.trim())),
}));
const listing = JSON.parse(
  execSync("npm pack --dry-run --json --ignore-scripts", { windowsHide: true, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }),
);
const files = (listing[0] && listing[0].files || []).map((f) => f.path);
let hits = 0;
for (const rel of files) {
  let text;
  try {
    text = fs.readFileSync(rel, "utf8");
  } catch {
    continue;
  }
  const relPosix = String(rel).replace(/\\/g, "/").replace(/^\.\//, "");
  for (const rule of rules) {
    if (rule.allow.some((allowRe) => allowRe.test(relPosix))) continue;
    const re = new RegExp(rule.re.source, [...new Set(`${rule.re.flags}gm`)].join(""));
    let m;
    while ((m = re.exec(text))) {
      const line = text.slice(0, m.index).split("\n").length;
      console.log(`HIT ${rel}:${line} ${rule.label}`);
      hits++;
      if (hits > 20) process.exit(1);
    }
  }
}
if (hits) process.exit(1);
console.log(`A1 redact scan: ${files.length} files clean`);
