/**
 * pi-web host-version requirement — canonical implementation (this repo).
 *
 * Purpose:
 *   - an extension declares the pi-web host it needs in package.json:
 *       "piWeb": { "host": ">=0.22.0", "hostFeatures": { "session-restart": "0.22.0" } }
 *   - the installer (aiti-extman) screens the declaration BEFORE replacing anything,
 *     the host re-adjudicates it at load time, and publish gates refuse packages that
 *     ask for a host newer than this checkout;
 *   - the host mirrors this module in `lib/ext/host-compat.ts` (the host npm package
 *     ships without extensions/_shared, so it cannot import this file).
 *
 * Version semantics: fork builds are `X.Y.Z-aiti.N` with **dpkg-ish** ordering
 * (0.22.1-aiti.2 > 0.22.1-aiti.1 > 0.22.1 > 0.22.0). Strict semver would treat the
 * suffix as a prerelease (below the bare version), which contradicts every other
 * consumer of the fork version scheme, so the comparator here owns the ordering.
 *
 * Keep this file zero-dependency pure ESM.
 *
 * aiti-extman ships a byte-identical copy at `extensions/aiti-extman/host-compat.mjs`
 * (its deployed/npm layout has no extensions/_shared); `extensions/aiti-extman/host-compat.test.mjs`
 * fails when the two files drift.
 */

/** Current adjudication states (see docs: pi-web-ext-host-version-requirement-plan.md). */
export const HOST_COMPAT_STATES = ["ok", "host_too_old", "host_too_new", "invalid", "missing", "unknown"];

/** States refused at load time when PI_WEB_EXT_HOST_STRICT=1 (install screening refuses the first two regardless). */
export const HOST_COMPAT_STRICT_BLOCKED = ["host_too_old", "host_too_new", "invalid"];

const VERSION_RE = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z][0-9A-Za-z.-]*))?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Parse a host version. Accepts `1`, `1.2`, `1.2.3`, optional `-suffix` and `+build`
 * (build metadata is ignored). Numbers are rejected: JSON would eat 1.10 as 1.1.
 * @param {unknown} input
 * @returns {{ raw: string, parts: [number, number, number], specified: number, suffix: string | null } | null}
 */
export function parseHostVersion(input) {
  if (typeof input !== "string") return null;
  const s = input.trim();
  if (!s) return null;
  const m = VERSION_RE.exec(s);
  if (!m) return null;
  const parts = /** @type {[number, number, number]} */ ([Number(m[1]), Number(m[2] ?? "0"), Number(m[3] ?? "0")]);
  if (parts.some((n) => !Number.isSafeInteger(n))) return null;
  const specified = m[3] !== undefined ? 3 : m[2] !== undefined ? 2 : 1;
  return { raw: s, parts, specified, suffix: m[4] ?? null };
}

function formatVersion(parts, suffix) {
  return `${parts[0]}.${parts[1]}.${parts[2]}${suffix ? "-" + suffix : ""}`;
}

