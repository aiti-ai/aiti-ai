/**
 * Extension loader — scans the extensions root and loads each extension entry
 * with jiti (TypeScript transpilation, same mechanism the pi TUI uses).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { dirname, join, resolve } from "path";
import { pathToFileURL } from "url";
import { createJiti as createJitiPublic } from "jiti";
import { findPackageJsonPath } from "../package-json-path.ts";
import { getRuntimeCreateRequire, getRuntimeRequire } from "../runtime-require.ts";
import { jitiCacheDir, webRoot } from "./data-dir.ts";
import type { PiWebExtension } from "./types.ts";

// Host SDK alias: deployed extensions usually ship without node_modules (e.g.
// ~/.pi/web/extensions/*), so the bare specifier @earendil-works/pi-coding-agent is
// provided by the host's node_modules — depend on the host rather than external
// links. Same version and same instance as the app's own dependency (package.json
// dependencies pin 0.85.x).
// Turbopack statically drops import.meta.dirname in some Next 16 server
// chunks (compiles to undefined in published builds), so the SDK location
// cannot be derived from the loader file's URL alone. Walk up from cwd
// instead: repo/dev layouts run with cwd = project root (node_modules one
// level up), while npm installs spawn next with cwd =
// <installRoot>/node_modules/@aiti-ai/pi-web (bin/pi-web.js sets cwd: pkgDir),
// so the SDK sits three levels up. A fixed depth guesses wrong for exactly
// one of the two layouts; the walk-up covers both plus any future one.
function findHostSdkDir(): string {
  const starts: string[] = [];
  if (import.meta.dirname) starts.push(join(import.meta.dirname, "..", ".."));
  starts.push(process.cwd());
  for (const start of starts) {
    let dir = resolve(start);
    for (let depth = 0; depth < 8; depth++) {
      const candidate = join(dir, "node_modules", "@earendil-works", "pi-coding-agent");
      if (existsSync(join(candidate, "package.json"))) return candidate;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  // Nothing found — keep the legacy flat-layout guess so downstream
  // existsSync() checks degrade the same way as before.
  return resolve(process.cwd(), "node_modules", "@earendil-works", "pi-coding-agent");
}

const hostSdkDir = findHostSdkDir();

const HOST_SDK_ID = "@earendil-works/pi-coding-agent";

// Host SDK module object (lazy singleton native import): injected directly into
// each jiti instance via virtualModules — extensions and the host get a
// structurally identical SDK instance (SDK-internal singletons/global registries
// don't split), no longer relying on the serverExternalPackages coincidence of
// "same URL hits the ESM cache" (a duplicated SDK on disk / changed bundling
// strategy could fork the alias dir into a second instance). In the resolution
// chain virtualModules come before alias: the bare ID hits the direct injection
// exactly; subpaths (.../client) fall back to alias prefix resolution.
// No SDK on the host or native import failure → null → plain alias branch (same
// behavior as before).
let hostSdkModulePromise: Promise<Record<string, unknown> | null> | null = null;

function hostSdkModule(): Promise<Record<string, unknown> | null> | null {
  const entry = join(hostSdkDir, "dist", "index.js");
  if (!existsSync(entry)) return null;
  // webpackIgnore/turbopackIgnore: bundlers statically analyze dynamic
  // import(expressions) as part of the module graph; under Turbopack this fails
  // outright with "expression is too dynamic", so the native import never runs
  // (a pure Node harness can't reproduce it — Next compilation differences).
  // With the magic comments the bundler lets it through and the runtime native
  // import hits the host ESM cache by URL (serverExternalPackages: same URL,
  // same instance).
  hostSdkModulePromise ??= import(/* webpackIgnore: true */ /* turbopackIgnore: true */ pathToFileURL(entry).href).catch((e: unknown) => {
    console.error("[ext] host SDK virtualModules injection failed, falling back to alias resolution:", e instanceof Error ? e.message : e);
    hostSdkModulePromise = null;
    return null;
  });
  return hostSdkModulePromise;
}

const ENTRY_NAMES = ["index.ts", "index.mjs", "index.js", "index.cjs"];

