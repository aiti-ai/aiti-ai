/**
 * Revoked extension versions — the auto-heal side of a bad release.
 *
 * Why: a package can be broken the moment it is published (0.1.6 shipped a client bundle with an
 * unbound identifier, so the panel threw on open). Users who already had the broken version have
 * no reason to look for an update, and the shared-deps reconcile only satisfies version FLOORS —
 * it never upgrades a version that already satisfies its range. So a broken install can sit there
 * forever.
 *
 * The contract, in order of authority:
 *   1. `extensions.json` published by the docs site (the extension catalog) — the batch source.
 *      Reading one file at startup beats one registry round-trip per installed extension.
 *   2. `revoked-extensions.json` shipped next to this module — the offline snapshot, versioned
 *      with the release so a fresh install with no network still heals.
 *   3. `npm deprecate` metadata — consulted per extension when that extension is installed or
 *      upgraded (a single packument fetch is cheap there, and it cannot be stale).
 *
 * Everything here is pure or injected: the caller supplies the registry/installer side effects so
 * this module stays unit-testable and never touches the network on import.
 */

/**
 * One broken version entry. Each version carries its own reason: a package can be broken twice for
 * two different causes (a bad bundle in 0.1.6, a broken migration in 0.1.8), and the log line for a
 * heal should name the cause of the version actually installed.
 */
export interface BrokenVersion {
  version: string;
  reason?: string;
}

/** One revoked record: which installed versions are broken and what fixes them. */
export interface RevokedRecord {
  id: string;
  /** Exact versions known to be broken (no ranges: an exact match is what we can trust). */
  brokenVersions: BrokenVersion[];
  /** The version that carries the fix. Without it we cannot heal — only report. */
  fixedIn?: string;
  /** Diagnostics only: where this record came from (snapshot | catalog | deprecate). */
  source?: string;
}

/** An install to run: replace `from` with `to`. */
export interface HealAction {
  id: string;
  from: string;
  to: string;
  reason?: string;
}

export interface HealPlanInput {
  records: RevokedRecord[];
  /** Installed extension versions, keyed by id (registry status `extensions` map). */
  installed: Record<string, { version?: string; source?: string; enabled?: boolean }>;
  /** Attempts already made, keyed by id → versions we must never retry. */
  tried: Record<string, string[]>;
  /**
   * Whether the caller is allowed to replace this entry (user-root registry install, enabled,
   * no explicit pin). Auto-heal never touches development, bundled or pi-plugin copies.
   */
  healable?: (id: string, entry: { version?: string; source?: string; enabled?: boolean }) => boolean;
}

/** Compare two dotted versions (no semver syntax here: our packages are plain X.Y.Z[-suffix]). */
export function versionGt(a: string, b: string): boolean {
  const split = (v: string) => String(v).split("-")[0].split(".").map((n) => Number(n) || 0);
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < 3; i++) {
    const av = x[i] ?? 0;
    const bv = y[i] ?? 0;
    if (av !== bv) return av > bv;
  }
  // Same core: a bare version beats a suffixed one ("0.22.1" > "0.22.1-aiti.1"); among suffixed
  // builds the trailing counter decides. Mirrors the dpkg-style ordering the app uses.
  const suffix = (v: string) => {
    const m = /-([a-z]+)\.(\d+)$/i.exec(String(v));
    return m ? { name: m[1].toLowerCase(), n: Number(m[2]) } : null;
  };
  const sa = suffix(a);
  const sb = suffix(b);
  if (!sa && sb) return true;
  if (sa && !sb) return false;
  if (sa && sb) return sa.n > sb.n;
  return false;
}

/**
 * Normalize a raw `brokenVersions` value into entries. Accepts the documented object form
 * (`{ version, reason }`) and, defensively, a bare version string — older/looser catalog data
 * should still heal instead of being silently ignored.
 */
