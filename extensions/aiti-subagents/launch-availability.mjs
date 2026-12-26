/**
 * Where the human launch command may live. The web button is offered only when
 * the installed pi-subagents actually provides it, so this resolves every way
 * the package can be installed: the shared agent npm root, a legacy extension
 * directory, PI_SUBAGENTS_PACKAGE_DIR, or a local path in settings.packages
 * (for example `pi install ./dist-pkg`).
 */
import { existsSync } from "node:fs";
import path from "node:path";

const COMMAND_FILES = ["launch-command.js", "launch-command.ts"];
const NON_PATH_SPEC = /^(npm:|git:|https?:|ssh:)/i;

/**
 * @param {{ agentDir?: string, packageDir?: string, settings?: { packages?: unknown } }} [opts]
 */
export function launchCommandDirs({ agentDir, packageDir, settings } = {}) {
  const dirs = [];
  if (packageDir) dirs.push(path.join(packageDir, "src", "slash"));
  if (agentDir) {
    dirs.push(path.join(agentDir, "npm", "node_modules", "@aiti-ai", "pi-subagents", "src", "slash"));
    dirs.push(path.join(agentDir, "extensions", "subagent", "src", "slash"));
    const packages = Array.isArray(settings?.packages) ? settings.packages : [];
    for (const spec of packages) {
      if (typeof spec !== "string" || !spec.trim() || NON_PATH_SPEC.test(spec.trim())) continue;
      const root = path.isAbsolute(spec) ? spec : path.resolve(agentDir, spec);
      dirs.push(path.join(root, "src", "slash"));
    }
  }
  return [...new Set(dirs)];
}

/**
 * @param {{ agentDir?: string, packageDir?: string, settings?: { packages?: unknown }, exists?: (path: import("node:fs").PathLike) => boolean }} [opts]
 */
export function launchCommandAvailable({ agentDir, packageDir, settings, exists = existsSync } = {}) {
  return launchCommandDirs({ agentDir, packageDir, settings })
    .some((dir) => COMMAND_FILES.some((file) => exists(path.join(dir, file))));
}
