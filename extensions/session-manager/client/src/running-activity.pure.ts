/**
 * session-manager - display helpers for the running-sessions dropdown.
 *
 * Pure functions only (no host shim, no React): origin of a row, stage label /
 * tone, attention rules and small hints. Unit-testable with Node's type
 * stripping directly.
 */

export type RunStage =
  | "starting"
  | "thinking"
  | "responding"
  | "tool"
  | "awaiting"
  | "compacting"
  | "retrying"
  | "running";

export interface RunPendingUi {
  id: string;
  kind: string;
  title?: string;
}

export interface RunQueue {
  steering: string[];
  followUp: string[];
}

/** Wire-compatible subset of the server's RunActivityView (see server/run-activity.ts). */
export interface RunActivityLike {
  sessionId: string;
  stage: string;
  tool?: string;
  tools?: string[];
  input?: string;
  inputAt?: number;
  pending?: RunPendingUi[];
  queue?: RunQueue;
  queued?: number;
  startedAt?: number;
  updatedAt?: number;
}

export type OriginKey = "web" | "tui" | "rpc" | "sub" | "side";

export interface SessionOrigin {
  key: OriginKey;
  /** English fallback used when the i18n key is missing. */
  fallback: string;
}

const STAGES: ReadonlySet<string> = new Set([
  "starting", "thinking", "responding", "tool", "awaiting", "compacting", "retrying", "running",
]);

export function normalizeStage(stage: unknown): RunStage {
  return typeof stage === "string" && STAGES.has(stage) ? (stage as RunStage) : "running";
}

/**
 * Where a row comes from. External agents return null: their agent badge is
 * already the source. Relation wins over agent (a subagent row is a subagent
 * even when it runs through the pi backend).
 */
export function sessionOrigin(row: { relation?: { kind?: string }; agent?: string } | null | undefined, sourceKind?: string): SessionOrigin | null {
  const relation = row?.relation?.kind;
  if (relation === "subagent") return { key: "sub", fallback: "Sub" };
  if (relation === "side") return { key: "side", fallback: "Side" };
  const agent = typeof row?.agent === "string" ? row.agent : "";
  if (sourceKind === "bridge" || agent === "tui-bridge" || agent === "attach") return { key: "tui", fallback: "TUI" };
  if (agent === "pi" || agent === "spawn") return { key: "rpc", fallback: "RPC" };
  // Host says the session runs in a backend process: it is out-of-process even when
  // the agent annotation is missing. An external agent keeps only its badge.
  if (sourceKind === "handle") return agent ? null : { key: "rpc", fallback: "RPC" };
  if (sourceKind === "rpc") return { key: "web", fallback: "Web" };
  if (agent) return null; // external agent: the badge is the source
  // Old host without runningSources: keep the historical Web default.
  return { key: "web", fallback: "Web" };
}

/** The stage a running row shows: live activity first, then awaiting snapshot, then running. */
export function rowStage(activity: RunActivityLike | undefined, awaiting: boolean, running: boolean): RunStage {
  if (activity) return normalizeStage(activity.stage);
  if (awaiting) return "awaiting";
  return running ? "running" : "starting";
}

/** i18n key for a stage, or the raw tool name for the tool stage. */
export function stageLabel(stage: RunStage, tool?: string): { key?: string; text?: string } {
  if (stage === "tool") return { text: tool || "tool" };
  return { key: `sm.stage.${stage}` };
}

const TONES: Record<string, { color: string; background: string; border: string }> = {
  awaiting: { color: "var(--warn, #b45309)", background: "rgba(245,158,11,0.12)", border: "rgba(245,158,11,0.38)" },
  tool: { color: "var(--accent, #1d4ed8)", background: "rgba(37,99,235,0.10)", border: "rgba(37,99,235,0.30)" },
  responding: { color: "var(--ok, #15803d)", background: "rgba(34,197,94,0.10)", border: "rgba(34,197,94,0.30)" },
  thinking: { color: "#6d28d9", background: "rgba(139,92,246,0.10)", border: "rgba(139,92,246,0.30)" },
  compacting: { color: "var(--accent, #0e7490)", background: "rgba(6,182,212,0.10)", border: "rgba(6,182,212,0.30)" },
  retrying: { color: "var(--danger, #b91c1c)", background: "rgba(239,68,68,0.10)", border: "rgba(239,68,68,0.30)" },
  running: { color: "var(--text-muted, #6b6b66)", background: "rgba(107,114,128,0.08)", border: "rgba(107,114,128,0.24)" },
  starting: { color: "var(--text-muted, #6b6b66)", background: "rgba(107,114,128,0.08)", border: "rgba(107,114,128,0.24)" },
};

