/**
 * compact-gate — manual context-compaction capability (`compact`) for the Qoder
 * backend.
 *
 * ACP has no `session/compact`; the only channel is the CLI's own `/compact`
 * slash command, sent as a normal `session/prompt`. That is a per-binary runtime
 * fact:
 *   - qoderclicn 1.1.87 runs it and writes compact_boundary(trigger:"manual");
 *   - qodercli 1.1.83 answers "Command /compact requires interactive UI and is
 *     not available in ACP." in ~1.7s, without any model turn;
 *   - qodercli 1.1.108 accepts it (its command layer answers "Nothing to
 *     compress yet" on an empty session).
 *
 * Policy (owner decision 2026-12-09): compact is ON by default. A refusing
 * binary only prints that CLI's own error (no model call, no credits), so the
 * button does not wait for per-install probe evidence. The probe ledger is a
 * veto now, not a permission: `verdict:"fail"` for THIS binary on the acp
 * driver (a real probe saw the refusal) hides the button again; an upgrade
 * repoints the realpath key and lifts the veto; `blocked` (quota/login) never
 * vetoes. Unlike steer — where a mis-injected prompt is spent on the model and
 * pollutes the transcript — a refused /compact is cheap, so the two gates no
 * longer share the fail-closed policy.
 *
 * The ledger is a separate file from steer's (`compact-probe.json` vs
 * `steer-probe.json`): the two capabilities are judged by different probes, so
 * one must never inherit the other's evidence.
 */
import {
  canonicalCliKey,
  defaultProbeStateDir,
  mergeProbeRecord,
  parseProbeBook,
  probeBookPath,
  probeEvidenceStale,
  probeVetoed,
  withCapabilityGate,
  type ProbeBook,
  type ProbeRecord,
} from "./probe-book.ts";

/** Ledger file (state dir root, next to steer-probe.json / queues / task-lists). */
export const COMPACT_PROBE_FILE = "compact-probe.json";

/** Key = canonical CLI path, value = newest conclusion of `tools/compact-probe-acp.mjs`. */
export type CompactProbeBook = ProbeBook;

export function compactProbePath(stateDir: string): string {
  return probeBookPath(stateDir, COMPACT_PROBE_FILE);
}

/** Tool-side state dir fallback (probe scripts have no extension ctx). */
export const defaultCompactStateDir = defaultProbeStateDir;

/** Lenient parse: anything unusable collapses to `{}` = no record = no veto. */
export const parseCompactProbeBook = parseProbeBook;

/** Only close condition: a recorded ACP refusal for this exact binary. */
export function compactVetoed(book: CompactProbeBook | null | undefined, cliPath: string | null | undefined): boolean {
  return probeVetoed(book, cliPath, "acp");
}

/** Default-on capability bit for a CLI binary (veto, pass, blocked and other drivers all stay on). */
export function compactEnabled(book: CompactProbeBook | null | undefined, cliPath: string | null | undefined): boolean {
  return !compactVetoed(book, cliPath);
}

/** Merge one conclusion (overwrites the same binary's older record, pass included). */
export const mergeCompactProbeRecord = mergeProbeRecord;

/** Base capability table + gate result (only `compact` moves). */
export function withCompactGate<T extends Record<string, boolean | string>>(base: T, enabled: boolean): T {
  return withCapabilityGate(base, "compact", enabled);
}

/** One-line human-readable gate state (startup log / probe output share the wording). */
export function describeCompactGate(book: CompactProbeBook, cliPath: string | null): string {
  if (!cliPath) return "compact=on（默认开启；未解析到 CLI 路径）";
  const rec = book[canonicalCliKey(cliPath)];
  if (!rec) return "compact=on（默认开启，无探针记录）";
  if (rec.verdict === "fail" && rec.driver === "acp") {
    return `compact=off（acp 探针 fail @${rec.at ?? "?"}：该二进制拒绝 /compact）`;
  }
  return `compact=on（默认开启；${rec.driver ?? "无驱动"} ${rec.verdict} 记录不构成否决 @${rec.at ?? "?"}）`;
}

/**
 * Version freshness hint (in-place binary replacement keeps the path key): hint
 * only, never a live revoke. With compact default-on this is just a reminder
 * that the ledger's verdict may belong to the previous version.
 */
export function compactEvidenceStale(
  book: CompactProbeBook,
  cliPath: string,
  reportedVersion: string,
): string | null {
  return probeEvidenceStale(book, cliPath, reportedVersion, "acp", "compact", "tools/compact-probe-acp.mjs");
}

export type { ProbeRecord as CompactProbeRecord };
