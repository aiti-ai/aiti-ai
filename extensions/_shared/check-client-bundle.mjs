/**
 * check-client-bundle.mjs · post-deploy verification that every deployed web-extension
 * tree holds the client bundle its entry declares.
 *
 * Why this exists: per-extension deploy scripts are uneven. One copied `dist/` only
 * "if exists" and shipped a half extension - server up, client file missing, the UI
 * silently falling back to the built-in one while the deploy printed "done". The host
 * only notices at load time (registry.ts "client file missing"); scripts/deploy-all.mjs
 * calls this after the run so a broken deploy fails loudly instead.
 *
 * Static scan, no module execution: the entry file is read as text and
 * `client: "<path>"` literals are collected. A `client:` value that cannot be resolved
 * statically (template expression, or an identifier the same file assigns a string) is
 * reported as `dynamic`, never treated as missing. A tree an extension was not deployed
 * to is skipped - dev-only and prod-only deploy scripts are legitimate.
 *
 * Client paths are resolved against the ENTRY's directory, matching the host
 * (`registry.ts`: `join(dir, ext.client)` where `dir = dirname(entry)`). A package may
 * declare several extensions whose entries live in subdirectories (e.g. demo +
 * demo-lazy with `lazy/index.ts`); resolving against the package root would falsely
 * report their bundles missing.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { devExtensionsRepo, prodExtensionsRepo } from "./deploy-target.mjs";

/** `client: "dist/x.mjs"` (single, double or backtick quotes on one line). */
const CLIENT_LITERAL_RE = /\bclient:\s*(["'`])([^"'`\n]+)\1/g;
/** `client: identifier,` on its own line - a declaration the static scan cannot resolve. */
const CLIENT_DYNAMIC_RE = /^\s*client:\s*([A-Za-z_$][\w$]*)\s*,?\s*$/gm;

/**
 * Check one deployed extension directory (the self-check a deploy script runs
 * after copying dist/).
 *
 * @param {string} dir deployed extension directory
 * @returns {{ checked: { root: string, id: string, clients: string[] }[],
 *             missing: { root: string, id: string, path: string }[],
 *             dynamic: { root: string, id: string, value: string }[] }}
 */
export function checkExtensionDir(dir) {
  const abs = resolve(dir);
  const res = scanExtensionDir(dirname(abs), basename(abs));
  return res;
}

/** Scan `<root>/<id>`: every extension entry in its package.json and its declared clients. */
function scanExtensionDir(root, id) {
  const checked = [];
  const missing = [];
  const dynamic = [];
  const extDir = join(root, id);
  if (!existsSync(extDir)) return { checked, missing, dynamic }; // not deployed to this tree
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(join(extDir, "package.json"), "utf8"));
  } catch {
    return { checked, missing, dynamic }; // no manifest: not this check's job to diagnose
  }
  const entries = Array.isArray(pkg?.piWeb?.extensions) ? pkg.piWeb.extensions : [];
  for (const declared of entries) {
    const extId = String(declared?.id || id);
    const entryRel = typeof declared?.entry === "string" && declared.entry ? declared.entry : "./index.ts";
    let text;
    const entryFile = resolve(extDir, entryRel);
    try {
      text = readFileSync(entryFile, "utf8");
    } catch {
      continue; // entry itself missing - a different failure, reported by the deploy
    }
    const entryDir = dirname(entryFile);
    const clients = [];
    for (const m of text.matchAll(CLIENT_LITERAL_RE)) {
      const value = m[2].trim();
      // A template expression is not a static path: report, never guess.
      if (!value || value.includes("${")) {
        dynamic.push({ root, id: extId, value: m[2] });
        continue;
      }
      clients.push(value);
    }
    for (const m of text.matchAll(CLIENT_DYNAMIC_RE)) {
      const ident = m[1];
      // Only a client-looking identifier: one this file assigns a string literal. A bare
      // `client: sharedClient` in unrelated code (RPC args, types) is not a bundle declaration.
      const assigned = new RegExp(`(?:const|let|var)\\s+${ident.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=\\s*["'\`]`).test(text);
      if (assigned) dynamic.push({ root, id: extId, value: ident });
    }
    checked.push({ root, id: extId, clients });
    for (const rel of clients) {
      if (!existsSync(join(entryDir, rel.replace(/\\/g, "/")))) missing.push({ root, id: extId, path: rel });
    }
  }
  return { checked, missing, dynamic };
}

/**
 * Check the declared client bundle of every deployed extension tree.
 *
 * @param {object} [opts]
 * @param {string[]} [opts.ids] extension ids; omitted = every directory under the roots
 * @param {string[]} [opts.roots] deployed extension repos (default: dev + prod)
 * @param {string} [opts.home] home override (tests)
 * @param {NodeJS.ProcessEnv} [opts.env] env override (PI_WEB_EXTENSIONS_DIR / PI_WEB_DEV_DIR)
 * @returns {{ checked: { root: string, id: string, clients: string[] }[],
 *             missing: { root: string, id: string, path: string }[],
 *             dynamic: { root: string, id: string, value: string }[] }}
 */
export function scanDeployedTrees({ ids, roots, home, env } = {}) {
  const treeRoots = Array.isArray(roots)
    ? roots
    : [devExtensionsRepo(env, home), prodExtensionsRepo(env, home)];
  const checked = [];
  const missing = [];
  const dynamic = [];
  for (const root of treeRoots) {
    let wanted;
    if (Array.isArray(ids)) wanted = ids;
    else {
      // No explicit ids: scan every deployed extension. A caller that forgets the
      // list must not get a silent "nothing to check" green.
      try {
        wanted = readdirSync(root).filter((name) => {
          try { return statSync(join(root, name)).isDirectory(); } catch { return false; }
        });
      } catch {
        wanted = []; // the root itself does not exist on this machine
      }
    }
    for (const id of wanted) {
      if (!id) continue;
      const res = scanExtensionDir(root, id);
      checked.push(...res.checked);
      missing.push(...res.missing);
      dynamic.push(...res.dynamic);
    }
  }
  return { checked, missing, dynamic };
}
