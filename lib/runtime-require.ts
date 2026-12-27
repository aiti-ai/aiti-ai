/**
 * Real `require()` for files that live outside the Next bundle graph.
 *
 * The bundler rewrites `createRequire(...)` — both the import and the call — into
 * stubs (an empty module that throws MODULE_NOT_FOUND, or `void 0`), so any bundled
 * module that loads a CJS file from the install directory (`bin/*.js`) breaks in the
 * built server while still working under `next dev`/jiti:
 *   - POST /api/extensions/reconcile-deps → "Cannot find module ...bin/bundled-extensions-reconcile.js"
 *   - GET  /api/app-update                → install kind always "other" (silent)
 *   - lib/pi-runtime.ts                   → host-graph pi version always falls through
 * `process.getBuiltinModule` is a plain property lookup, so the bundler leaves it
 * alone and the real `module.createRequire` comes back.
 *
 * Requires Node.js 22.19+ — the same floor as bin/node-version.js. The guard is a
 * negated check on purpose: a bundler folds an unreachable `throw` away, and a
 * silent `undefined` return would surface as "x is not a function" at the call
 * site instead of naming the real problem.
 */
export interface RuntimeRequire {
  (id: string): unknown;
  resolve: {
    (id: string, options?: { paths?: string[] }): string;
    /** the node_modules directories Node would search for `id` — no exports enforcement */
    paths(id: string): string[] | null;
  };
}

/**
 * @param anchor File path (or file URL) that relative `require()` ids resolve
 *   against. Absolute ids do not care; defaults to the node binary.
 *
 *   Do not pass `import.meta.url` from bundled code: the build inlines it to the
 *   compiling machine's path, so package ids would resolve from a directory the
 *   user's install does not have. Pass a path that exists at runtime
 *   (`join(pkgDir, "package.json")`, `process.execPath`).
 */
interface RuntimeModule {
  createRequire: (anchor: string) => RuntimeRequire;
}

/** The real `module` builtin, or a named floor error (never a silent undefined). */
function runtimeModule(): RuntimeModule {
  const builtin = typeof process.getBuiltinModule === "function" ? process.getBuiltinModule("module") : undefined;
  if (!builtin?.createRequire) {
    throw new Error("pi-web requires Node.js 22.19+ — process.getBuiltinModule(\"module\") is unavailable");
  }
  return builtin as unknown as RuntimeModule;
}

/**
 * `module.createRequire` itself, through the same seam: for libraries that take
 * the factory instead of a ready-made require (jiti's internal entry anchors a
 * require per module). A bare `createRequire` reference is just as dangerous as
 * a call when bundled: the bundler drops the import binding and the built
 * server dies with "createRequire is not defined" (first hit on Bun-only code
 * paths, where every extension load fails).
 */
export function getRuntimeCreateRequire(): (anchor: string) => RuntimeRequire {
  const builtin = runtimeModule();
  return (anchor) => builtin.createRequire(anchor);
}

export function getRuntimeRequire(anchor: string = process.execPath): RuntimeRequire {
  return runtimeModule().createRequire(anchor);
}
