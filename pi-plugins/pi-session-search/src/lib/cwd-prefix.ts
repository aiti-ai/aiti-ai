/**
 * cwd prefix matching for session filters.
 *
 * Stored session cwds are OS-native (`D:\work\proj` on Windows) while the caller's
 * prefix can be typed or pasted with either separator; on Windows both separators
 * separate and the filesystem is case-insensitive. Comparing the raw strings makes
 * the filter silently miss (the exact class of bug that once deleted files on
 * discard), so every comparison folds separators first.
 */

/** Normalized comparison key: "/" separators, lowercased on win32. */
export function cwdKey(p: string): string {
  let s = String(p ?? "").replace(/\\/g, "/");
  if (process.platform === "win32") s = s.toLowerCase();
  return s;
}

/** Prefix test for the live/file sources (raw prefix semantics are kept). */
export function cwdMatchesPrefix(cwd: string, prefix: string): boolean {
  return cwdKey(cwd).startsWith(cwdKey(prefix));
}

/**
 * Candidate forms of a prefix for the SQL LIKE filter: the stored cwd may use "\"
 * while the caller typed "/" (or vice versa), so match every separator spelling.
 */
export function cwdPrefixForms(prefix: string): string[] {
  const out = new Set<string>([prefix]);
  out.add(prefix.replace(/\//g, "\\"));
  out.add(prefix.replace(/\\/g, "/"));
  return [...out];
}
