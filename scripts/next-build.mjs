#!/usr/bin/env node
/**
 * next-build.mjs — the `npm run build` entry: run `next build` with a heap ceiling
 * that fits the host.
 *
 * The webpack build of the full host needs well over V8's default ~4 GB old-space.
 * Without room it dies as "Ineffective mark-compacts near heap limit" (exit 134)
 * minutes in, after `next build` has already wiped `.next` — a failed build then
 * serves no chunks until a full rebuild. Sizing the ceiling from physical memory
 * costs nothing when the build stays smaller and is what makes the same command
 * work on a dev laptop and on a 64 GB workstation.
 *
 * NODE_OPTIONS is set on the child rather than written as `VAR=value` inside the
 * npm script: npm runs scripts through sh on POSIX and cmd on Windows, and only
 * the former expands that form.
 *
 *   npm run build                 # webpack (release parity)
 *   npm run build -- --turbopack  # any extra args go straight to `next build`
 *
 * An explicit --max-old-space-size in the caller's NODE_OPTIONS always wins, so
 * CI jobs and the release scripts that pin their own ceiling keep it.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { totalmem } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Heap ceiling in MB for a host with `totalBytes` of RAM.
 *
 * Two bands, because the same command runs on a 16 GB CI runner and on a 64 GB
 * workstation: below 32 GB the ceiling stays at 2× V8's default (4–8 GB), which is
 * what the 16 GB runners have headroom for; at or above 32 GB it opens up to 60% of
 * RAM (capped at 24 GB). V8 treats the value as a cap and grows on demand, so the
 * higher band costs nothing on a small build and is what stops the 58 GB hosts from
 * dying at the default 4 GB. Shared with scripts/local.mjs so the two build paths
 * cannot drift. */
export function webpackHeapMb(totalBytes = totalmem()) {
  const totalGb = totalBytes / 2 ** 30;
  const heapGb = totalGb >= 32
    ? Math.min(24, Math.round(totalGb * 0.6))
    : Math.max(4, Math.min(8, Math.round(totalGb * 0.5)));
  return heapGb * 1024;
}

export function buildEnv(env = process.env) {
  if (/--max-old-space-size/.test(env.NODE_OPTIONS ?? "")) return { ...env };
  return { ...env, NODE_OPTIONS: `${env.NODE_OPTIONS ?? ""} --max-old-space-size=${webpackHeapMb()}`.trim() };
}

function main() {
  const bin = join(REPO, "node_modules", "next", "dist", "bin", "next");
  if (!existsSync(bin)) {
    console.error("[build] next is not installed — run npm install first");
    process.exit(1);
  }
  const args = process.argv.slice(2);
  const nextArgs = ["build", ...(args.length ? args : ["--webpack"])];
  const env = buildEnv();
  const heap = /--max-old-space-size=(\d+)/.exec(env.NODE_OPTIONS)?.[1];
  if (heap) console.log(`[build] heap ceiling ${heap} MB`);
  const child = spawn(process.execPath, [bin, ...nextArgs], { cwd: REPO, env, stdio: "inherit", windowsHide: true });
  child.on("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 1);
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();