// Small process helpers shared by the packaging targets.

import { execFileSync } from "node:child_process";

/** True when `name` resolves on PATH (where on Windows, command -v elsewhere). */
export function hasTool(name) {
  const [command, args] =
    process.platform === "win32" ? ["where", [name]] : ["sh", ["-c", `command -v ${JSON.stringify(name)}`]];
  try {
    execFileSync(command, args, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
