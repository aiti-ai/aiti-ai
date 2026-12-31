import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { parseMcpJsonc } from "./mcp-jsonc.ts";
import { mergeAdapterEntry } from "./mcp-backend.ts";
import { isRecord } from "./is-record.ts";
import { isPathWithinRoots, resolveRealRoots } from "./path-security.ts";

/**
 * Read-only provenance for a listed pi-mcp-adapter server: which direct config
 * layer last set each top-level field. Imports/plugins/package servers are not
 * parsed here; fields not found in the direct layers show as "other" in the
 * panel. No env/header/token values ever leave this module.
 */

export interface AdapterFieldSourceOptions {
  name: string;
  agentDir: string;
  homeDir?: string;
  cwd?: string;
  allowedRoots?: Set<string>;
  scope?: "global" | "project";
}

interface SourceLayer {
  id: string;
  path: string;
  kind: "adapter" | "pi";
}

function translatePiForSource(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw };
  delete out.type;
  delete out.exposure;
  delete out.toolExposure;
  if (raw.enabled === false) out.disabled = true;
  delete out.enabled;
  if (typeof raw.timeout === "number" && raw.timeout > 0) out.requestTimeoutMs = raw.timeout * 1000;
  delete out.timeout;
  if (raw.exposure === "hidden") out.disabled = true;
  else if (raw.exposure === "direct") out.directTools = true;
  else if (raw.exposure === "deferred") out.directTools = "search";
  else if (raw.exposure === "codemode") delete out.directTools;
  if (isRecord(raw.toolExposure)) {
    const hidden: string[] = [];
    const direct: string[] = [];
    for (const [tool, value] of Object.entries(raw.toolExposure)) {
      if (value === "hidden") hidden.push(tool);
      else if (value === "direct") direct.push(tool);
    }
    if (hidden.length > 0) out.excludeTools = hidden;
    if (direct.length > 0 && raw.exposure !== "direct") out.directTools = direct;
  }
  return out;
}

function readLayerEntry(layer: SourceLayer, name: string, allowedRoots: Set<string> | undefined, project: boolean): Record<string, unknown> | undefined {
  if (!existsSync(layer.path)) return undefined;
  if (project && allowedRoots) {
    try {
      if (!isPathWithinRoots(realpathSync(layer.path), resolveRealRoots(allowedRoots))) return undefined;
    } catch {
      return undefined;
    }
  }
  try {
    const parsed = parseMcpJsonc(readFileSync(layer.path, "utf8"));
    if (!isRecord(parsed)) return undefined;
    const servers = isRecord(parsed.mcpServers) ? parsed.mcpServers : parsed["mcp-servers"];
    if (!isRecord(servers)) return undefined;
    const entry = servers[name];
    if (!isRecord(entry)) return undefined;
    return layer.kind === "pi" ? translatePiForSource(entry) : entry;
  } catch {
    return undefined;
  }
}

export function adapterFieldSources(options: AdapterFieldSourceOptions): Record<string, string> {
  const homeDir = options.homeDir ?? homedir();
  const globalLayers: SourceLayer[] = [
    { id: "shared-global", path: join(homeDir, ".config", "mcp", "mcp.json"), kind: "adapter" },
    { id: "agents-global", path: join(homeDir, ".agents", "mcp.json"), kind: "adapter" },
    { id: "agents-nested-global", path: join(homeDir, ".agents", "mcp", "mcp.json"), kind: "adapter" },
    { id: "pi-mcp-global", path: join(options.agentDir, "mcp.json"), kind: "pi" },
    { id: "pi-global", path: join(options.agentDir, "mcp-adapter.json"), kind: "adapter" },
  ];
  const projectLayers: SourceLayer[] = options.cwd && options.scope !== "global"
    ? [
      { id: "shared-project", path: join(options.cwd, ".mcp.json"), kind: "adapter" },
      { id: "pi-mcp-project", path: join(options.cwd, CONFIG_DIR_NAME, "mcp.json"), kind: "pi" },
      { id: "pi-project", path: join(options.cwd, CONFIG_DIR_NAME, "mcp-adapter.json"), kind: "adapter" },
    ]
    : [];
  const layers = [...globalLayers, ...projectLayers].map((layer) => ({
    ...layer,
    project: projectLayers.includes(layer),
  }));
  let merged: unknown;
  const sources: Record<string, string> = {};
  for (const layer of layers) {
    const entry = readLayerEntry(layer, options.name, options.allowedRoots, layer.project);
    if (!entry) continue;
    const next = merged === undefined ? entry : mergeAdapterEntry(merged, entry);
    for (const key of Object.keys(entry)) sources[key] = layer.id;
    if (isRecord(next)) {
      for (const key of Object.keys(sources)) {
        if (!Object.hasOwn(next, key)) delete sources[key];
      }
    }
    merged = next;
  }
  return sources;
}


