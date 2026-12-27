/**
 * deploy-target.mjs · canonical "which pi-web trees to deploy" resolver for extension deploy scripts.
 *
 * Contract (identical to extensions/aiti-devtools/tools/deploy.mjs):
 *   (no flag)     → dev + prod trees (default rollout, matches every dual-write script)
 *   --prod        → prod tree only
 *   --dev         → dev tree only
 *   --prod --dev  → error (mutually exclusive)
 *
 * Tree locations honour the directory environment variables (same semantics as
 * @aiti-ai/ext-shared/paths, inlined here on purpose: deploy scripts run on plain `node`
 * and must not depend on the TypeScript shared module):
 *   prod extensions  PI_WEB_EXTENSIONS_DIR            > ~/.pi/web/extensions
 *   dev  extensions  ~/.pi/<devSuffix>/extensions     (devSuffix = web-<PI_WEB_DEV_DIR> | web-dev)
 *
 * `scripts/deploy-all.mjs --prod|--dev` forwards the flag to every extension deploy script,
 * so `deploy-all --only <ext> --prod` writes the prod tree instead of being silently reduced
 * to a dev-only deploy when the child script has its own target handling.
 *
 * Usage:
 *   import { deployTrees, prodExtensionsRepo } from "@aiti-ai/ext-shared/deploy-target";
 *   const trees = deployTrees("aiti-containers");   // [{ name, dir, repo }, …]
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const nonEmpty = (value) => {
  const trimmed = (value || "").trim();
  return trimmed ? trimmed : undefined;
};

/** `~/.pi/web` or `~/.pi/web-<PI_WEB_DEV_DIR>`. */
export function devRootSuffix(env = process.env) {
  const tag = nonEmpty(env.PI_WEB_DEV_DIR);
  return tag ? `web-${tag}` : "web-dev";
}

/** `~/.pi/web` (production web root). */
export function prodWebRoot(env = process.env, home = homedir()) {
  return join(home, ".pi", "web");
}

/** `~/.pi/web-dev` or `~/.pi/web-<PI_WEB_DEV_DIR>`. */
export function devWebRoot(env = process.env, home = homedir()) {
  return join(home, ".pi", devRootSuffix(env));
}

/** Production extension layer (PI_WEB_EXTENSIONS_DIR override included). */
export function prodExtensionsRepo(env = process.env, home = homedir()) {
  return nonEmpty(env.PI_WEB_EXTENSIONS_DIR) ?? join(home, ".pi", "web", "extensions");
}

/** Dev extension layer. */
export function devExtensionsRepo(env = process.env, home = homedir()) {
  return join(devWebRoot(env, home), "extensions");
}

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
export function deployTrees(extName, { argv = process.argv.slice(2), home = homedir(), env = process.env } = {}) {
  const parsed = parseDeployTarget(argv);
  if (parsed.error) throw new Error(parsed.error);
  const tree = (name, repo) => ({ name, repo, dir: resolve(repo, extName) });
  const all = [
    tree("dev", devExtensionsRepo(env, home)),
    tree("prod", prodExtensionsRepo(env, home)),
  ];
  if (parsed.target === "dev") return all.filter((t) => t.name === "dev");
  if (parsed.target === "prod") return all.filter((t) => t.name === "prod");
  return all;
}
