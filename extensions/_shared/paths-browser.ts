/**
 * Browser-safe path comparison helpers.
 *
 * `paths.ts` is the canonical directory resolver, but it imports node:os / node:path /
 * node:url at the top. A client bundle that only needs `pathIsWithin` would drag those
 * builtins into the browser module graph; the browser refuses `node:` specifiers, the
 * whole extension bundle fails to load, and the UI silently falls back to the host
 * default. Client code must import from here instead; paths.ts re-exports these for
 * server callers so the API stays in one place.
 *
 * The platform default also has to work in a browser: `process.platform` is not
 * defined there, so fall back to the navigator hints (Windows browsers report
 * "Win32" / a user agent containing "Windows").
 */

export function detectedPlatform(): string {
  if (typeof process !== "undefined" && typeof process.platform === "string") return process.platform;
  const nav = (globalThis as { navigator?: { platform?: string; userAgent?: string } }).navigator;
  const hint = `${nav?.platform ?? ""} ${nav?.userAgent ?? ""}`;
  return /win/i.test(hint) ? "win32" : "posix";
}

/**
 * Comparison key for a filesystem path string. On Windows both `/` and `\` separate
 * components and the filesystem is case-insensitive, so separators collapse to `/` and the
 * key is lowercased; elsewhere only `/` separates and case matters (a backslash is a legal
 * filename character and must stay literal). Trailing separators are dropped.
 */
export function pathCompareKey(p: string, platform: string = detectedPlatform()): string {
  let s = String(p ?? "");
  if (platform === "win32") s = s.replace(/\\/g, "/").toLowerCase();
  while (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
  return s;
}

/**
 * Whether `child` is `parent` itself or lies under it, compared the way the platform's
 * filesystem compares paths (separators + case, see pathCompareKey). Use this instead of
 * `child.startsWith(parent + "/")`, which silently fails on Windows paths that mix `/` and
 * `\` (git always reports `/`, Node's path APIs return `\`). Empty inputs never match.
 */
export function pathIsWithin(parent: string, child: string, platform: string = detectedPlatform()): boolean {
  const a = pathCompareKey(parent, platform);
  const b = pathCompareKey(child, platform);
  if (!a || !b) return false;
  if (b === a) return true;
  return b.startsWith(a.endsWith("/") ? a : a + "/");
}
