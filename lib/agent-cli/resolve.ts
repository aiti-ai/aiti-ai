/**
 * Turn per-provider CLI declarations into one entry per executable.
 *
 * Backends sharing an executable (or an interpreter + entry pair) must produce a
 * single check: two probes of the same file would report the same version twice
 * and two update buttons could race one install.
 */
import type { AgentCliDescriptor } from "../session/providers.ts";
import type { AgentCliReleaseSource, AgentCliUpdateSource } from "./types.ts";

export interface CliDeclaration {
  providerType: string;
  cli: AgentCliDescriptor;
}

export interface CliGroup {
  /** Aggregation key (case-folded program on Windows). */
  key: string;
  program: string;
  programArgs: string[];
  versionArgs: string[];
  parseVersion?: (output: string) => string | null;
  release?: AgentCliReleaseSource;
  update?: AgentCliUpdateSource;
  installHint?: string;
  managed: boolean;
  providerTypes: string[];
}

/** Trim quotes/space; Windows compares paths case-insensitively. */
export function normalizeProgram(program: string, platform: NodeJS.Platform = process.platform): string {
  const trimmed = String(program ?? "").trim().replace(/^"(.*)"$/, "$1");
  return platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

function first<T>(values: Array<T | undefined>): T | undefined {
  return values.find((value) => value !== undefined);
}

function firstSource<T extends { kind: string }>(values: Array<T | undefined>): T | undefined {
  return values.find((value) => value !== undefined && value.kind !== "none");
}

const hasItems = (value: readonly string[] | undefined): value is readonly string[] =>
  Array.isArray(value) && value.length > 0;

/** Group and merge declarations; order follows first appearance. */
export function groupCliDeclarations(
  declarations: readonly CliDeclaration[],
  platform: NodeJS.Platform = process.platform,
): CliGroup[] {
  const groups = new Map<string, CliGroup>();
  for (const { providerType, cli } of declarations) {
    if (!cli || !String(cli.program ?? "").trim()) continue;
    const key = normalizeProgram(cli.program, platform);
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        program: String(cli.program).trim(),
        programArgs: [],
        versionArgs: ["--version"],
        managed: false,
        providerTypes: [],
      };
      groups.set(key, group);
    }
    if (!group.providerTypes.includes(providerType)) group.providerTypes.push(providerType);
  }
  // Second pass so merging never depends on which provider happened to be first
  // for a field that only some declarations carry.
  for (const group of groups.values()) {
    const members = declarations.filter(
      ({ cli }) => cli && normalizeProgram(cli.program, platform) === group.key,
    );
    const descriptors = members.map(({ cli }) => cli);
    const programArgs = first(descriptors.map((d) => (hasItems(d.programArgs) ? [...d.programArgs] : undefined)));
    const versionArgs = first(descriptors.map((d) => (hasItems(d.versionArgs) ? [...d.versionArgs] : undefined)));
    const parseVersion = first(descriptors.map((d) => d.parseVersion));
    const release = firstSource(descriptors.map((d) => d.release));
    const update = firstSource(descriptors.map((d) => d.update));
    const installHint = first(descriptors.map((d) => d.installHint?.trim() || undefined));
    group.programArgs = programArgs ?? [];
    group.versionArgs = versionArgs ?? ["--version"];
    if (parseVersion) group.parseVersion = parseVersion;
    if (release) group.release = release;
    if (update) group.update = update;
    if (installHint) group.installHint = installHint;
    // Conservative: one declaration saying pi-web manages this copy is enough
    // to keep the updater away from it.
    group.managed = descriptors.some((d) => d.managed === true);
    group.providerTypes.sort();
  }
  return [...groups.values()];
}

/**
 * Re-group by real path once the filesystem has answered (symlinked shims for
 * the same CLI collapse into one entry). Unresolvable programs keep their
 * program key and are marked by the caller.
 */
export function regroupByRealPath(
  groups: readonly CliGroup[],
  realPathOf: (group: CliGroup) => string | null,
  platform: NodeJS.Platform = process.platform,
): Array<CliGroup & { realPath: string | null }> {
  const merged = new Map<string, CliGroup & { realPath: string | null }>();
  for (const group of groups) {
    const realPath = realPathOf(group);
    const key = realPath ? normalizeProgram(realPath, platform) : group.key;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { ...group, key, realPath });
      continue;
    }
    existing.providerTypes = [...new Set([...existing.providerTypes, ...group.providerTypes])].sort();
    existing.managed = existing.managed || group.managed;
    existing.release ??= group.release;
    existing.update ??= group.update;
    existing.installHint ??= group.installHint;
    existing.parseVersion ??= group.parseVersion;
  }
  return [...merged.values()];
}
