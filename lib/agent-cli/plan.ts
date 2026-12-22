/**
 * Resolve how to update one CLI from its declared update source and the tools
 * actually present on this host. Never runs anything; the caller owns execution.
 */
import type { AgentCliUpdatePlan, AgentCliUpdateSource } from "./types.ts";

export interface UpdatePlanTools {
  npm?: string;
  bun?: string;
  brew?: string;
}

export interface UpdatePlanInput {
  program: string;
  programArgs?: readonly string[];
  update?: AgentCliUpdateSource;
  tools: UpdatePlanTools;
}

/** Quote one argv item for display only (never used to build an executed command). */
export function quoteArg(arg: string): string {
  if (/^[A-Za-z0-9_@%+=:,./\\-]+$/.test(arg)) return arg;
  return `"${arg.replace(/(["\\])/g, "\\$1")}"`;
}

export function formatArgv(argv: readonly string[]): string {
  return argv.map(quoteArg).join(" ");
}

export function resolveUpdatePlan(input: UpdatePlanInput): AgentCliUpdatePlan | null {
  const { program, programArgs = [], update, tools } = input;
  if (!update || update.kind === "none") return null;
  const done = (argv: string[], source: AgentCliUpdateSource): AgentCliUpdatePlan => ({
    runnable: true,
    argv,
    command: formatArgv(argv),
    source,
  });
  const manual = (command: string, source: AgentCliUpdateSource): AgentCliUpdatePlan => ({
    runnable: false,
    command,
    source,
  });
  switch (update.kind) {
    case "self":
      return done([program, ...programArgs, ...update.args], update);
    case "npm-global": {
      const argv = [tools.npm ?? "npm", "install", "-g", `${update.package}@latest`];
      return tools.npm ? done(argv, update) : manual(formatArgv(argv), update);
    }
    case "bun-global": {
      const argv = [tools.bun ?? "bun", "install", "-g", `${update.package}@latest`];
      return tools.bun ? done(argv, update) : manual(formatArgv(argv), update);
    }
    case "homebrew": {
      const argv = [tools.brew ?? "brew", "upgrade", ...(update.cask ? ["--cask"] : []), update.keg];
      return tools.brew ? done(argv, update) : manual(formatArgv(argv), update);
    }
    case "manual":
      return manual(update.command, update);
    default:
      return null;
  }
}
