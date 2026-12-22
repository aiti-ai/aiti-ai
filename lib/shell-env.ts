/** Shell environments for processes pi-web starts (terminals, worktree hooks). */

import { sanitizeProjectCommandEnvironment } from "./project-command-env.ts";

/** A child process's environment: the server's own, without the host runtime
 * variables agent bash drops (ADR 0001: the PORT Next.js writes, NODE_ENV,
 * NEXT_*, the web login password), as a UTF-8 color terminal. */
export function shellEnvironment(
  processEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env: Record<string, string> = {};
  const sanitized = sanitizeProjectCommandEnvironment(processEnv, platform);
  for (const [key, value] of Object.entries(sanitized)) {
    if (value !== undefined) env[key] = value;
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  // Windows shells (Git Bash / MSYS2, cmd, PowerShell) otherwise inherit the
  // system ANSI codepage (e.g. GBK on zh-CN) and mangle non-ASCII filenames.
  if (!processEnv.LANG && !processEnv.LC_ALL && !processEnv.LC_CTYPE) env.LANG = "C.UTF-8";
  return env;
}