/** dpkg-lite suffix ordering: bare < suffixed; numeric segments < alphabetic; shorter prefix < longer. */
function compareSuffix(a, b) {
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

/**
 * Compare two host versions with fork (dpkg-ish) semantics.
 * @returns {-1 | 0 | 1 | null} null when either input is not a version
 */
export function compareHostVersions(a, b) {
  const pa = parseHostVersion(a);
  const pb = parseHostVersion(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (pa.parts[i] !== pb.parts[i]) return pa.parts[i] < pb.parts[i] ? -1 : 1;
  }
  return compareSuffix(pa.suffix, pb.suffix);
}

function bump(parts, index) {
  const out = [...parts];
  out[index] += 1;
  for (let i = index + 1; i < 3; i += 1) out[i] = 0;
  return out;
}

/** `1.2.x` / `1.x` / `1.2.*` → partial version (no suffix). */
function normalizePartial(raw) {
  const bits = raw.split(".");
  if (bits.length > 3) return null;
  const parts = /** @type {[number, number, number]} */ ([0, 0, 0]);
  let specified = 0;
  for (let i = 0; i < bits.length; i += 1) {
    const bit = bits[i];
    if (/^[xX*]$/.test(bit)) break;
    if (!/^\d+$/.test(bit)) return null;
    parts[i] = Number(bit);
    specified = i + 1;
  }
  if (specified === 0) return { parts, specified: 0, suffix: null };
  return { parts, specified, suffix: null };
}

const gte = (version) => ({ op: "gte", version });
const gt = (version) => ({ op: "gt", version });
const lte = (version) => ({ op: "lte", version });
const lt = (version) => ({ op: "lt", version });
const eq = (version) => ({ op: "eq", version });

/**
 * Expand one comparator token (`^1.2`, `>=0.22.0`, `1.2.x`, `*`, ...) into primitive
 * comparators. Returns null for syntax this subset does not accept.
 */
function expandToken(token) {
  const text = token.trim();
  // Split the operator off without an ambiguous /(\s*)(.+)$/ tail: on
  // whitespace-heavy input a backtracking engine explores every split.
  const opMatch = /^(>=|<=|>|<|=|\^|~)/.exec(text);
  const op = opMatch ? opMatch[1] : "";
  const rest = text.slice(op.length).trim();
  if (!rest) return null;
  if (rest === "*" || /^[xX]$/.test(rest)) return [];

  let v = parseHostVersion(rest);
  if (!v) {
    const partial = normalizePartial(rest);
    if (!partial) return null;
    v = { raw: rest, parts: partial.parts, specified: partial.specified, suffix: null };
  }
  const base = formatVersion(v.parts, v.suffix);

  switch (op) {
    case "":
    case "=": {
      if (v.specified === 3 || v.suffix) return [eq(base)];
      // A partial version means "any version in that band" (npm x-range semantics).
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
      const lower = gte(base);
      let index = 2;
      if (v.parts[0] > 0) index = 0;
      else if (v.parts[1] > 0) index = 1;
      return [lower, lt(formatVersion(bump(v.parts, index), null))];
    }
    case "~": {
      const lower = gte(base);
      const index = v.specified >= 2 ? 1 : 0;
      return [lower, lt(formatVersion(bump(v.parts, index), null))];
    }
    default:
      return null;
  }
}

/**
 * Parse a range into OR-ed sets of primitive comparators.
 * Supported: `*`, partial versions (`0.22`, `0.22.x`), `=`, `>=`, `>`, `<=`, `<`,
 * `^`, `~`, whitespace-AND, `||`-OR, hyphen ranges (`0.22.0 - 0.23.0`).
 * @param {unknown} range
 * @returns {{ sets: Array<Array<{ op: string, version: string }>> } | null} null = invalid syntax
 */
export function parseHostRange(range) {
  if (typeof range !== "string") return null;
  const s = range.trim();
  if (!s) return null;
  const sets = [];
  for (const rawSide of s.split("||")) {
    const side = rawSide.trim();
    if (!side) return null;
    let comps;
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

function testComparator(version, comparator) {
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

/**
 * Does a host version satisfy a range? null = invalid range or version.
 * @returns {boolean | null}
 */
export function satisfiesHostRange(version, range) {
  const parsed = parseHostRange(range);
  if (!parsed) return null;
  if (!parseHostVersion(version)) return null;
  return parsed.sets.some((set) => set.every((c) => testComparator(version, c)));
}

/** Lowest version a range can accept: { version, exclusive } or null when unbounded below. */
export function rangeFloor(range) {
  const parsed = parseHostRange(range);
  if (!parsed) return null;
  let best = null;
  for (const set of parsed.sets) {
    let setFloor = null;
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

/** Highest version a range can accept: { version, exclusive } or null when unbounded above. */
export function rangeCeiling(range) {
  const parsed = parseHostRange(range);
  if (!parsed) return null;
  let best = null;
  for (const set of parsed.sets) {
    let setCeil = null;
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

/**
 * Read the declaration from a package.json object (never throws).
 * @param {unknown} pkg
 * @returns {{ host: string | null, features: Array<{ name: string, since: string }>, errors: string[] }}
 */
export function readHostCompatDeclaration(pkg) {
  const errors = [];
  const features = [];
  let host = null;
  const web = pkg && typeof pkg === "object" ? (/** @type {any} */ (pkg)).piWeb : undefined;
  if (web !== undefined && (typeof web !== "object" || web === null || Array.isArray(web))) {
    return { host, features, errors: ["piWeb must be an object"] };
  }
  const rawHost = web && typeof web === "object" ? web.host : undefined;
  if (rawHost !== undefined) {
    if (typeof rawHost !== "string" || !rawHost.trim()) errors.push("piWeb.host must be a non-empty version range string");
    else host = rawHost.trim();
  }
  const rawFeatures = web && typeof web === "object" ? web.hostFeatures : undefined;
  if (rawFeatures !== undefined) {
    if (typeof rawFeatures !== "object" || rawFeatures === null || Array.isArray(rawFeatures)) {
      errors.push("piWeb.hostFeatures must be an object mapping feature name → version");
    } else {
      for (const [name, since] of Object.entries(rawFeatures)) {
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

/**
 * Adjudicate an extension's declaration against the running host version.
 *
 * States: ok / host_too_old / host_too_new / invalid / missing(legacy) / unknown(host version unavailable).
 * `effectiveMin` is the max of the range floor and every `hostFeatures` since value —
 * the version the user must upgrade to before installing.
 *
 * @param {unknown} pkg package.json object (or null)
 * @param {unknown} hostVersion the running pi-web version
 */
export function hostCompatInfo(pkg, hostVersion) {
  const decl = readHostCompatDeclaration(pkg);
  const current = typeof hostVersion === "string" && parseHostVersion(hostVersion) ? hostVersion.trim() : null;
  const base = {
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

  // Effective lower bound: the stricter of the range floor and the feature floors.
  let effective = floor ? { version: floor.version, exclusive: floor.exclusive } : null;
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
  if (rangeOk && missingFeatures.length === 0) {
    return { ...base, state: "ok" };
  }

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