export function normalizeBrokenVersions(raw: unknown): BrokenVersion[] {
  if (!Array.isArray(raw)) return [];
  const out: BrokenVersion[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    let version = "";
    let reason: string | undefined;
    if (typeof item === "string") {
      version = item.trim();
    } else if (item && typeof item === "object") {
      const obj = item as { version?: unknown; reason?: unknown };
      version = typeof obj.version === "string" ? obj.version.trim() : "";
      reason = typeof obj.reason === "string" && obj.reason.trim() ? obj.reason.trim() : undefined;
    }
    if (!version || seen.has(version)) continue;
    seen.add(version);
    out.push({ version, ...(reason ? { reason } : {}) });
  }
  return out;
}

/**
 * Decide what to heal. Pure: no I/O, no clock.
 *
 * Rules (each one exists because the naive version bites):
 *   · exact version membership only — a range would match versions we never tested;
 *   · `fixedIn` must exist and be strictly newer — we never downgrade and never guess;
 *   · one attempt per (id, version) — a broken fix must not turn into an install loop;
 *   · `healable` vetoes dev copies, disabled entries and explicitly pinned sources.
 */
export function planHeal(input: HealPlanInput): HealAction[] {
  const merged = mergeRecords(input.records);
  const actions: HealAction[] = [];
  for (const rec of merged) {
    const entry = input.installed[rec.id];
    const from = entry?.version;
    if (!from) continue;
    const broken = rec.brokenVersions.find((b) => b.version === from);
    if (!broken) continue;
    if (!rec.fixedIn || !versionGt(rec.fixedIn, from)) continue;
    if ((input.tried[rec.id] ?? []).includes(from)) continue;
    if (input.healable && !input.healable(rec.id, entry)) continue;
    actions.push({ id: rec.id, from, to: rec.fixedIn, ...(broken.reason ? { reason: broken.reason } : {}) });
  }
  // Stable order keeps logs and tests deterministic.
  actions.sort((a, b) => a.id.localeCompare(b.id));
  return actions;
}

/** Shape of the docs-site catalog we consume (`/extensions.json`). */
interface CatalogEntry {
  id?: unknown;
  brokenVersions?: unknown;
  fixedIn?: unknown;
}

/**
 * Read revoked records out of the published extension catalog. Unknown fields are ignored, so a
 * newer catalog stays readable by an older extman; entries without `brokenVersions` are skipped.
 */
export function recordsFromCatalog(catalog: unknown): RevokedRecord[] {
  const list = (catalog as { extensions?: unknown })?.extensions;
  if (!Array.isArray(list)) return [];
  const out: RevokedRecord[] = [];
  for (const raw of list as CatalogEntry[]) {
    const id = typeof raw?.id === "string" ? raw.id.trim() : "";
    const brokenVersions = normalizeBrokenVersions(raw?.brokenVersions);
    if (!id || brokenVersions.length === 0) continue;
    out.push({
      id,
      brokenVersions,
      ...(typeof raw.fixedIn === "string" && raw.fixedIn.trim() ? { fixedIn: raw.fixedIn.trim() } : {}),
      source: "catalog",
    });
  }
  return out;
}

/** Merge sources with later entries winning per id (call with snapshot, then catalog). */
export function mergeRecords(...sources: RevokedRecord[][]): RevokedRecord[] {
  const byId = new Map<string, RevokedRecord>();
  for (const list of sources) {
    for (const rec of list) {
      const prev = byId.get(rec.id);
      if (!prev) {
        byId.set(rec.id, { ...rec, brokenVersions: rec.brokenVersions.map((b) => ({ ...b })) });
        continue;
      }
      // Union the broken versions (a snapshot + catalog overlap is normal); the reason of the
      // newer record wins for the same version, and `fixedIn` never moves backwards.
      const versions = new Map(prev.brokenVersions.map((b) => [b.version, b] as const));
      for (const b of rec.brokenVersions) versions.set(b.version, { ...versions.get(b.version), ...b });
      const fixedIn =
        rec.fixedIn && (!prev.fixedIn || versionGt(rec.fixedIn, prev.fixedIn)) ? rec.fixedIn : prev.fixedIn;
      byId.set(rec.id, {
        id: rec.id,
        brokenVersions: [...versions.values()],
        ...(fixedIn ? { fixedIn } : {}),
        source: rec.source ?? prev.source,
      });
    }
  }
  return [...byId.values()];
}

