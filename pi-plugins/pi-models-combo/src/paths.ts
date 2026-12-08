/**
 * Directory resolution for pi-models-combo — the ONLY place in this package that
 * touches the pi home layout (gate: check-hardcoded-home-paths).
 *
 * A standalone publishable plugin cannot import the host resolver
 * (@aiti-ai/ext-shared/paths lives with the extensions), so the same precedence is
 * inlined here: explicit env → legacy PI_DIR → platform home. Every consumer imports
 * from this file instead of building ".pi" paths itself.
 */
import path from "node:path";

/** The pi agent data dir (where sessions/, models.json, model-usage/ live). */
export function agentDir(): string {
  if (process.env.PI_CODING_AGENT_DIR) return process.env.PI_CODING_AGENT_DIR;
  if (process.env.PI_DIR) return path.join(process.env.PI_DIR, "agent");
  // Sandbox-friendly: HOME (POSIX) / USERPROFILE (Windows) still redirect everything.
  const home = process.env.HOME || process.env.USERPROFILE || ".";
  return path.join(home, ".pi", "agent");
}