/* ── Bun reload channel ──
 *
 * jiti ≥2.6 enables `tryNative` when Bun is detected: modules go through the
 * runtime's native ESM import first, jiti's own transpile pipeline only runs as a
 * fallback. Node's ESM cache is per-import-call-site enough for `moduleCache:false`
 * to matter, but Bun's native ESM cache is keyed by URL and cannot be evicted
 * in-process — a rewritten extension file keeps resolving to the boot-time module,
 * so POST /api/extensions/reload returned 200 while every server-side module stayed
 * stale (only a process restart picked up changes).
 *
 * Bun ≥1.4 ships `Bun.ModuleGraph`, whose module cache is scoped to the graph
 * instance: a fresh graph re-evaluates the same URLs from disk. jiti accepts an
 * override for its native import only through its internal third argument (the
 * public options object ignores `nativeImport`), so on Bun we construct jiti via
 * the internal entry and hand it a per-load graph. Everything else (fsCache,
 * virtualModules, alias, interop) passes through unchanged; on Node — or any Bun
 * without ModuleGraph — the public createJiti path is kept byte-for-byte.
 */

interface JitiLike {
  import(id: string): Promise<unknown>;
}

/** Internal jiti entry shape (dist/jiti.cjs default export). */
interface JitiInternalFactory {
  (
    id: string,
    opts: Record<string, unknown>,
    internal: { onError: (e: unknown) => void; nativeImport: (id: string) => Promise<unknown>; createRequire: (anchor: string) => unknown },
  ): JitiLike;
}

let jitiInternalFactory: JitiInternalFactory | null | undefined;
let jitiPkgJsonPath: string | null | undefined;

/** Resolve jiti's package.json path (cache; null when unavailable). */
function jitiPackageJson(): string | null {
  if (jitiPkgJsonPath === undefined) {
    try {
      jitiPkgJsonPath = findPackageJsonPath("jiti/package.json", import.meta.url) ?? null;
    } catch {
      jitiPkgJsonPath = null;
    }
  }
  return jitiPkgJsonPath;
}

/** Lazily resolve jiti's internal factory (the same module the public wrapper wraps).
 * `jiti/dist/jiti.cjs` is not in the package exports map — build the real path from the
 * resolved package.json and require it directly. */
function jitiInternal(): JitiInternalFactory | null {
  if (jitiInternalFactory === undefined) {
    try {
      // app/ and lib/ are bundled: a raw createRequire there is a stub that throws
      // MODULE_NOT_FOUND in the built server — go through the runtime-require seam.
      // jiti/dist/jiti.cjs is outside the exports map, so resolve via the package.json
      // path helper (handles both runtimes' export-map quirks) and require the file.
      const pkgJsonPath = jitiPackageJson();
      if (!pkgJsonPath) throw new Error("jiti package.json not found");
      const path = join(dirname(pkgJsonPath), "dist", "jiti.cjs");
      const req = getRuntimeRequire(pkgJsonPath);
      const mod = req(path) as JitiInternalFactory | { default?: JitiInternalFactory };
      jitiInternalFactory = (typeof mod === "function" ? mod : (mod as { default?: JitiInternalFactory }).default) ?? null;
    } catch {
      jitiInternalFactory = null; // unexpected packaging change — stay on the public path
    }
  }
  return jitiInternalFactory;
}

/**
 * jiti's babel transform, which the public wrapper injects as `opts.transform`.
 * The internal entry does NOT inject it: when a native import fails (e.g. a
 * deployed extension importing the host SDK by bare id, resolvable only through
 * jiti's virtualModules/alias) jiti falls back to its transpile pipeline and
 * crashes with "e.opts.transform is not a function" unless we provide it. The
 * public wrapper lazy-requires dist/babel.cjs for exactly this reason (it is a
 * ~1.5MB module), so mirror that: resolve the path here, require on first use.
 */
let jitiBabelTransform: ((...args: unknown[]) => unknown) | null | undefined;

function jitiTransformPath(): string | null {
  const pkgJsonPath = jitiPackageJson();
  if (!pkgJsonPath) return null;
  const path = join(dirname(pkgJsonPath), "dist", "babel.cjs");
  return existsSync(path) ? path : null;
}

function lazyJitiTransform(...args: unknown[]): unknown {
  if (jitiBabelTransform === undefined) {
    try {
      const path = jitiTransformPath();
      const pkgJsonPath = jitiPackageJson();
      if (!path || !pkgJsonPath) throw new Error("jiti babel transform not found");
      const req = getRuntimeRequire(pkgJsonPath);
      const mod = req(path) as ((...a: unknown[]) => unknown) | { default?: (...a: unknown[]) => unknown };
      jitiBabelTransform = (typeof mod === "function" ? mod : mod?.default) ?? null;
    } catch {
      jitiBabelTransform = null;
    }
  }
  if (!jitiBabelTransform) throw new Error("jiti babel transform unavailable");
  return jitiBabelTransform(...args);
}