export function stageTone(stage: RunStage): { color: string; background: string; border: string } {
  return TONES[stage] ?? TONES.running;
}

/**
 * Whether a row deserves attention. A live activity entry is authoritative
 * (pending can clear at once); the awaiting snapshot is only the fallback for
 * rows without activity (external / TUI sessions).
 */
export function needsAttention(
  id: string,
  activity: RunActivityLike | undefined,
  awaiting: ReadonlySet<string>,
): boolean {
  if (activity) return (activity.pending?.length ?? 0) > 0;
  return awaiting.has(String(id));
}

/** Attention count over visible running rows (invisible running ids must not inflate it). */
export function attentionCount(
  running: Iterable<string>,
  visibleIds: ReadonlySet<string>,
  activities: ReadonlyMap<string, RunActivityLike>,
  awaiting: ReadonlySet<string>,
): number {
  let count = 0;
  for (const raw of running) {
    const id = String(raw);
    if (!visibleIds.has(id)) continue;
    if (needsAttention(id, activities.get(id), awaiting)) count++;
  }
  return count;
}

/** First pending UI as "kind: title" (or just the kind). */
export function pendingHint(activity: RunActivityLike | undefined): string {
  const first = activity?.pending?.[0];
  if (!first) return "";
  return first.title ? `${first.kind}: ${first.title}` : first.kind;
}

/** Extra pending count (the "+N" after the first one). */
export function pendingExtra(activity: RunActivityLike | undefined): number {
  return Math.max(0, (activity?.pending?.length ?? 0) - 1);
}

/** Queued texts for a tooltip; steer first, then follow-up. */
export function queueTexts(activity: RunActivityLike | undefined): string[] {
  return [...(activity?.queue?.steering ?? []), ...(activity?.queue?.followUp ?? [])];
}

/** Queued count (authoritative count from the server, else the texts we have). */
export function queuedCount(activity: RunActivityLike | undefined): number {
  if (typeof activity?.queued === "number") return activity.queued;
  return queueTexts(activity).length;
}

/**
 * Third sidebar line for a running row: pending UI first, then the first queued
 * text, then the last user input. Empty when the row has nothing extra to say.
 */
export function runExtraLine(activity: RunActivityLike | undefined): string {
  const pending = pendingHint(activity);
  if (pending) return `⏳ ${pending}`;
  const queue = queueTexts(activity);
  if (queue.length) return `↳ ${queue[0]}`;
  if (activity?.input) return `› ${activity.input}`;
  return "";
}

/**
 * Stages worth a chip in a two-line sidebar row. Generic running/starting keep the
 * spinner: a chip only helps when it says what the session is actually doing.
 */
export function stageChipVisible(stage: RunStage): boolean {
  return stage !== "running" && stage !== "starting";
}

/** Row-level attention: a live activity entry is authoritative, awaiting is the fallback. */
export function rowNeedsAttention(activity: RunActivityLike | undefined, awaiting: boolean): boolean {
  if (activity) return (activity.pending?.length ?? 0) > 0;
  return awaiting;
}

/**
 * Stable per-row snapshot for `useSyncExternalStore`: an activity frame re-renders a
 * sidebar row only when its displayed run state changed.
 */
export function runViewSignature(
  activity: RunActivityLike | undefined,
  awaiting: boolean,
  sourceKind?: string,
): string {
  return JSON.stringify([
    activity?.stage ?? "",
    activity?.tool ?? "",
    activity?.pending?.map((p) => `${p.id}:${p.kind}:${p.title ?? ""}`) ?? [],
    activity?.queued ?? 0,
    activity?.queue?.steering ?? [],
    activity?.queue?.followUp ?? [],
    activity?.input ?? "",
    awaiting ? 1 : 0,
    sourceKind ?? "",
  ]);
}
