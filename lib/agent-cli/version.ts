/**
 * Version text handling for agent CLI checks: ANSI cleanup, semver parsing and
 * comparison. Pure functions only; no process or filesystem access.
 */

// CSI / OSC / single-char escapes. Version banners are the only input, so a
// compact matcher is enough here.
const ANSI_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\)|[@-_])/g;

export function stripAnsi(text: string): string {
  return String(text ?? "").replace(ANSI_RE, "");
}

const SEMVER_RE = /(?:^|[^\d])v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?/;

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  raw: string;
}

/** Parse one semver out of arbitrary text; null when none is present. */
export function parseVersion(raw: string | null | undefined): ParsedVersion | null {
  const match = SEMVER_RE.exec(stripAnsi(String(raw ?? "")));
  if (!match) return null;
  const [, major, minor, patch, pre] = match;
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    prerelease: pre ? pre.split(".") : [],
    raw: `${major}.${minor}.${patch}${pre ? `-${pre}` : ""}`,
  };
}

export function isValidVersion(raw: string | null | undefined): boolean {
  return parseVersion(raw) !== null;
}

/** Canonical short form ("v1.2.3-alpha+build" -> "1.2.3-alpha"); null when unparsable. */
export function normalizeVersion(raw: string | null | undefined): string | null {
  return parseVersion(raw)?.raw ?? null;
}

/**
 * Version output of a CLI: the extension's parser when declared, else the first
 * semver. A throwing parser degrades to null instead of failing the check.
 */
export function parseVersionOutput(
  output: string,
  parse?: (text: string) => string | null,
): string | null {
  const text = stripAnsi(output);
  if (parse) {
    try {
      return normalizeVersion(parse(text));
    } catch {
      return null;
    }
  }
  return parseVersion(text)?.raw ?? null;
}

function compareIdentifiers(a: string, b: string): number {
  const numericA = /^\d+$/.test(a);
  const numericB = /^\d+$/.test(b);
  if (numericA && numericB) return Math.sign(Number(a) - Number(b));
  // Numeric identifiers always have lower precedence than alphanumeric ones.
  if (numericA) return -1;
  if (numericB) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Semver precedence: negative when a < b, positive when a > b, 0 when equal.
 * Returns null when either side is unparsable (callers show "unknown" rather
 * than guessing).
 */
export function compareVersions(a: string, b: string): number | null {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;
  for (const key of ["major", "minor", "patch"] as const) {
    if (pa[key] !== pb[key]) return Math.sign(pa[key] - pb[key]);
  }
  // A release outranks any prerelease of the same version.
  if (!pa.prerelease.length && !pb.prerelease.length) return 0;
  if (!pa.prerelease.length) return 1;
  if (!pb.prerelease.length) return -1;
  const length = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < length; i++) {
    const x = pa.prerelease[i];
    const y = pb.prerelease[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const diff = compareIdentifiers(x, y);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** True only when both versions parse and `installed` is strictly older. */
export function isBehind(installed: string | null | undefined, latest: string | null | undefined): boolean {
  if (!installed || !latest) return false;
  const diff = compareVersions(installed, latest);
  return diff !== null && diff < 0;
}
