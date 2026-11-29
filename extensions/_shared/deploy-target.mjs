/**
 * deploy-target.mjs · canonical "which pi-web trees to deploy" resolver for extension deploy scripts.
 *
 * Contract (identical to extensions/aiti-devtools/tools/deploy.mjs):
 *   (no flag)     → dev + prod trees (default rollout, matches every dual-write script)
 *   --prod        → prod tree only (~/.pi/web/extensions)
 *   --dev         → dev tree only  (~/.pi/web-dev/extensions)
 *   --prod --dev  → error (mutually exclusive)
 *
 * `scripts/deploy-all.mjs --prod|--dev` forwards the flag to every extension deploy script,
 * so `deploy-all --only <ext> --prod` writes the prod tree instead of being silently reduced
 * to a dev-only deploy when the child script has its own target handling.
 *
 * Usage:
 *   import { deployTrees } from "@aiti-ai/ext-shared/deploy-target";
 *   const trees = deployTrees("aiti-containers");   // [{ name, dir, repo }, …]
 */
import { homedir } from "node:os";
import { resolve } from "node:path";

/** Parse the target flags. Returns `{ target: "both"|"dev"|"prod" }` or `{ error }`. */
export function parseDeployTarget(argv = process.argv.slice(2)) {
  const prod = argv.includes("--prod");
  const dev = argv.includes("--dev");
  if (prod && dev) {
    return { error: "--prod and --dev are mutually exclusive (pass one, or neither for both trees)" };
  }
  return { target: prod ? "prod" : dev ? "dev" : "both" };
}

/** Deployed directory + its git repo for every tree the current flags select. */
export function deployTrees(extName, { argv = process.argv.slice(2), home = homedir() } = {}) {
  const parsed = parseDeployTarget(argv);
  if (parsed.error) throw new Error(parsed.error);
  const tree = (name) => {
    const repo = resolve(home, ".pi", name, "extensions");
    return { name: name === "web" ? "prod" : "dev", dir: resolve(repo, extName), repo };
  };
  const all = [tree("web-dev"), tree("web")];
  if (parsed.target === "dev") return all.filter((t) => t.name === "dev");
  if (parsed.target === "prod") return all.filter((t) => t.name === "prod");
  return all;
}
