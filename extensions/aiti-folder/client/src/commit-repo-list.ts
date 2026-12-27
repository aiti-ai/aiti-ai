/**
 * commit-repo-list · pure helpers behind the commit dialog's repository switcher.
 *
 * The switcher lists, in priority order: sub-repositories (direct children of the repo the
 * dialog is on), sibling repositories (direct children of the surrounding directories — the
 * parent directory and the session cwd), then the known working directories (recent session
 * cwds). Every candidate is de-duplicated by a normalized key (slash-normalized, no trailing
 * slash, case-folded on Windows), so one repo reached through different separators / letter
 * case is listed once, and the current repo is never listed (it is the chip itself).
 *
 * Pure module (no React, no host imports) so node --test can load it directly. The lib import
 * carries its .ts extension for the same reason (node --experimental-strip-types resolves no
 * extensionless specifiers; wi-pick.ts does the same).
 */
import { dirOf, IS_WIN, lastSeg, normSlash } from "./lib.ts";

export interface RepoListItem { path: string; label: string }
export type RepoListSectionKey = "sub" | "sibling" | "cwd";
export interface RepoListSection { key: RepoListSectionKey; items: RepoListItem[] }

export interface RepoListInput {
  /** Repo the dialog is currently on — never listed (the switcher chip shows it). */
  current: string;
  /** Direct children of `current` that carry their own .git. */
  subRepos?: string[];
  /** Repos found in the surrounding directories (see siblingScanDirs). */
  siblingRepos?: string[];
  /** Known working directories (recent session cwds), most recent first. */
  cwds?: string[];
  /** Display form of a working-directory entry (the caller abbreviates home). */
  cwdLabel?: (path: string) => string;
  /** Platform flag for the comparison key; defaults to the lib detection (override in tests). */
  isWin?: boolean;
}

/** Comparison key for a directory path: slash-normalized, no trailing slash, case-folded on Windows. */
export function repoKey(path: string, isWin: boolean = IS_WIN): string {
  const s = (normSlash(path || "") ?? "").replace(/\/+$/, "") || "/";
  return isWin ? s.toLowerCase() : s;
}

/**
 * Directories to scan for repos around the current one: its parent directory plus the session
 * cwd (when given). Skips the current repo itself, duplicates and filesystem roots ("/", "C:")
 * — scanning those is never useful, and a bare drive letter is not even an absolute path.
 */
export function siblingScanDirs(current: string, cwd?: string, isWin: boolean = IS_WIN): string[] {
  const cur = repoKey(current, isWin);
  const out: string[] = [];
  for (const dir of [dirOf(current), cwd || ""]) {
    if (!dir) continue;
    const k = repoKey(dir, isWin);
    if (k === cur || k === "/" || /^[a-z]:$/.test(k)) continue;
    if (out.some((d) => repoKey(d, isWin) === k)) continue;
    out.push(dir);
  }
  return out;
}

/** Build the ordered, de-duplicated sections (sub → sibling → cwd); empty sections are dropped.
 *  Sub / sibling rows are alphabetical (scan order is arbitrary); working directories keep recency. */
export function buildCommitRepoList(input: RepoListInput): RepoListSection[] {
  const isWin = input.isWin ?? IS_WIN;
  const seen = new Set<string>([repoKey(input.current, isWin)]);
  /** First occurrence wins: a repo listed by an earlier (higher-priority) section is skipped later. */
  const take = (raw: string | undefined): string | null => {
    if (!raw) return null;
    const k = repoKey(raw, isWin);
    if (seen.has(k)) return null;
    seen.add(k);
    return raw;
  };
  const pathItems = (paths: string[] | undefined): RepoListItem[] => {
    const out: RepoListItem[] = [];
    for (const raw of paths ?? []) {
      const path = take(raw);
      if (path) out.push({ path, label: lastSeg(path) || path });
    }
    // Scans come back in readdir order; alphabetical keeps the menu predictable.
    return out.sort((a, b) => a.label.localeCompare(b.label));
  };
  // Claim in priority order (sub → sibling → cwd): the working-directory pass must run last,
  // or it would win every overlap and empty the higher-priority sections.
  const subItems = pathItems(input.subRepos);
  const siblingItems = pathItems(input.siblingRepos);
  const cwdItems: RepoListItem[] = [];
  for (const raw of input.cwds ?? []) {
    const path = take(raw);
    if (path) cwdItems.push({ path, label: input.cwdLabel ? input.cwdLabel(path) : path });
  }
  const all: RepoListSection[] = [
    { key: "sub", items: subItems },
    { key: "sibling", items: siblingItems },
    { key: "cwd", items: cwdItems },
  ];
  return all.filter((s) => s.items.length > 0);
}

/** Case-insensitive sub-string filter over label + path; sections left empty are dropped. */
export function filterRepoList(sections: RepoListSection[], query: string): RepoListSection[] {
  const q = (normSlash(query || "") ?? "").trim().toLowerCase();
  if (!q) return sections;
  return sections
    .map((s) => ({
      key: s.key,
      items: s.items.filter((it) => it.label.toLowerCase().includes(q) || (normSlash(it.path) ?? "").toLowerCase().includes(q)),
    }))
    .filter((s) => s.items.length > 0);
}
