/**
 * pi-web extension CLI namespace (`pi-web vs ...`).
 *
 * package.json declares piWeb.cli with `{ name: "vs", entry: "./cli/pi-web-cli.mjs" }`.
 * The pi-web launcher loads this module through jiti and calls the default export
 * with a context whose argv is everything after the namespace. The same CLI stays
 * runnable directly via `node cli/aiti-video-studio.mjs ...`.
 */
import { join } from "node:path";
import { runCli } from "./main.mjs";

export default async function run(ctx) {
  const id = ctx?.extension?.id || "aiti-video-studio";
  const dataRoot = ctx && typeof ctx.dataRoot === "string" && ctx.dataRoot
    ? join(ctx.dataRoot, id)
    : undefined;
  return await runCli(Array.isArray(ctx?.argv) ? ctx.argv : [], { dataRoot });
}
