/**
 * `module.findPackageJSON()` for runtimes that do not implement it.
 *
 * Bun has no such export: `import { findPackageJSON } from "node:module"`
 * throws there, and a bundled `(0, x.findPackageJSON)(...)` only turns into
 * `undefined`, so the built server — which may run on Bun — failed per session
 * with "(0, g.findPackageJSON) is not a function" and lost both MCP support and
 * the built-in llama.cpp provider.
 *
 * Node keeps using the native call (reached through `process.getBuiltinModule`,
 * so the bundler cannot rewrite it); every other runtime resolves
 * `<specifier>/package.json` and then walks `node_modules` upward from `base`,
 * which is what the native call does for the specifiers we pass.
 *
 * `base` is a file path or `file:` URL of the file the specifier would be
 * imported from — the same argument the native function takes.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { getRuntimeRequire } from "./runtime-require.ts";

type FindPackageJSON = (specifier: string, base?: string | URL) => string | undefined;

function nativeFindPackageJSON(): FindPackageJSON | undefined {
  const builtin = typeof process.getBuiltinModule === "function"
    ? process.getBuiltinModule("module") as unknown as { findPackageJSON?: FindPackageJSON } | undefined
    : undefined;
  return typeof builtin?.findPackageJSON === "function" ? builtin.findPackageJSON.bind(builtin) : undefined;
}

/** A plain path for `getRuntimeRequire`/`dirname`: accepts paths and `file:` URLs. */
function anchorPath(base: string | URL): string {
  if (typeof base !== "string") return fileURLToPath(base);
  return base.startsWith("file:") ? fileURLToPath(base) : base;
}

/**
 * The fallback chain on its own (no native call first). Exported so tests can
 * exercise it on Node, where the native call would mask a broken fallback.
 */
export function resolvePackageJsonPath(specifier: string, base: string | URL): string | undefined {
  const anchor = anchorPath(base);
  try {
    // Bun ignores export maps for this lookup; Node would refuse (the SDK does
    // not export "./package.json"), which is fine because Node has the native call.
    return getRuntimeRequire(anchor).resolve(`${specifier}/package.json`);
  } catch {
    // No bundler require available, or the package is not on the require path.
  }
  let dir = dirname(anchor);
  for (;;) {
    const candidate = join(dir, "node_modules", specifier, "package.json");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** Path of the `package.json` that owns `specifier`, resolved from `base`. */
export function findPackageJsonPath(specifier: string, base: string | URL): string | undefined {
  const native = nativeFindPackageJSON();
  if (native) {
    try {
      const found = native(specifier, base);
      if (found) return found;
    } catch {
      // Unresolvable from `base`: the fallbacks report the same nothing.
    }
  }
  return resolvePackageJsonPath(specifier, base);
}