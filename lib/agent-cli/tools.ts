/**
 * Locate package-manager tools for update plans.
 *
 * A pi-web service often runs with a narrower PATH than the user's shell
 * (systemd), so a tool that exists is still looked up in its usual install
 * folders before giving up and showing a manual command.
 */
import { accessSync, constants } from "node:fs";
import { join } from "node:path";
import type { UpdatePlanTools } from "./plan.ts";

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Find `name` on PATH, then in common per-user / per-platform install dirs. */
export function findTool(
  name: string,
  opts: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; home?: string } = {},
): string | undefined {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? env.HOME ?? env.USERPROFILE ?? "";
  const sep = platform === "win32" ? ";" : ":";
  const exts = platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean) : [""];
  const dirs = [
    ...(env.PATH ?? "").split(sep).filter(Boolean),
    ...(home
      ? platform === "win32"
        ? [join(home, "AppData", "Roaming", "npm"), join(home, ".bun", "bin")]
        : [join(home, ".npm-global", "bin"), join(home, ".local", "bin"), join(home, ".bun", "bin")]
      : []),
    ...(platform === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin"] : []),
    "/usr/local/bin",
    "/usr/bin",
  ];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      if (executable(candidate)) return candidate;
    }
  }
  return undefined;
}

export function findUpdateTools(env: NodeJS.ProcessEnv = process.env): UpdatePlanTools {
  const tools: UpdatePlanTools = {};
  const npm = findTool("npm", { env });
  if (npm) tools.npm = npm;
  const bun = findTool("bun", { env });
  if (bun) tools.bun = bun;
  const brew = findTool("brew", { env });
  if (brew) tools.brew = brew;
  return tools;
}
