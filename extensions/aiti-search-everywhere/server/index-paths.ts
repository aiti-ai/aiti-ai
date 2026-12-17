/**
 * index-paths — where the session-manager index may live.
 *
 * Kept apart from prompt-history.ts so the query helpers stay dependency-free
 * for `node --test` (the shared paths module is a TS file under node_modules,
 * which Node's type stripping refuses to load).
 */
import { dataRoot, devWebRoot } from "@aiti-ai/ext-shared/paths";

/**
 * Index databases to try, most specific first. `PI_SM_INDEX_DB` is what the
 * running session-manager instance actually uses (the dev instance points it
 * at index-dev.sqlite), so it wins over the directory-derived defaults.
 */
export function indexDbCandidates(env: Record<string, string | undefined> = process.env, home?: string): string[] {
  const out: string[] = [];
  const push = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  };
  push(env.PI_SM_INDEX_DB);
  push(env.PI_SESSION_SEARCH_DB);
  const join = (root: string) => `${root.replace(/[\\/]+$/, "")}/session-manager/cache/index.sqlite`;
  push(join(dataRoot(env, home)));
  push(join(`${devWebRoot(env, home)}/data`));
  return out;
}
