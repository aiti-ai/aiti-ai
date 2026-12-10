#!/usr/bin/env node
/**
 * Install this package as a bundled pi plugin into <agentDir>/pi-plugins/pi-session-search/,
 * where pi-web's lib/pi-plugins.ts scans it and loads it per session via the SDK's
 * native additionalExtensionPaths. The copy source is this repo's src/ (the build
 * artifact IS the TS source, loaded directly through jiti).
 *
 * Usage: node tools/install-plugin.mjs [agentDir]   (defaults to ~/.pi/agent)
 */
import { cpSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

function expandHome(p) {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(homedir(), p.slice(2));
  return p;
}
const agentDir = process.argv[2]
  || expandHome((process.env.PI_CODING_AGENT_DIR || "").trim() || path.join(homedir(), ".pi", "agent"));
const srcDir = path.resolve(import.meta.dirname, "..", "src");
const dst = path.join(agentDir, "pi-plugins", "pi-session-search");
mkdirSync(dst, { recursive: true });
cpSync(srcDir, dst, { recursive: true });
const version = JSON.parse(readFileSync(path.resolve(import.meta.dirname, "..", "package.json"), "utf8")).version;
console.log(`[pi-session-search] bundled plugin installed -> ${dst} (v${version})`);