/**
 * Register the host SDK as a Bun virtual module so native imports resolve it.
 * Bun's runtime plugin `onResolve` does not fire for bare specifiers
 * (oven-sh/bun#44603 / #40579), but `builder.module(specifier, () => ({ exports,
 * loader: "object" }))` does: the extension's `import ... from
 * "@earendil-works/pi-coding-agent"` then hits Bun's native path instead of
 * falling back to jiti transpilation, while the named exports stay the exact
 * same objects as the host's (no second SDK instance). Subpath imports are not
 * covered by an exact-specifier module registration; those still take jiti's
 * alias path. Process-global and registered once.
 */
let sdkModulePluginRegistered = false;

function registerSdkModulePlugin(sdk: Record<string, unknown>): void {
  if (sdkModulePluginRegistered) return;
  const bunPlugin = (globalThis as { Bun?: { plugin?: (plugin: unknown) => void } }).Bun?.plugin;
  if (typeof bunPlugin !== "function") return;
  try {
    bunPlugin({
      name: "pi-web-host-sdk",
      setup(build: { module: (specifier: string, callback: () => unknown) => void }) {
        build.module(HOST_SDK_ID, () => ({ exports: sdk, loader: "object" }));
      },
    });
    sdkModulePluginRegistered = true;
  } catch (e) {
    console.error("[ext] host SDK virtual module registration failed, native import stays unavailable:", e instanceof Error ? e.message : e);
  }
}

/** Create the jiti instance for one extension load. See the Bun block comment above. */
function createExtensionJiti(entry: string, opts: Record<string, unknown>): JitiLike {
  const bunGlobal = (globalThis as { Bun?: { ModuleGraph?: new () => { import(id: string): Promise<unknown> } } }).Bun;
  if (bunGlobal?.ModuleGraph) {
    const internal = jitiInternal();
    if (internal) {
      const graph = new bunGlobal.ModuleGraph(); // per-load: fresh graphs re-evaluate every URL
      function onError(err: unknown): void {
        throw err;
      }
      return internal(pathToFileURL(entry).href, { ...opts, transform: lazyJitiTransform }, {
        onError,
        nativeImport: (id) => graph.import(id),
        // Never pass the imported createRequire as a value: bundled Next code drops
        // the import binding, leaving a bare identifier the built server cannot
        // resolve ("createRequire is not defined" on Bun, i.e. every extension).
        createRequire: getRuntimeCreateRequire(),
      });
    }
  }
  return createJitiPublic(pathToFileURL(entry).href, opts);
}

export function scanExtensionDirs(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((name) => !name.startsWith(".") && name !== "node_modules" && name !== "_shared") // skip hidden dirs, npm link dirs (extensions/node_modules → shared root), and the _shared runtime-dep layer (never an extension)
    .map((name) => join(root, name))
    .filter((p) => {
      try {
        if (!statSync(p).isDirectory()) return false;
      } catch {
        return false;
      }
      // Non-extension asset dirs (scaffolds like templates/, packaging leftovers):
      // neither a package.json nor an entry script — loading one would only produce
      // a noisy "no extension entry" error. Skip them as candidates entirely.
      if (existsSync(join(p, "package.json"))) return true;
      return resolveExtensionEntry(p) !== null;
    });
}

/** Find the entry file for one extension directory, or null. */
export function resolveExtensionEntry(dir: string): string | null {
  for (const name of ENTRY_NAMES) {
    const p = join(dir, name);
    if (existsSync(p) && statSync(p).isFile()) return p;
  }
  // Single-script layout: one .ts/.js/.mjs file directly in the dir.
  const files = readdirSync(dir).filter((f) => /\.(ts|mjs|js|cjs)$/.test(f) && !f.startsWith("."));
  if (files.length === 1) return join(dir, files[0]);
  return null;
}

/**
 * Parse an extension version into a comparable structure ("1.2.3" / "v1.2.3" /
 * "1.2" / "1.2.3-beta.1"). Only all-numeric segments count as parseable;
 * otherwise return null (treated as unknown in same-id arbitration, falling
 * back to root priority).
 */
export function parseExtVersion(v: unknown): { core: number[]; pre: string } | null {
  if (typeof v !== "string") return null;
  const s = v.trim().replace(/^[v=]+/i, "");
  if (!s) return null;
  const dash = s.indexOf("-");
  const corePart = dash >= 0 ? s.slice(0, dash) : s;
  const pre = dash >= 0 ? s.slice(dash + 1) : "";
  const parts = corePart.split(".");
  if (parts.length === 0 || parts.length > 4) return null;
  const core: number[] = [];
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    core.push(Number(p));
  }
  return { core, pre };
}

