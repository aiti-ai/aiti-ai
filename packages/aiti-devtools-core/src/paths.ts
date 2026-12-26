/**
 * Directory conventions shared by the devtools carriers (vite / webpack / bridge).
 *
 * The bridge data directory follows the pi-web data root so an isolated pi-web
 * instance does not leave bridge state in the real home:
 *   AITI_BRIDGE_DATA_DIR > $PI_WEB_DATA_DIR/aiti-bridge > ~/.pi/<webRoot>/data/aiti-bridge
 *
 * Inlined here (not imported from @aiti-ai/ext-shared) because this is a standalone
 * package; the same precedence is documented in the public environment-variables guide.
 */
import { homedir } from "node:os";
import { join } from "node:path";

export function bridgeDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = (env.AITI_BRIDGE_DATA_DIR || "").trim();
  if (explicit) return explicit;
  const webData = (env.PI_WEB_DATA_DIR || "").trim();
  if (webData) return join(webData, "aiti-bridge");
  const devSuffix = (env.PI_WEB_DEV_DIR || "").trim();
  const web = env.PI_WEB_DEV_DIST === "1"
    ? join(homedir(), ".pi", devSuffix ? `web-${devSuffix}` : "web-dev")
    : join(homedir(), ".pi", "web");
  return join(web, "data", "aiti-bridge");
}
