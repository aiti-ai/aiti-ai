// monaco-prune.mjs — drop files that monaco-editor's min/vs ships but the AMD build never loads.
//
// monaco-editor 0.56 ships two generations of language workers side by side:
//   - vs/assets/<lang>.worker-<hash>.js   what vs/<lang>.worker-<hash>.js loads via require.toUrl
//   - vs/language/<lang>/<lang>.worker.js legacy AMD entry, unreferenced by the 0.56 tree
// A full-tree grep finds no reference to the legacy files, so they are ~7.9 MB of dead
// weight in every materialized copy (npm package, deploy dirs, docker image).
//
// The legacy copy is removed only when the replacement worker it would shadow is present,
// so a future monaco layout change degrades to "keep files" instead of a broken editor.
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const LEGACY_WORKERS = [
  ["language/typescript/ts.worker.js", /^ts\.worker-.*\.js$/],
  ["language/css/css.worker.js", /^css\.worker-.*\.js$/],
  ["language/html/html.worker.js", /^html\.worker-.*\.js$/],
  ["language/json/json.worker.js", /^json\.worker-.*\.js$/],
];

export function pruneMonacoAssets(vsDir) {
  const assetsDir = join(vsDir, "assets");
  const assets = existsSync(assetsDir) ? readdirSync(assetsDir) : [];
  const removed = [];
  for (const [rel, replacement] of LEGACY_WORKERS) {
    const file = join(vsDir, rel);
    if (!existsSync(file)) continue;
    if (!assets.some((name) => replacement.test(name))) continue;
    rmSync(file, { force: true });
    removed.push(rel);
  }
  return removed;
}
