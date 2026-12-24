/**
 * Fallback version for CLIs that do not print one: walk up from the resolved
 * executable to its npm package.json. Only a fallback -- `--version` stays the
 * authoritative answer, since a launcher may run a copy from elsewhere.
 */
import { readJsonFile } from "./json.ts";
import { dirname, join } from "node:path";
import { isValidVersion, normalizeVersion } from "./version.ts";

export async function readPackageVersionFromPath(realPath: string, maxDepth = 4): Promise<string | null> {
  let dir = dirname(realPath);
  for (let depth = 0; depth < maxDepth; depth++) {
    const pkg = await readJsonFile<{ version?: unknown }>(join(dir, "package.json"));
    if (typeof pkg?.version === "string" && isValidVersion(pkg.version)) {
      return normalizeVersion(pkg.version);
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}
