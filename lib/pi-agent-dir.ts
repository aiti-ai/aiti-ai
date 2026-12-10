/**
 * Canonical resolution of pi's own directories (agent dir, model registry, TUI bridge
 * registry, agent-starter state).
 *
 * pi resolves `PI_CODING_AGENT_DIR` through its `getAgentDir()` → `normalizePath()`:
 * Windows shell drive paths first, then `~`, then `file:` URLs; the value is not
 * trimmed. This module mirrors that exactly once, so the host does not grow six
 * slightly different copies (which is what happened before: some call sites skipped
 * `~` expansion or the Windows drive conversion, so an isolated instance pointed at a
 * different directory in different features).
 *
 * Extensions resolve the same paths through `@aiti-ai/ext-shared/paths` (no host
 * import from the extension layer); `lib/pi-agent-dir.test.mjs` and
 * `extensions/_shared/paths.test.mjs` share the same expectation table.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** pi's `normalizePath()` for user-supplied directory values. */
export function normalizePiPath(
  input: string,
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  let configured = input;
  if (platform === "win32") configured = windowsShellPath(configured);
  if (configured === "~") return home;
  if (configured.startsWith("~/") || (platform === "win32" && configured.startsWith("~\\"))) {
    return join(home, configured.slice(2));
  }
  if (/^file:\/\//.test(configured)) {
    // Same guard as the shared resolver: an unexpressible URL is passed through instead of throwing.
    try {
      return fileURLToPath(configured);
    } catch {
      return configured;
    }
  }
  return configured;
}

/** pi's `normalizeWindowsShellPath()`: `/c/x`, `/mnt/c/x`, `/cygdrive/c/x` → `C:\x`. */
export function windowsShellPath(path: string): string {
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) return path;
  const match = path.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
  if (!match) return path;
  return `${match[1].toUpperCase()}:\\${match[2]?.replaceAll("/", "\\") ?? ""}`;
}

/**
 * pi agent directory (global settings.json, credentials, sessions). Resolved here
 * instead of through the SDK because instrumentation-time imports of the SDK cost
 * about a second of startup time.
 */
export function defaultAgentDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const configured = env.PI_CODING_AGENT_DIR;
  return configured ? normalizePiPath(configured, home) : join(home, ".pi", "agent");
}

/** pi's model registry: PI_MODELS_JSON / PI_MODELS_CONFIG_PATH > <agentDir>/models.json. */
export function piModelsJsonPath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const explicit = env.PI_MODELS_JSON?.trim() || env.PI_MODELS_CONFIG_PATH?.trim();
  return explicit || join(defaultAgentDir(env, home), "models.json");
}

/** TUI bridge registry (live session → socket map): PI_BRIDGE_REGISTRY > <agentDir>/bridge-registry.json. */
export function piBridgeRegistryPath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return env.PI_BRIDGE_REGISTRY?.trim() || join(defaultAgentDir(env, home), "bridge-registry.json");
}

/** agent-starter state: PI_AGENT_STARTER_DIR > <agentDir>/agent-starter. */
export function piAgentStarterDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return env.PI_AGENT_STARTER_DIR?.trim() || join(defaultAgentDir(env, home), "agent-starter");
}
