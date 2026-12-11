/**
 * ext-conflicts — the generic "conflicting plugin" disable mechanism.
 *
 * Extensions declare, in their manifest (PiWebExtension.conflicts), third-party
 * extension/package identifiers that conflict with their functionality and must be disabled;
 * when the platform assembles the SDK extension loading result (LoadExtensionsResult), any
 * extension whose identifier matches is removed entirely (not initialized).
 *
 * Typical use case (the subagents extension): it declares conflicts: ["pi-subagents"] — the
 * upstream pi-subagents package a user installs manually and the platform's bundled fork both
 * register subagent tools under the same names, a double-registration conflict; the fork is a
 * complete drop-in replacement, so the upstream package is always disabled.
 *
 * Matching rules (conservative, avoids false positives):
 *   - Identifiers are compared exactly against the SDK extension's **npm package name**
 *     (full scoped name, e.g. "@scope/fork-pkg" ≠ "fork-pkg");
 *   - Only extensions with a resolvable source participate in matching (locally
 *     path-installed extensions without a source are not covered for now);
 *   - Declarers live in the pi-web extension system, naturally isolated from the SDK loading
 *     result, so there is no self-consumption problem.
 * No polling: called only on the extension-load-result assembly path (session creation).
 */

import type { LoadExtensionsResult } from "@earendil-works/pi-coding-agent";

/** Minimal registry shape (dependency-injected; the real implementation is ExtRegistryImpl in lib/ext/registry). */
export interface ConflictsRegistryProbe {
  all(): Array<{ ext: { conflicts?: string[] } }>;
}

/** Parse the package name from an npm/git style source: "npm:@scope/name@1.2" → "@scope/name"; "git:foo" → "foo". */
export function sourcePackageName(source: string): string {
  let s = source.replace(/^[a-z]+:/i, "");
  s = s.split("#")[0];
  if (s.startsWith("@")) {
    const at = s.indexOf("@", 1);
    return at === -1 ? s : s.slice(0, at);
  }
  const at = s.indexOf("@");
  return at === -1 ? s : s.slice(0, at);
}

/** Scoped package name within a path ("…/node_modules/@scope/name/…" → "@scope/name"); null if none. */
export function pathScopedPackageName(path: string): string | null {
  const segments = path.replaceAll("\\", "/").split("/");
  for (let i = 0; i < segments.length - 1; i++) {
    if (segments[i].startsWith("@") && segments[i + 1]) return `${segments[i]}/${segments[i + 1]}`;
  }
  return null;
}

/** Collect conflict identifiers declared by all loaded pi-web extensions (deduplicated, order-preserving). */
export function collectExtensionConflicts(registry: ConflictsRegistryProbe): string[] {
  const out: string[] = [];
  try {
    for (const loaded of registry.all()) {
      for (const c of loaded.ext.conflicts ?? []) {
        const id = String(c ?? "").trim();
        if (id && !out.includes(id)) out.push(id);
      }
    }
  } catch { /* registry unavailable → no conflict declarations */ }
  return out;
}

/**
 * Disable extensions declared as conflicting when assembling the SDK extension loading result.
 * @param base  SDK extension loading result
 * @param registry  pi-web extension registry (source of declarations); returned as-is when unavailable
 */
export function disableConflictingExtensions(
  base: LoadExtensionsResult,
  registry?: ConflictsRegistryProbe,
): LoadExtensionsResult {
  if (!registry) return base;
  const conflicts = collectExtensionConflicts(registry);
  if (conflicts.length === 0) return base;

  const blocked = (extension: LoadExtensionsResult["extensions"][number]): boolean => {
    const viaSource = sourcePackageName(extension.sourceInfo?.source ?? "");
    if (viaSource && conflicts.includes(viaSource)) return true;
    const viaPath = pathScopedPackageName(extension.resolvedPath ?? extension.path ?? "");
    if (viaPath && conflicts.includes(viaPath)) return true;
    return false;
  };

  const removed = new Set<string>();
  for (const extension of base.extensions) {
    if (blocked(extension)) removed.add(extension.path);
  }
  if (removed.size === 0) return base;

  return {
    ...base,
    extensions: base.extensions.filter((extension) => !removed.has(extension.path)),
    errors: base.errors.filter((error) => !removed.has(error.path)),
  };
}

/**
 * Drop the aiti bridge connector from an IN-PROCESS session's extension load result.
 *
 * In-process pi sessions (the default provider, running inside this server) get the bridge
 * tools from the aiti-devtools pi-web extension's agent hook — `server.agent.agentTools`
 * contributes them as SDK `customTools`, and `onAgentSession` does the bridge registration /
 * event subscription. A spawned `pi --mode rpc` child (aiti-pi-agent provider) cannot receive
 * customTools across the process boundary, so it loads the connector bundle that ships inside
 * the pi-web-bridge package (`@aiti-ai/pi-web-bridge` → pi.extensions → `dist/aiti-devtools-pi.js`)
 * and registers those tools itself.
 *
 * Loading BOTH faces in one session registers every `aiti_*` tool twice (second registration
 * loses to "Tool ... conflicts with ...", one bridge agent key gets shadowed) and opens a
 * second agent connection. The connector's own load guard stands down on PI_WEB_* env unless
 * AITI_BRIDGE_URL says the process belongs to a specific bridge, but that is an env heuristic:
 * a server started from a shell that exports AITI_BRIDGE_URL would double-register. The host
 * knows structurally whether it injected the tools, so exclude the connector here — spawned
 * children never run this code (they load their own extensions from settings).
 */
export function dropAitiBridgeConnectorExtension(base: LoadExtensionsResult): LoadExtensionsResult {
  const isConnector = (extension: LoadExtensionsResult["extensions"][number]): boolean =>
    /(^|\/)aiti-devtools-pi\.(?:ts|js|mjs)$/.test((extension.resolvedPath ?? extension.path ?? "").replaceAll("\\", "/"));
  const dropped = new Set(base.extensions.filter(isConnector).map((extension) => extension.path));
  if (dropped.size === 0) return base;
  return {
    ...base,
    extensions: base.extensions.filter((extension) => !dropped.has(extension.path)),
    errors: base.errors.filter((error) => !dropped.has(error.path)),
  };
}
