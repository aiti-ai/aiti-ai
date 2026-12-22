/**
 * Important directories for the agent behind a session (Agent Badge panel).
 *
 * Every path comes from one of three sources, in this order:
 *   1. a user/env override the CLI itself honors (PI_CODING_AGENT_DIR, CODEX_HOME, …)
 *   2. the CLI's documented home-relative layout
 *   3. the executable found on PATH (install directory)
 *
 * Only directories that really exist are returned: the badge hides the rest, so
 * a changed convention never produces an empty or misleading chip. Resolution is
 * filesystem-only (no spawn) and fully injectable for tests.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { dataRoot as defaultDataRoot, pkgDir as defaultPkgDir } from "./ext/data-dir.ts";
import { resolvePiRuntimeCli, whichExecutable } from "./pi-runtime.ts";

export type AgentDirectoryKind = "config" | "install" | "skills" | "sessions" | "logs" | "data";

export type AgentDirectoryInfo = {
  kind: AgentDirectoryKind;
  path: string;
};

export type ResolveAgentDirectoriesOptions = {
  /** Extension that owns an external agent; adds `<dataRoot>/<extId>`. */
  extId?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  dataRoot?: string;
  pkgDir?: string;
  /** Path exists (file or directory). */
  exists?: (path: string) => boolean;
  /** Path exists and is a directory. */
  isDirectory?: (path: string) => boolean;
  which?: (bin: string) => string | null;
  realpath?: (path: string) => string;
  readFile?: (path: string) => string;
};

type Ctx = {
  home: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  dataRoot: string;
  pkgDir: string;
  exists: (path: string) => boolean;
  isDirectory: (path: string) => boolean;
  which: (bin: string) => string | null;
  realpath: (path: string) => string;
  readFile: (path: string) => string;
};

type InstallSpec = {
  env?: string[];
  bins?: string[];
  fallbacks?: string[];
};

type AgentSpec = {
  configs: string[];
  skills?: string[];
  sessions?: string[];
  logs?: string[];
  install?: InstallSpec;
};

const KIND_ORDER: AgentDirectoryKind[] = ["config", "install", "skills", "sessions", "logs", "data"];

const nonEmpty = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

function expandPath(value: string, home: string, platform: NodeJS.Platform): string {
  if (value === "~") return home;
  if (value.startsWith("~/") || (platform === "win32" && value.startsWith("~\\"))) {
    return join(home, value.slice(2));
  }
  return value;
}

function firstEnv(env: NodeJS.ProcessEnv, names: string[], home: string, platform: NodeJS.Platform): string | undefined {
  for (const name of names) {
    const value = nonEmpty(env[name]);
    if (value) return expandPath(value, home, platform);
  }
  return undefined;
}

function xdgConfig(env: NodeJS.ProcessEnv, home: string): string {
  return nonEmpty(env.XDG_CONFIG_HOME) ?? join(home, ".config");
}

function xdgData(env: NodeJS.ProcessEnv, home: string): string {
  return nonEmpty(env.XDG_DATA_HOME) ?? join(home, ".local", "share");
}

/** GEMINI_CLI_HOME is a home root (ACP isolation writes `<root>/.gemini/…`). */
function geminiHome(env: NodeJS.ProcessEnv, home: string, platform: NodeJS.Platform, dirName: string): string {
  const configured = nonEmpty(env.GEMINI_CLI_HOME);
  if (!configured) return join(home, dirName);
  const expanded = expandPath(configured, home, platform);
  return basename(expanded).toLowerCase() === dirName.toLowerCase() ? expanded : join(expanded, dirName);
}