/**
 * Read deprecation state for one package out of its packument.
 *
 * `npm deprecate` is the registry-native signal: it is visible to any npm client, survives offline
 * (a cached packument keeps it), and needs no new protocol file. We consult it for the single
 * extension being installed/upgraded — a batch pass over every installed extension would cost one
 * registry round-trip each, which is why the catalog is the batch source.
 *
 * A deprecation message is free text, so the "fixed in X" hint is parsed out of it when present;
 * without a hint the version is still reported (just not auto-healed).
 */
export function deprecationRecords(id: string, packument: unknown): RevokedRecord[] {
  const versions = (packument as { versions?: Record<string, { deprecated?: unknown }> })?.versions;
  if (!versions || typeof versions !== "object") return [];
  const broken: BrokenVersion[] = [];
  let fixedIn: string | undefined;
  for (const [version, manifest] of Object.entries(versions)) {
    const dep = manifest?.deprecated;
    if (typeof dep !== "string" || !dep.trim()) continue;
    broken.push({ version, reason: dep.trim().slice(0, 300) });
    const hint = /\b(?:fixed in|use|upgrade to)\s+v?(\d+\.\d+\.\d+(?:-[a-z]+\.\d+)?)/i.exec(dep);
    if (hint && !fixedIn) fixedIn = hint[1];
  }
  if (broken.length === 0) return [];
  return [{ id, brokenVersions: broken, ...(fixedIn ? { fixedIn } : {}), source: "deprecate" }];
}

/** Persisted attempt log so one broken fix cannot become an install loop. */
export interface HealState {
  version: 1;
  tried: Record<string, string[]>;
}

export function emptyState(): HealState {
  return { version: 1, tried: {} };
}

export function parseState(raw: unknown): HealState {
  const tried: Record<string, string[]> = {};
  const source = (raw as HealState | null)?.tried;
  if (source && typeof source === "object" && !Array.isArray(source)) {
    for (const [id, versions] of Object.entries(source)) {
      if (!Array.isArray(versions)) continue;
      const kept = versions.filter((v): v is string => typeof v === "string" && v.length > 0);
      if (kept.length > 0) tried[id] = kept;
    }
  }
  return { version: 1, tried };
}

export function recordTried(state: HealState, id: string, version: string): HealState {
  const versions = new Set(state.tried[id] ?? []);
  versions.add(version);
  return { version: 1, tried: { ...state.tried, [id]: [...versions] } };
}

export interface HealRunResult {
  actions: HealAction[];
  healed: string[];
  failed: { id: string; error: string }[];
}

/**
 * Execute a heal plan. Every side effect is injected: `install` replaces the extension (the
 * extman installer + shared-deps reconcile + registry reload), `backup` copies the current
 * directory aside, `persist` writes the attempt log after each id (so a crash mid-way does not
 * retry the same version).
 */
export async function runHeal(opts: {
  actions: HealAction[];
  install: (action: HealAction) => Promise<void>;
  backup?: (action: HealAction) => void;
  persist?: (action: HealAction) => void;
  log?: (line: string) => void;
}): Promise<HealRunResult> {
  const result: HealRunResult = { actions: opts.actions, healed: [], failed: [] };
  for (const action of opts.actions) {
    try {
      opts.backup?.(action);
      opts.persist?.(action);
      await opts.install(action);
      result.healed.push(action.id);
      opts.log?.(`auto-heal: ${action.id} ${action.from} -> ${action.to}${action.reason ? ` (${action.reason})` : ""}`);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      result.failed.push({ id: action.id, error });
      opts.log?.(`auto-heal: ${action.id} ${action.from} -> ${action.to} FAILED: ${error}`);
    }
  }
  return result;
}