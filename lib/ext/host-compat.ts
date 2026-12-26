/**
 * Host-version requirement — host-side mirror of the canonical extension module
 * `extensions/_shared/host-compat.mjs` (the host npm package ships without
 * extensions/_shared, so this copy cannot be an import).
 *
 * An extension declares in package.json:
 *   "piWeb": { "host": ">=0.22.0", "hostFeatures": { "session-restart": "0.22.0" } }
 *
 * The host uses this module to (a) re-adjudicate the declaration when loading an
 * extension that bypassed the installer (manual copy, pi-web downgrade) and
 * (b) expose `hostCompat` in the status payload. The installer (aiti-extman) uses
 * the extension-side twin for its pre-install screening.
 *
 * Version semantics: fork builds are `X.Y.Z-aiti.N` with dpkg-ish ordering
 * (0.22.1-aiti.2 > 0.22.1-aiti.1 > 0.22.1 > 0.22.0) — not semver prerelease order.
 * Both copies are pinned by tests against the same matrix.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const HOST_COMPAT_STATES = ["ok", "host_too_old", "host_too_new", "invalid", "missing", "unknown"] as const;
export type HostCompatState = (typeof HOST_COMPAT_STATES)[number];

/** States refused at load time under PI_WEB_EXT_HOST_STRICT=1. */
export const HOST_COMPAT_STRICT_BLOCKED: HostCompatState[] = ["host_too_old", "host_too_new", "invalid"];

export interface ParsedHostVersion {
  raw: string;
  parts: [number, number, number];
  specified: number;
  suffix: string | null;
}

export type HostComparatorOp = "gte" | "gt" | "lte" | "lt" | "eq";
export interface HostComparator {
  op: HostComparatorOp;
  version: string;
}
export interface ParsedHostRange {
  sets: HostComparator[][];
}

export interface HostFeatureRequirement {
  name: string;
  since: string;
}

export interface HostCompatDeclaration {
  host: string | null;
  features: HostFeatureRequirement[];
  errors: string[];
}

export interface HostCompatInfo {
  state: HostCompatState;
  declared: string | null;
  current: string | null;
  /** max(range floor, every hostFeatures since) — the version the user must upgrade to. */
  effectiveMin: string | null;
  min: string | null;
  minExclusive: boolean;
  max: string | null;
  maxExclusive: boolean;
  features: HostFeatureRequirement[];
  detail?: string;
}

const VERSION_RE = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z][0-9A-Za-z.-]*))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseHostVersion(input: unknown): ParsedHostVersion | null {
  if (typeof input !== "string") return null;
  const s = input.trim();
  if (!s) return null;
  const m = VERSION_RE.exec(s);
  if (!m) return null;
  const parts: [number, number, number] = [Number(m[1]), Number(m[2] ?? "0"), Number(m[3] ?? "0")];
  if (parts.some((n) => !Number.isSafeInteger(n))) return null;
  const specified = m[3] !== undefined ? 3 : m[2] !== undefined ? 2 : 1;
  return { raw: s, parts, specified, suffix: m[4] ?? null };
}

function formatVersion(parts: [number, number, number], suffix: string | null): string {
  return `${parts[0]}.${parts[1]}.${parts[2]}${suffix ? "-" + suffix : ""}`;
}