function specFor(agent: string, ctx: Ctx): AgentSpec {
  const { env, home, platform } = ctx;
  const e = (...names: string[]) => firstEnv(env, names, home, platform);
  const homePath = (...parts: string[]) => join(home, ...parts);
  const configHome = xdgConfig(env, home);

  switch (agent) {
    case "pi":
    case "pi-acp": {
      const cfg = e("PI_CODING_AGENT_DIR") ?? homePath(".pi", "agent");
      return {
        configs: [cfg],
        skills: [join(cfg, "skills")],
        sessions: [join(cfg, "sessions")],
        logs: [join(cfg, "logs")],
        install: agent === "pi-acp"
          ? { bins: ["pi-acp", "pi"] }
          : { env: ["PI_WEB_PI_CLI"], bins: ["pi"] },
      };
    }

    case "claude": {
      const cfg = e("CLAUDE_CONFIG_DIR") ?? homePath(".claude");
      return {
        configs: [cfg],
        skills: [join(cfg, "skills")],
        sessions: [join(cfg, "projects")],
        logs: [join(cfg, "debug")],
        install: { env: ["CLAUDE_CLI_PATH"], bins: ["claude"] },
      };
    }

    case "qoder": {
      const cfg = e("QODER_CONFIG_DIR") ?? homePath(".qoder");
      return {
        configs: [cfg],
        skills: [join(cfg, "skills")],
        sessions: [join(cfg, "projects")],
        logs: [join(cfg, "logs")],
        install: {
          env: ["QODER_CLI_PATH"],
          bins: ["qodercli", "qoder"],
          fallbacks: [
            homePath(".qoder", "bin", "qodercli", "qodercli"),
            ...(platform === "win32" ? [homePath(".qoder", "bin", "qodercli", "qodercli.exe")] : []),
          ],
        },
      };
    }

    case "qodercn": {
      const cfg = homePath(".qoder-cn");
      return {
        configs: [cfg],
        skills: [join(cfg, "skills")],
        sessions: [join(cfg, "projects")],
        logs: [join(cfg, "logs")],
        install: {
          env: ["QODER_CLI_CN_PATH"],
          bins: ["qoderclicn"],
          fallbacks: [
            homePath(".qoder-cn", "bin", "qoderclicn", "qoderclicn"),
            ...(platform === "win32" ? [homePath(".qoder-cn", "bin", "qoderclicn", "qoderclicn.exe")] : []),
          ],
        },
      };
    }

    case "codex": {
      const cfg = e("CODEX_HOME") ?? homePath(".codex");
      return {
        configs: [cfg],
        skills: [join(cfg, "skills")],
        sessions: [join(cfg, "sessions")],
        logs: [join(cfg, "log")],
        install: { env: ["CODEX_CLI_PATH"], bins: ["codex"] },
      };
    }

    case "gemini": {
      const cfg = geminiHome(env, home, platform, ".gemini");
      return {
        configs: [cfg],
        skills: [join(cfg, "skills")],
        sessions: [join(cfg, "tmp")],
        logs: [join(cfg, "logs")],
        install: { bins: ["gemini"] },
      };
    }

    case "qwen": {
      const cfg = geminiHome(env, home, platform, ".qwen");
      return {
        configs: [cfg],
        skills: [join(cfg, "skills")],
        sessions: [join(cfg, "tmp")],
        logs: [join(cfg, "logs")],
        install: { bins: ["qwen"] },
      };
    }

    case "opencode": {
      const cfg = join(configHome, "opencode");
      const data = e("AITI_OPENCODE_HOME") ?? join(xdgData(env, home), "opencode");
      return {
        configs: [cfg],
        skills: [join(cfg, "skill"), join(cfg, "skills")],
        sessions: [join(data, "storage"), data],
        logs: [join(data, "log")],
        install: { bins: ["opencode"] },
      };
    }

    case "zcode": {
      const root = e("ZCODE_HOME") ?? homePath(".zcode");
      return {
        configs: [root],
        skills: [join(root, "skills")],
        sessions: [join(root, "cli")],
        logs: [join(root, "logs")],
        install: { bins: ["zcode"], fallbacks: [join(root, "zcode.cjs")] },
      };
    }

    case "cursor": {
      const root = homePath(".cursor");
      return {
        configs: [root],
        skills: [join(root, "skills")],
        sessions: [join(root, "chats"), join(homePath(".config", "Cursor"))],
        logs: [join(root, "logs")],
        install: { env: ["CURSOR_CLI_PATH"], bins: ["cursor-agent", "cursor"] },
      };
    }

    case "codebuddy": {
      const cfg = e("AITI_CODEBUDDY_HOME", "CODEBUDDY_CONFIG_DIR") ?? homePath(".codebuddy");
      return {
        configs: [cfg],
        skills: [join(cfg, "skills")],
        sessions: [join(cfg, "projects")],
        logs: [join(cfg, "logs")],
        install: { env: ["CODEBUDDY_CLI_PATH"], bins: ["cbc", "codebuddy"] },
      };
    }

    case "dsh":
    case "deepseek": {
      const cfg = e("DSH_HOME") ?? homePath(".dsh");
      return {
        configs: [cfg],
        skills: [join(cfg, "skills")],
        sessions: [join(cfg, "sessions")],
        logs: [join(cfg, "logs")],
        install: { bins: ["dsh"] },
      };
    }

    case "omp": {
      const profile = nonEmpty(env.OMP_PROFILE) ?? nonEmpty(env.PI_PROFILE);
      const root = join(nonEmpty(env.HOME) ?? home, ".omp");
      const cfg = profile ? join(root, "profiles", profile, "agent") : join(root, "agent");
      return {
        configs: [cfg],
        skills: [join(cfg, "skills")],
        sessions: [join(cfg, "sessions")],
        logs: [join(cfg, "logs")],
        install: { env: ["OMP_CLI"], bins: ["omp"] },
      };
    }

    case "goose": {
      const cfg = join(configHome, "goose");
      return {
        configs: [cfg],
        skills: [join(cfg, "skills")],
        sessions: [join(cfg, "sessions")],
        install: { bins: ["goose"] },
      };
    }

    case "amp": {
      const cfg = join(configHome, "amp");
      return {
        configs: [cfg],
        skills: [join(cfg, "skills")],
        sessions: [join(xdgData(env, home), "amp")],
        install: { bins: ["amp"] },
      };
    }

    case "factory":
    case "droid": {
      const cfg = homePath(".factory");
      return {
        configs: [cfg],
        skills: [join(cfg, "skills")],
        sessions: [join(cfg, "sessions")],
        install: { bins: ["droid"] },
      };
    }

    case "antigravity": {
      return {
        configs: [homePath(".gemini", "antigravity-cli")],
        sessions: [homePath(".gemini", "antigravity")],
        install: { bins: ["agy"] },
      };
    }

    case "devin": {
      const data = e("AITI_DEVIN_CLI_HOME") ?? join(xdgData(env, home), "devin", "cli");
      return {
        configs: [data],
        skills: [join(data, "skills")],
        sessions: [data],
        logs: [join(data, "logs")],
        install: { bins: ["devin"] },
      };
    }

    case "kimi": {
      const cfg = e("KIMI_CODE_HOME") ?? homePath(".kimi-code");
      return {
        configs: [cfg],
        skills: [join(cfg, "skills")],
        sessions: [homePath(".kimi", "sessions"), join(cfg, "sessions")],
        logs: [join(cfg, "logs")],
        install: { bins: ["kimi"] },
      };
    }

    case "windsurf": {
      const devin = join(configHome, "Devin");
      return {
        configs: [devin],
        sessions: [join(devin, "User", "acp-messages")],
        install: { bins: ["windsurf"] },
      };
    }

    case "cline": {
      const cfg = e("CLINE_DATA_DIR") ?? homePath(".cline");
      return {
        configs: [cfg],
        skills: [join(cfg, "skills")],
        sessions: [cfg],
        install: { bins: ["cline"] },
      };
    }

    case "grok": {
      const cfg = homePath(".grok");
      return {
        configs: [cfg],
        skills: [join(cfg, "skills")],
        sessions: [join(cfg, "sessions")],
        install: { bins: ["grok"] },
      };
    }

    case "openclaw": {
      const cfg = homePath(".openclaw");
      return {
        configs: [cfg],
        skills: [join(cfg, "skills")],
        sessions: [join(cfg, "sessions")],
        install: { bins: ["openclaw"] },
      };
    }

    default: {
      const cfg = homePath(`.${agent}`);
      return {
        configs: [cfg, join(configHome, agent)],
        skills: [join(cfg, "skills")],
        sessions: [join(cfg, "sessions"), join(cfg, "projects")],
        logs: [join(cfg, "logs")],
        install: { bins: [agent] },
      };
    }
  }
}

