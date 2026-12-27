/**
 * Shared types for agent CLI install / version / update checks.
 *
 * A backend extension declares what CLI it launches (AgentCliDescriptor) on its
 * SessionProvider; the host aggregates those declarations, probes versions,
 * looks up releases and runs updates. Nothing here knows a specific agent.
 */
import type { AgentCliDescriptor } from "../session/providers.ts";

export type { AgentCliDescriptor };

/** Where the newest release of an agent CLI is published. */
export type AgentCliReleaseSource =
  | { kind: "npm"; package: string; tag?: string }
  | { kind: "github"; repo: string; tagPrefix?: string }
  | { kind: "acp-registry"; id: string }
  | { kind: "none" };

/** How an installed agent CLI updates (argv runs without a shell). */
export type AgentCliUpdateSource =
  | { kind: "self"; args: readonly string[] }
  | { kind: "npm-global"; package: string }
  | { kind: "bun-global"; package: string }
  | { kind: "homebrew"; keg: string; cask?: boolean }
  | { kind: "manual"; command: string }
  | { kind: "none" };

/** Resolved update plan: either argv we may run, or a command the user runs. */
export interface AgentCliUpdatePlan {
  runnable: boolean;
  argv?: string[];
  command?: string;
  source?: AgentCliUpdateSource;
}

export type AgentCliMode = "off" | "remind" | "auto";

export type AgentCliState =
  | "unknown"
  | "not-installed"
  | "managed"
  | "current"
  | "update-available"
  | "unreadable"
  | "updating"
  | "failed";

/** One CLI snapshot, aggregated over every backend sharing the same executable. */
export interface AgentCliCheck {
  /** Stable aggregation id (realpath when known, else program). */
  id: string;
  program: string;
  programArgs?: string[];
  realPath?: string;
  providerTypes: string[];
  managed: boolean;
  installHint?: string;
  installedVersion?: string | null;
  latestVersion?: string | null;
  behind?: boolean;
  release?: AgentCliReleaseSource;
  update?: AgentCliUpdatePlan;
  state: AgentCliState;
  /** Live busy flag (a session process is alive on this CLI); never cached. */
  inUse?: boolean;
  checkedAt?: number;
  error?: string;
}

export interface AgentCliSettings {
  mode: AgentCliMode;
}

/** One recorded update attempt (shared ledger, survives restarts). */
export interface AgentCliAttempt {
  cliId: string;
  targetVersion: string;
  outcome: "pending" | "succeeded" | "failed";
  attemptedAt: number;
  finishedAt?: number;
  command?: string;
  detail?: string;
}

export const AGENT_CLI_LIMITS = {
  /** A --version probe is a short process, never a full agent. */
  probeTimeoutMs: 10_000,
  releaseTimeoutMs: 10_000,
  /** Latest-release answers are cached for an hour. */
  releaseTtlMs: 3_600_000,
  /** A failed release lookup is retried sooner than a successful one is refreshed. */
  releaseFailureTtlMs: 300_000,
  /** Check snapshots older than this are recomputed on the next request. */
  checkTtlMs: 3_600_000,
  /** An unreadable version is asked again after this, not on every check. */
  unreadRetryMs: 600_000,
  /** Each --version starts a full CLI runtime; a dozen at once spikes memory and CPU. */
  maxProbesAtOnce: 3,
  maxUpdatesAtOnce: 3,
  /** An updater waiting on a prompt goes quiet for good. */
  updaterIdleMs: 180_000,
  /** A working update on a slow link can take minutes; past this it stops. */
  updaterMaxMs: 600_000,
  outputLimitBytes: 65_536,
  failureCooldownMs: 86_400_000,
  /** Background check cadence in auto mode (user-approved red-line exception). */
  backgroundIntervalMs: 86_400_000,
  /** Delay before the first background check, matching Orca. */
  backgroundFirstDelayMs: 15_000,
} as const;
