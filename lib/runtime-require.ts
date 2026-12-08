/**
 * Real `require()` for files that live outside the Next bundle graph.
 *
 * The bundler rewrites `createRequire(...)` — both the import and the call — into
 * stubs (an empty module that throws MODULE_NOT_FOUND, or `void 0`), so any route
 * that loads a CJS file from the install directory (`bin/*.js`) breaks in the
 * built server while still working under `next dev`/jiti:
 *   - POST /api/extensions/reconcile-deps → "Cannot find module ...bin/bundled-extensions-reconcile.js"
 *   - GET  /api/app-update                → install kind always "other" (silent)
 * `process.getBuiltinModule` is a plain property lookup, so the bundler leaves it
 * alone and the real `module.createRequire` comes back.
 *
 * Requires Node.js 22.19+ — the same floor as bin/node-version.js.
 */
import { createRequire } from "node:module";

export type RuntimeRequire = (id: string) => unknown;

/**
 * @param anchor File path (or file URL) that relative `require()` ids resolve
 *   against. Absolute ids do not care; defaults to the node binary.
 */
export function getRuntimeRequire(anchor: string = process.execPath): RuntimeRequire {
  const builtin = typeof process.getBuiltinModule === "function" ? process.getBuiltinModule("module") : undefined;
  if (builtin) return builtin.createRequire(anchor) as RuntimeRequire;
  // Un-bundled runtimes (plain node, jiti) never see the stub, so the direct call
  // is the honest fallback there.
  if (typeof createRequire === "function") return createRequire(anchor) as RuntimeRequire;
  throw new Error("pi-web requires Node.js 22.19+ — process.getBuiltinModule is unavailable");
}
