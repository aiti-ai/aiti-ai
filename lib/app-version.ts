/**
 * Version of the running pi-web install.
 *
 * Ground truth is the installed package.json (release archives, npm installs, git
 * checkouts, dev worktrees all carry one); the launcher injects PI_WEB_PKG_DIR for
 * layouts where cwd is not the app dir. NEXT_PUBLIC_APP_VERSION is only a fallback
 * for builds without a reachable package.json.
 *
 * Consumers: ext host-version adjudication (`lib/ext/registry.ts`, `lib/ext/host-compat.ts`)
 * and the app update panel (`app/api/app-update/route.ts`).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export function readInstalledAppVersion(): string | null {
  for (const dir of [process.env.PI_WEB_PKG_DIR, process.cwd()]) {
    if (!dir) continue;
    try {
      const raw = readFileSync(join(dir, "package.json"), "utf8");
      const version = (JSON.parse(raw) as { version?: unknown }).version;
      if (typeof version === "string" && version.trim()) return version.trim();
    } catch {
      // try the next candidate
    }
  }
  const fromEnv = process.env.NEXT_PUBLIC_APP_VERSION;
  return typeof fromEnv === "string" && fromEnv.trim() ? fromEnv.trim() : null;
}

/** Resolved once per process (same value the update panel sees). */
export const APP_VERSION: string | null = readInstalledAppVersion();