/**
 * Version comparison: a>b → 1; a<b → -1; equal or either unparseable → 0
 * (callers fall back to root priority). Numeric segments compared position-wise
 * (missing segments padded with 0); on numeric equality release > prerelease,
 * and two prereleases compare as strings (good enough; full semver prerelease
 * semantics not implemented).
 */
export function compareExtVersions(a: unknown, b: unknown): number {
  const va = parseExtVersion(a);
  const vb = parseExtVersion(b);
  if (!va || !vb) return 0;
  const len = Math.max(va.core.length, vb.core.length);
  for (let i = 0; i < len; i++) {
    const x = va.core[i] ?? 0;
    const y = vb.core[i] ?? 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  if (va.pre && vb.pre) return va.pre === vb.pre ? 0 : va.pre > vb.pre ? 1 : -1;
  if (va.pre) return -1;
  if (vb.pre) return 1;
  return 0;
}

/** Load one extension directory into a PiWebExtension object (default export). */
export async function loadExtensionFromDir(dir: string): Promise<PiWebExtension | null> {
  const entry = resolveExtensionEntry(dir);
  if (!entry) return null;
  return loadExtensionFromEntry(entry, { dir });
}

/** Options for loading an extension from an explicit entry file. */
export interface LoadExtensionEntryOptions {
  /** Code directory used for relative paths (client bundle, icons, assets). Defaults to dirname(entry). */
  dir?: string;
  /** Package root the entry belongs to (pi-plugin source); its package.json describes the extension. */
  packageRoot?: string;
  /** Fallback alias for @aiti-ai/ext-shared when the package's own tree cannot resolve it (host shared root). */
  sharedFallbackDir?: string;
}

/**
 * Load one extension from an explicit entry file (pi-plugin tier: the entry may live
 * in a package subdirectory, so the code dir and the package root differ from the
 * scan-root layout).
 */
export async function loadExtensionFromEntry(entry: string, options: LoadExtensionEntryOptions = {}): Promise<PiWebExtension | null> {
  // jiti id = the extension entry file (not the loader itself): bare specifiers
  // resolve from the extension dir — extensions can carry standard node_modules
  // dependencies (npm installs) without relying on the host's node_modules.
  // moduleCache: false so POST /api/extensions/reload picks up code changes.
  // Host SDK: single instance injected via virtualModules (see the hostSdkModule
  // comment); when direct injection is unavailable, fall back to alias dir
  // resolution (not passed at all when the host has no SDK, preserving old behavior).
  const sdk = await hostSdkModule();
  if (sdk) registerSdkModulePlugin(sdk);
  const codeDir = options.dir ?? dirname(entry);
  // pi-plugin packages may omit @aiti-ai/ext-shared from their dependency tree (or
  // ship an older copy that the host's other extensions do not share). Resolve from
  // the package first; only when it is missing fall back to the host shared root so
  // service singletons and types stay single-instance.
  const sharedFallback: Record<string, string> = options.sharedFallbackDir && !resolveExtSharedFrom(codeDir)
    ? { "@aiti-ai/ext-shared": options.sharedFallbackDir }
    : {};
  const alias: Record<string, string> = {
    ...sharedFallback,
    ...(existsSync(hostSdkDir) ? { [HOST_SDK_ID]: hostSdkDir } : {}), // subpath prefix fallback (bare ID hits the virtual module)
  };
  const jiti = createExtensionJiti(entry, {
    interopDefault: true,
    moduleCache: false,
    // jiti transpile cache pinned to a persistent dir (defaults to /tmp/jiti,
    // wiped on reboot): key = file path hash with a tail source-hash checksum —
    // unchanged content hits, so the first start after a reboot skips full
    // retranspilation; dev/prod are naturally isolated by their own webRoot.
    // See docs/pi-web-ext-loader-jiti-fscache-persist-plan.md §1.
    fsCache: jitiCacheDir(),
    ...(Object.keys(alias).length ? { alias } : {}),
    ...(sdk ? { virtualModules: { [HOST_SDK_ID]: sdk } } : {}),
  });
  const mod = (await jiti.import(pathToFileURL(entry).href)) as unknown;
  const ext = (mod as { default?: unknown } | undefined)?.default ?? mod;
  if (!ext || typeof ext !== "object") return null;
  const candidate = ext as Partial<PiWebExtension>;
  if (typeof candidate.id !== "string" || !candidate.id) return null;
  embedUiSvgIcons(codeDir, candidate);
  return candidate as PiWebExtension;
}

/** Walk up from dir for a node_modules copy of @aiti-ai/ext-shared; null when absent. */
function resolveExtSharedFrom(dir: string): string | null {
  let cur = resolve(dir);
  for (;;) {
    const candidate = join(cur, "node_modules", "@aiti-ai", "ext-shared");
    if (existsSync(join(candidate, "package.json"))) return candidate;
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/** Host shared layer for @aiti-ai/ext-shared (reconcile-managed <webRoot>/node_modules). */
export function hostSharedLayerDir(): string | null {
  const dir = join(webRoot(), "node_modules", "@aiti-ai", "ext-shared");
  return existsSync(join(dir, "package.json")) ? dir : null;
}

/**
 * Snapshot of the persistent jiti cache dir (for PI_WEB_EXT_TIMING=1
 * observation): flat path → mtimeMs map (jiti cache keys look like
 * <basename>-<hash>.mjs, one flat layer). Hits write nothing, misses overwrite
 * (mtime changes) → diffing before/after snapshots yields the number of files
 * retranspiled during that extension's load.
 */
export function snapshotJitiCache(): Map<string, number> {
  const dir = jitiCacheDir();
  const snap = new Map<string, number>();
  if (!existsSync(dir)) return snap;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".mjs")) continue;
    try {
      snap.set(name, statSync(join(dir, name)).mtimeMs);
    } catch {
      // raced deletion: skip (diff undercounts rather than overcounts)
    }
  }
  return snap;
}