export interface AdapterLowerLayerState {
  exists: boolean;
  disabled: boolean;
}

/** State of a server in the layers strictly below the target adapter file. */
export function adapterLowerLayerState(options: {
  name: string;
  agentDir: string;
  homeDir?: string;
  cwd?: string;
  allowedRoots?: Set<string>;
  backend: "pi" | "pi-mcp-adapter" | "pi-mcp-adapter-shared";
  scope: "global" | "project";
}): AdapterLowerLayerState {
  const homeDir = options.homeDir ?? homedir();
  const globals: SourceLayer[] = [
    { id: "shared-global", path: join(homeDir, ".config", "mcp", "mcp.json"), kind: "adapter" },
    { id: "agents-global", path: join(homeDir, ".agents", "mcp.json"), kind: "adapter" },
    { id: "agents-nested-global", path: join(homeDir, ".agents", "mcp", "mcp.json"), kind: "adapter" },
    { id: "pi-mcp-global", path: join(options.agentDir, "mcp.json"), kind: "pi" },
    { id: "pi-global", path: join(options.agentDir, "mcp-adapter.json"), kind: "adapter" },
  ];
  let layers: Array<SourceLayer & { project: boolean }>;
  if (options.scope === "global") {
    layers = options.backend === "pi-mcp-adapter"
      ? globals.filter((layer) => layer.id !== "pi-global").map((layer) => ({ ...layer, project: false }))
      : [];
  } else if (options.backend === "pi-mcp-adapter") {
    if (!options.cwd) return { exists: false, disabled: false };
    layers = [
      ...globals.map((layer) => ({ ...layer, project: false })),
      { id: "shared-project", path: join(options.cwd, ".mcp.json"), kind: "adapter" as const, project: true },
      { id: "pi-mcp-project", path: join(options.cwd, CONFIG_DIR_NAME, "mcp.json"), kind: "pi" as const, project: true },
    ];
  } else {
    layers = globals.map((layer) => ({ ...layer, project: false }));
  }
  let merged: unknown;
  for (const layer of layers) {
    const entry = readLayerEntry(layer, options.name, options.allowedRoots, layer.project);
    if (!entry) continue;
    merged = merged === undefined ? entry : mergeAdapterEntry(merged, entry);
  }
  return { exists: merged !== undefined, disabled: isRecord(merged) && merged.disabled === true };
}


/** Which direct layer last set each top-level adapter setting (settings merge shallowly). */
export function adapterSettingSources(options: {
  agentDir: string;
  homeDir?: string;
  cwd?: string;
  allowedRoots?: Set<string>;
  scope?: "global" | "project";
}): Record<string, string> {
  const homeDir = options.homeDir ?? homedir();
  const globalLayers: SourceLayer[] = [
    { id: "shared-global", path: join(homeDir, ".config", "mcp", "mcp.json"), kind: "adapter" },
    { id: "agents-global", path: join(homeDir, ".agents", "mcp.json"), kind: "adapter" },
    { id: "agents-nested-global", path: join(homeDir, ".agents", "mcp", "mcp.json"), kind: "adapter" },
    { id: "pi-global", path: join(options.agentDir, "mcp-adapter.json"), kind: "adapter" },
  ];
  const projectLayers: SourceLayer[] = options.cwd && options.scope !== "global"
    ? [
      { id: "shared-project", path: join(options.cwd, ".mcp.json"), kind: "adapter" },
      { id: "pi-project", path: join(options.cwd, CONFIG_DIR_NAME, "mcp-adapter.json"), kind: "adapter" },
    ]
    : [];
  const layers = [...globalLayers, ...projectLayers].map((layer) => ({
    ...layer,
    project: projectLayers.includes(layer),
  }));
  const sources: Record<string, string> = {};
  for (const layer of layers) {
    if (!existsSync(layer.path)) continue;
    if (layer.project && options.allowedRoots) {
      try {
        if (!isPathWithinRoots(realpathSync(layer.path), resolveRealRoots(options.allowedRoots))) continue;
      } catch {
        continue;
      }
    }
    try {
      const parsed = parseMcpJsonc(readFileSync(layer.path, "utf8"));
      if (!isRecord(parsed) || !isRecord(parsed.settings)) continue;
      for (const key of Object.keys(parsed.settings)) sources[key] = layer.id;
    } catch {
      // Invalid layer ignored; probe/listing reports its problem.
    }
  }
  return sources;
}