/** Nearest package root above a CLI entry file (npm installs); undefined for native binaries. */
function packageRoot(start: string, ctx: Ctx): string | undefined {
  let dir = start;
  for (let depth = 0; depth < 4; depth += 1) {
    if (ctx.exists(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/** Entry file a Windows npm shim launches (`.cmd` → node_modules/…/cli.js). */
function shimTarget(file: string, ctx: Ctx): string | undefined {
  try {
    const text = ctx.readFile(file);
    const relative = /(?:%~dp0|%dp0%)[\\/]([^"\r\n]+?\.(?:js|mjs|cjs))/i.exec(text);
    if (relative) return join(dirname(file), relative[1].split(/[\\/]+/).join(sep));
    const absolute = /([A-Za-z]:[\\/][^"\r\n]+?\.(?:js|mjs|cjs))/i.exec(text);
    if (absolute && isAbsolute(absolute[1])) return absolute[1];
  } catch {
    // unreadable shim: fall back to its directory
  }
  return undefined;
}

function installDirOf(cli: string, ctx: Ctx): string | undefined {
  let target = cli;
  try {
    target = ctx.realpath(cli);
  } catch {
    // keep the original path
  }
  if (/\.(cmd|bat)$/i.test(target)) {
    const entry = shimTarget(target, ctx);
    if (entry) {
      const root = packageRoot(dirname(entry), ctx);
      if (root) return root;
    }
  }
  // Only JS entry files belong to an npm package root; a native binary's own
  // folder is the install directory (never climb to an unrelated ancestor's
  // package.json, e.g. ~/package.json above ~/.qoder-cn).
  if (/\.(js|mjs|cjs)$/i.test(target)) {
    return packageRoot(dirname(target), ctx) ?? dirname(target);
  }
  return dirname(target);
}

function resolveInstall(spec: InstallSpec | undefined, ctx: Ctx): string | undefined {
  if (!spec) return undefined;
  const candidates: string[] = [];
  for (const name of spec.env ?? []) {
    const value = nonEmpty(ctx.env[name]);
    if (value) candidates.push(expandPath(value, ctx.home, ctx.platform));
  }
  for (const fallback of spec.fallbacks ?? []) candidates.push(fallback);
  for (const bin of spec.bins ?? []) {
    const hit = ctx.which(bin);
    if (hit) candidates.push(hit);
  }
  for (const candidate of candidates) {
    if (!ctx.exists(candidate)) continue;
    const dir = installDirOf(candidate, ctx);
    if (dir && ctx.isDirectory(dir)) return dir;
  }
  return undefined;
}

function installForPi(spec: InstallSpec | undefined, ctx: Ctx): string | undefined {
  // pi-web imports this runtime for in-process sessions; report the package the
  // host actually uses (bundled tier first, matching aiti-pi-agent).
  const resolution = resolvePiRuntimeCli({
    pkgDir: ctx.pkgDir,
    env: ctx.env,
    exists: ctx.exists,
    which: (bin) => ctx.which(bin) ?? undefined,
  });
  if (resolution.cliPath) {
    const dir = installDirOf(resolution.cliPath, ctx);
    if (dir && ctx.isDirectory(dir)) return dir;
  }
  return resolveInstall(spec, ctx);
}

/**
 * Resolve the existing important directories of `agent`.
 * Returns at most one directory per kind, in a fixed order; missing paths are dropped.
 */
export function resolveAgentDirectories(
  agent: string,
  options: ResolveAgentDirectoriesOptions = {},
): AgentDirectoryInfo[] {
  const home = options.home ?? homedir();
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const ctx: Ctx = {
    home,
    env,
    platform,
    dataRoot: options.dataRoot ?? defaultDataRoot(),
    pkgDir: options.pkgDir ?? defaultPkgDir(),
    exists: options.exists ?? existsSync,
    isDirectory: options.isDirectory ?? ((path) => {
      try {
        return statSync(path).isDirectory();
      } catch {
        return false;
      }
    }),
    which: options.which ?? ((bin) => whichExecutable(bin, env, platform) ?? null),
    realpath: options.realpath ?? ((path) => realpathSync(path)),
    readFile: options.readFile ?? ((path) => readFileSync(path, "utf8")),
  };

  const spec = specFor(agent, ctx);
  const byKind = new Map<AgentDirectoryKind, string>();
  const set = (kind: AgentDirectoryKind, candidate: string | undefined) => {
    if (!candidate || byKind.has(kind)) return;
    if (ctx.isDirectory(candidate)) byKind.set(kind, candidate);
  };

  set("config", spec.configs.find((path) => ctx.isDirectory(path)));
  set("install", agent === "pi" ? installForPi(spec.install, ctx) : resolveInstall(spec.install, ctx));
  set("skills", (spec.skills ?? []).find((path) => ctx.isDirectory(path)));
  set("sessions", (spec.sessions ?? []).find((path) => ctx.isDirectory(path)));
  set("logs", (spec.logs ?? []).find((path) => ctx.isDirectory(path)));
  if (options.extId) set("data", join(ctx.dataRoot, options.extId));

  const seen = new Set<string>();
  const out: AgentDirectoryInfo[] = [];
  for (const kind of KIND_ORDER) {
    const path = byKind.get(kind);
    if (!path) continue;
    const key = platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind, path });
  }
  return out;
}