/** Snapshot diff: files in after that are new or changed mtime = retranspiled count (0 = all hits). */
export function countRetranspiled(before: Map<string, number>, after: Map<string, number>): number {
  let n = 0;
  for (const [name, mtime] of after) {
    if (before.get(name) !== mtime) n++;
  }
  return n;
}

/**
 * Inline ui item icon files (2026-09 contract): when icon is a relative path to
 * an .svg file inside the extension (e.g. "icons/mic.svg"), load time reads the
 * file, extracts the inner <svg> markup, and replaces it with an inlined
 * { svg } object — the manifest sent to the frontend already carries the inline
 * svg, so rendering makes zero requests; missing/invalid files keep the original
 * string (the frontend renders via the assets mask fallback). Runs once per
 * extension load/reload (the result is cached on ext.ext.ui and read directly
 * by manifest()).
 */
function embedUiSvgIcons(dir: string, ext: Partial<PiWebExtension>): void {
  const ui = ext.ui as Record<string, unknown> | undefined;
  if (!ui || typeof ui !== "object") return;
  for (const val of Object.values(ui)) {
    if (!Array.isArray(val)) continue;
    for (const item of val) {
      if (!item || typeof item !== "object") continue;
      const icon = (item as { icon?: unknown }).icon;
      if (typeof icon !== "string" || !icon.endsWith(".svg")) continue;
      if (icon.startsWith("/") || icon.includes("..") || icon.includes("://")) continue;
      const raw = readExtIconFile(dir, icon);
      if (raw == null) {
        // missing everywhere: keep the string; the frontend's renderExtItemIcon
        // falls back to the assets mask
        continue;
      }
      const inner = /<svg[^>]*>([\s\S]*?)<\/svg\s*>/.exec(raw)?.[1]?.trim();
      if (inner) (item as { icon: unknown }).icon = { svg: inner };
    }
  }
}

/**
 * Read an inline ui icon source for an extension. Resolution order:
 * 1. the extension's own file (`<dir>/<icon>`, e.g. its own icons/ copies);
 * 2. the @aiti-ai/ext-shared icon library, resolved by walking up node_modules
 *    from the extension dir — the same way any extension dependency resolves.
 *    Deploy-time icon copies were removed: ui entries like "icons/mic.svg"
 *    whose file only exists in the shared library resolve at load time here,
 *    so extensions no longer carry per-copy icon files.
 * Returns null when neither source has the file (caller keeps the string and
 * the frontend falls back to the assets mask).
 */
export function readExtIconFile(dir: string, icon: string): string | null {
  const base = icon.split("/").pop() ?? "";
  if (!base.endsWith(".svg")) return null;
  try {
    return readFileSync(join(dir, icon), "utf8");
  } catch {
    // not in the extension dir — fall through to the shared icon library
  }
  let cur = resolve(dir);
  for (;;) {
    try {
      return readFileSync(join(cur, "node_modules", "@aiti-ai", "ext-shared", "icons", base), "utf8");
    } catch {
      // keep walking up
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  // Host shared root: pi-plugin packages are installed outside the extensions
  // directory, so the walk-up chain above may never reach <webRoot>/node_modules.
  try {
    return readFileSync(join(webRoot(), "node_modules", "@aiti-ai", "ext-shared", "icons", base), "utf8");
  } catch {
    return null;
  }
}
