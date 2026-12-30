/**
 * Third-party Pi MCP implementations that replace `builtin:mcp`.
 *
 * `pi-mcp-adapter` registers its own `/mcp` command and reads Pi's `mcp.json`
 * files; while it is installed and enabled, `-builtin:mcp` in settings is not
 * "MCP off". Detection is read-only: the SDK package manager resolves the
 * configured packages with `onMissing: skip` (nothing is installed or looked
 * up) and only package metadata is read.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { isRecord } from "./is-record.ts";

export const EXTERNAL_MCP_ADAPTER_PACKAGES = ["pi-mcp-adapter"] as const;

export interface McpExternalAdapter {
  /** npm/package name, also shown in the panel's notice. */
  packageName: string;
  /** The configured source (e.g. `npm:pi-mcp-adapter@7.0.1`). */
  source: string;
  /** Resolved package directory, for locating the adapter's public exports. */
  packageRoot?: string;
  /** Installed package version, when its manifest could be read. */
  version?: string;
}

function readPackageManifest(root: unknown): { name?: string; version?: string } {
  if (typeof root !== "string" || !root) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    if (!isRecord(parsed)) return {};
    return {
      ...(typeof parsed.name === "string" && parsed.name.trim() ? { name: parsed.name.trim() } : {}),
      ...(typeof parsed.version === "string" && parsed.version.trim() ? { version: parsed.version.trim() } : {}),
    };
  } catch {
    return {};
  }
}

function packageNameFromSource(source: unknown): string | undefined {
  if (typeof source !== "string") return undefined;
  const ref = source.trim().replace(/^npm:/, "");
  if (!ref || /^(git\+|git:|https?:|ssh:|file:)/i.test(ref)) return undefined;
  if (/^(?:[A-Za-z]:[\\/]|[\\/]|~[\\/]|\.{1,2}[\\/])/.test(ref)) return undefined;
  const versionAt = ref.indexOf("@", 1);
  return (versionAt === -1 ? ref : ref.slice(0, versionAt)) || undefined;
}

/** Enabled external MCP adapter, or undefined when none is configured. */
export async function detectExternalMcpAdapter(options: {
  agentDir: string;
  cwd?: string;
  projectTrusted: boolean;
}): Promise<McpExternalAdapter | undefined> {
  const cwd = options.cwd ?? options.agentDir;
  try {
    const settingsManager = SettingsManager.create(cwd, options.agentDir, {
      projectTrusted: options.projectTrusted,
    });
    const packageManager = new DefaultPackageManager({
      cwd,
      agentDir: options.agentDir,
      settingsManager,
    });
    const resolved = await packageManager.resolve(async () => "skip");
    for (const extension of resolved.extensions) {
      if (!extension.enabled) continue;
      const metadata = extension.metadata as
        | { origin?: string; source?: string; packageRoot?: string; baseDir?: string }
        | undefined;
      if (metadata?.origin !== "package") continue;
      const packageRoot = typeof metadata.packageRoot === "string"
        ? metadata.packageRoot
        : typeof metadata.baseDir === "string" ? metadata.baseDir : undefined;
      const manifest = readPackageManifest(packageRoot);
      const packageName = manifest.name ?? packageNameFromSource(metadata.source);
      if (packageName && (EXTERNAL_MCP_ADAPTER_PACKAGES as readonly string[]).includes(packageName)) {
        return {
          packageName,
          source: typeof metadata.source === "string" ? metadata.source : "",
          ...(packageRoot ? { packageRoot } : {}),
          ...(manifest.version ? { version: manifest.version } : {}),
        };
      }
    }
  } catch {
    /* detection is best-effort; a missing/unreadable package manager leaves MCP off */
  }
  return undefined;
}