/** dpkg-lite suffix ordering: bare < suffixed; numeric segments < alphabetic; shorter prefix < longer. */
function compareSuffix(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  const as = a.split(/[.-]/).filter(Boolean);
  const bs = b.split(/[.-]/).filter(Boolean);
  const length = Math.max(as.length, bs.length);
  for (let i = 0; i < length; i += 1) {
    const x = as[i];
    const y = bs[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d < 0 ? -1 : 1;
    } else if (xn !== yn) {
      return xn ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

export function compareHostVersions(a: unknown, b: unknown): -1 | 0 | 1 | null {
  const pa = parseHostVersion(a);
  const pb = parseHostVersion(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (pa.parts[i] !== pb.parts[i]) return pa.parts[i] < pb.parts[i] ? -1 : 1;
  }
  const suffix = compareSuffix(pa.suffix, pb.suffix);
  return suffix < 0 ? -1 : suffix > 0 ? 1 : 0;
}

function bump(parts: [number, number, number], index: number): [number, number, number] {
  const out: [number, number, number] = [...parts];
  out[index] += 1;
  for (let i = index + 1; i < 3; i += 1) out[i] = 0;
  return out;
}

function normalizePartial(raw: string): { parts: [number, number, number]; specified: number; suffix: null } | null {
  const bits = raw.split(".");
  if (bits.length > 3) return null;
  const parts: [number, number, number] = [0, 0, 0];
  let specified = 0;
  for (let i = 0; i < bits.length; i += 1) {
    const bit = bits[i];
    if (/^[xX*]$/.test(bit)) break;
    if (!/^\d+$/.test(bit)) return null;
    parts[i] = Number(bit);
    specified = i + 1;
  }
  return { parts, specified, suffix: null };
}

const gte = (version: string): HostComparator => ({ op: "gte", version });
const gt = (version: string): HostComparator => ({ op: "gt", version });
const lte = (version: string): HostComparator => ({ op: "lte", version });
const lt = (version: string): HostComparator => ({ op: "lt", version });
const eq = (version: string): HostComparator => ({ op: "eq", version });

function expandToken(token: string): HostComparator[] | null {
  const m = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(token.trim());
  if (!m) return null;
  const op = m[1] ?? "";
  const rest = m[2].trim();
  if (!rest) return null;
  if (rest === "*" || /^[xX]$/.test(rest)) return [];

  let v: ParsedHostVersion | { parts: [number, number, number]; specified: number; suffix: null };
  const parsed = parseHostVersion(rest);
  if (parsed) {
    v = parsed;
  } else {
    const partial = normalizePartial(rest);
    if (!partial) return null;
    v = partial;
  }
  const base = formatVersion(v.parts, v.suffix);

  switch (op) {
    case "":
    case "=": {
      if (v.specified === 3 || v.suffix) return [eq(base)];
      if (v.specified === 0) return [];
      return [gte(formatVersion(v.parts, null)), lt(formatVersion(bump(v.parts, v.specified - 1), null))];
    }
    case ">=":
      return [gte(base)];
    case ">":
      if (v.specified < 3 && !v.suffix) return [gte(formatVersion(bump(v.parts, v.specified - 1), null))];
      return [gt(base)];
    case "<=":
      if (v.specified < 3 && !v.suffix) return [lt(formatVersion(bump(v.parts, v.specified - 1), null))];
      return [lte(base)];
    case "<":
      return [lt(formatVersion(v.parts, null))];
    case "^": {
      let index = 2;
      if (v.parts[0] > 0) index = 0;
      else if (v.parts[1] > 0) index = 1;
      return [gte(base), lt(formatVersion(bump(v.parts, index), null))];
    }
    case "~": {
      const index = v.specified >= 2 ? 1 : 0;
      return [gte(base), lt(formatVersion(bump(v.parts, index), null))];
    }
    default:
      return null;
  }
}

export function parseHostRange(range: unknown): ParsedHostRange | null {
  if (typeof range !== "string") return null;
  const s = range.trim();
  if (!s) return null;
  const sets: HostComparator[][] = [];
  for (const rawSide of s.split("||")) {
    const side = rawSide.trim();
    if (!side) return null;
    let comps: HostComparator[];
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(side);
    if (hyphen) {
      const lower = expandToken(">=" + hyphen[1]);
      const upper = expandToken("<=" + hyphen[2]);
      if (!lower || !upper) return null;
      comps = [...lower, ...upper];
    } else {
      comps = [];
      for (const token of side.split(/\s+/)) {
        const expanded = expandToken(token);
        if (expanded === null) return null;
        comps.push(...expanded);
      }
    }
    sets.push(comps);
  }
  return { sets };
}

function testComparator(version: string, comparator: HostComparator): boolean {
  const cmp = compareHostVersions(version, comparator.version);
  if (cmp === null) return false;
  switch (comparator.op) {
    case "gte": return cmp >= 0;
    case "gt": return cmp > 0;
    case "lte": return cmp <= 0;
    case "lt": return cmp < 0;
    case "eq": return cmp === 0;
    default: return false;
  }
}

export function satisfiesHostRange(version: unknown, range: unknown): boolean | null {
  const parsed = parseHostRange(range);
  if (!parsed) return null;
  if (!parseHostVersion(version)) return null;
  return parsed.sets.some((set) => set.every((c) => testComparator(version as string, c)));
}

export function rangeFloor(range: unknown): { version: string; exclusive: boolean } | null {
  const parsed = parseHostRange(range);
  if (!parsed) return null;
  let best: { version: string; exclusive: boolean } | null = null;
  for (const set of parsed.sets) {
    let setFloor: { version: string; exclusive: boolean } | null = null;
    for (const c of set) {
      if (c.op !== "gte" && c.op !== "gt" && c.op !== "eq") continue;
      const candidate = { version: c.version, exclusive: c.op === "gt" };
      if (!setFloor) setFloor = candidate;
      else {
        const cmp = compareHostVersions(candidate.version, setFloor.version);
        if (cmp !== null && cmp > 0) setFloor = candidate;
        else if (cmp === 0 && candidate.exclusive) setFloor = candidate;
      }
    }
    if (!setFloor) return null;
    if (!best) best = setFloor;
    else {
      const cmp = compareHostVersions(setFloor.version, best.version);
      if (cmp !== null && cmp < 0) best = setFloor;
      else if (cmp === 0 && !setFloor.exclusive) best = setFloor;
    }
  }
  return best;
}

export function rangeCeiling(range: unknown): { version: string; exclusive: boolean } | null {
  const parsed = parseHostRange(range);
  if (!parsed) return null;
  let best: { version: string; exclusive: boolean } | null = null;
  for (const set of parsed.sets) {
    let setCeil: { version: string; exclusive: boolean } | null = null;
    for (const c of set) {
      if (c.op !== "lte" && c.op !== "lt" && c.op !== "eq") continue;
      const candidate = { version: c.version, exclusive: c.op === "lt" };
      if (!setCeil) setCeil = candidate;
      else {
        const cmp = compareHostVersions(candidate.version, setCeil.version);
        if (cmp !== null && cmp < 0) setCeil = candidate;
        else if (cmp === 0 && candidate.exclusive) setCeil = candidate;
      }
    }
    if (!setCeil) return null;
    if (!best) best = setCeil;
    else {
      const cmp = compareHostVersions(setCeil.version, best.version);
      if (cmp !== null && cmp > 0) best = setCeil;
      else if (cmp === 0 && !setCeil.exclusive) best = setCeil;
    }
  }
  return best;
}

export function readHostCompatDeclaration(pkg: unknown): HostCompatDeclaration {
  const errors: string[] = [];
  const features: HostFeatureRequirement[] = [];
  let host: string | null = null;
  const root = pkg && typeof pkg === "object" ? (pkg as Record<string, unknown>) : null;
  const web = root ? root.piWeb : undefined;
  if (web !== undefined && (typeof web !== "object" || web === null || Array.isArray(web))) {
    return { host, features, errors: ["piWeb must be an object"] };
  }
  const webObj = web as Record<string, unknown> | undefined;
  const rawHost = webObj?.host;
  if (rawHost !== undefined) {
    if (typeof rawHost !== "string" || !rawHost.trim()) errors.push("piWeb.host must be a non-empty version range string");
    else host = rawHost.trim();
  }
  const rawFeatures = webObj?.hostFeatures;
  if (rawFeatures !== undefined) {
    if (typeof rawFeatures !== "object" || rawFeatures === null || Array.isArray(rawFeatures)) {
      errors.push("piWeb.hostFeatures must be an object mapping feature name → version");
    } else {
      for (const [name, since] of Object.entries(rawFeatures as Record<string, unknown>)) {
        if (typeof since !== "string" || !parseHostVersion(since)) {
          errors.push(`piWeb.hostFeatures.${name} must be a version string`);
          continue;
        }
        features.push({ name, since: since.trim() });
      }
    }
  }
  return { host, features, errors };
}

export function hostCompatInfo(pkg: unknown, hostVersion: unknown): HostCompatInfo {
  const decl = readHostCompatDeclaration(pkg);
  const current = typeof hostVersion === "string" && parseHostVersion(hostVersion) ? hostVersion.trim() : null;
  const base: HostCompatInfo = {
    state: "missing",
    declared: decl.host,
    current,
    effectiveMin: null,
    min: null,
    minExclusive: false,
    max: null,
    maxExclusive: false,
    features: decl.features,
  };

  if (decl.errors.length > 0) {
    return { ...base, state: "invalid", detail: decl.errors.join("; ") };
  }
  if (decl.host === null && decl.features.length === 0) {
    return { ...base, state: "missing", detail: "No piWeb.host declaration (legacy)" };
  }

  const parsed = decl.host !== null ? parseHostRange(decl.host) : { sets: [[]] };
  if (!parsed) {
    return { ...base, state: "invalid", detail: `piWeb.host is not a valid version range: ${decl.host}` };
  }
  const floor = decl.host !== null ? rangeFloor(decl.host) : null;
  const ceiling = decl.host !== null ? rangeCeiling(decl.host) : null;
  base.min = floor?.version ?? null;
  base.minExclusive = floor?.exclusive ?? false;
  base.max = ceiling?.version ?? null;
  base.maxExclusive = ceiling?.exclusive ?? false;

  let effective: { version: string; exclusive: boolean } | null = floor;
  for (const feature of decl.features) {
    if (!effective) {
      effective = { version: feature.since, exclusive: false };
      continue;
    }
    const cmp = compareHostVersions(feature.since, effective.version);
    if (cmp !== null && cmp > 0) effective = { version: feature.since, exclusive: false };
  }
  base.effectiveMin = effective?.version ?? null;

  if (!current) {
    return { ...base, state: "unknown", detail: "Host version is unavailable — requirement not adjudicated" };
  }

  const rangeOk = parsed.sets.some((set) => set.every((c) => testComparator(current, c)));
  const missingFeatures = decl.features.filter((f) => {
    const cmp = compareHostVersions(current, f.since);
    return cmp === null || cmp < 0;
  });
  if (rangeOk && missingFeatures.length === 0) return { ...base, state: "ok" };

  const belowRange = floor
    ? (() => {
        const cmp = compareHostVersions(current, floor.version);
        return cmp !== null && (cmp < 0 || (floor.exclusive && cmp === 0));
      })()
    : false;
  if (belowRange || missingFeatures.length > 0) {
    const featureText = missingFeatures.length > 0
      ? ` (missing host feature${missingFeatures.length > 1 ? "s" : ""}: ${missingFeatures.map((f) => `${f.name}@${f.since}`).join(", ")})`
      : "";
    return {
      ...base,
      state: "host_too_old",
      detail: `pi-web ${current} is below the required ${base.effectiveMin ?? "?"}${featureText}`,
    };
  }
  return {
    ...base,
    state: "host_too_new",
    detail: `pi-web ${current} is outside the supported range ${decl.host}${ceiling ? ` (upper bound ${ceiling.exclusive ? "<" : "<="} ${ceiling.version})` : ""}`,
  };
}

/** Read `<dir>/package.json` and adjudicate it (null when the file is missing/unreadable → missing). */
export function readHostCompatOfDir(dir: string | null | undefined, hostVersion: unknown): HostCompatInfo {
  let pkg: unknown = null;
  if (dir) {
    try {
      pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as unknown;
    } catch {
      pkg = null;
    }
  }
  return hostCompatInfo(pkg, hostVersion);
}