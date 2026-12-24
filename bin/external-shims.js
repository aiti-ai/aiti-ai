// Turbopack external package shims.
//
// `next build --turbopack` externalizes serverExternalPackages as
// `.next/node_modules/<pkg>-<hash>` links that point at the build machine's
// absolute node_modules path. `npm pack` excludes nested node_modules (and
// symlinks), so a packed/installed tarball loses them and `next start` fails
// with "Cannot find module <pkg>-<hash>".
//
// prepack records the link layout in `.next/external-shims.json`
// (scripts/sanitize-npm-package.mjs); this module recreates the links against
// the install's own node_modules before the server starts.

const fs = require("fs");
const path = require("path");

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function ensureExternalShims(nextDir, pkgDir, { platform = process.platform, log = () => {} } = {}) {
  const manifestPath = path.join(nextDir, "external-shims.json");
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    return { linked: 0, skipped: 0 };
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return { linked: 0, skipped: 0 };

  let linked = 0;
  let skipped = 0;
  for (const [relLink, relTarget] of Object.entries(manifest)) {
    if (typeof relLink !== "string" || typeof relTarget !== "string" || !relLink || !relTarget) continue;
    if (!relLink.split(/[\\/]/).every((seg) => seg && seg !== "." && seg !== "..")) continue;
    if (!relTarget.split(/[\\/]/).every((seg) => seg && seg !== "." && seg !== "..")) continue;

    const linkPath = path.join(nextDir, "node_modules", relLink);
    const targetPath = path.join(pkgDir, relTarget);
    if (!fs.existsSync(targetPath)) {
      skipped += 1;
      continue;
    }
    const current = lstatOrNull(linkPath);
    if (current && current.isSymbolicLink()) {
      let resolved = "";
      try {
        resolved = path.resolve(path.dirname(linkPath), fs.readlinkSync(linkPath));
      } catch {
        resolved = "";
      }
      if (resolved && path.resolve(resolved) === path.resolve(targetPath) && fs.existsSync(linkPath)) {
        skipped += 1;
        continue;
      }
      try {
        try { fs.unlinkSync(linkPath); } catch { fs.rmdirSync(linkPath); }
      } catch {
        skipped += 1;
        continue;
      }
    } else if (current) {
      // A real file/directory left from a previous install: leave it alone.
      skipped += 1;
      continue;
    }

    try {
      fs.mkdirSync(path.dirname(linkPath), { recursive: true });
      fs.symlinkSync(targetPath, linkPath, platform === "win32" ? "junction" : "dir");
      linked += 1;
    } catch {
      skipped += 1;
    }
  }
  if (linked > 0) log(`[pi-web] external shims linked (${linked})`);
  return { linked, skipped };
}

module.exports = { ensureExternalShims };
