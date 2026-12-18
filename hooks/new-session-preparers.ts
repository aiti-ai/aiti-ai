/**
 * Preparer pipeline run before new-session creation (docs/pi-web-new-session-branch-worktree-plan.md §3):
 * ensureNewSession awaits each prepare registered by extensions, in order, before POST /api/agent/new —
 *  - returning { cwd } rewrites the target directory (chained: each preparer's ctx.cwd
 *    is the previous preparer's output);
 *  - returning { abort } cancels creation (the message is thrown verbatim → the existing
 *    catch in handleSend → shown as a notice; restoreSubmission puts the input back and the
 *    draft is kept by the draft-keeper — zero new display machinery);
 *  - returning { request } adds fields to the creation request body (reserved keys
 *    cwd/type belong to this pipeline and are dropped; later preparers override earlier);
 *  - returning void/undefined = no intervention.
 * Extensions register via registerItems("newSessionPreparers", [{ id, meta: { prepare } }]);
 * this module only implements the sequential-execution semantics (pure pipeline, no
 * React/network dependencies, directly unit-testable).
 */
import type { NewSessionPrepareResult } from "@/lib/ext/types";

export interface NewSessionPreparer {
  id: string;
  prepare?: (ctx: { cwd: string }) => Promise<NewSessionPrepareResult>;
}

/** Body fields the pipeline itself owns; a preparer may never overwrite them. */
const RESERVED_REQUEST_KEYS = ["cwd", "type"] as const;

export async function runNewSessionPreparers(
  preparers: NewSessionPreparer[] | undefined,
  cwd: string,
): Promise<{ cwd: string; request?: Record<string, unknown> }> {
  let target = cwd;
  let request: Record<string, unknown> | undefined;
  for (const p of preparers ?? []) {
    const r = await p.prepare?.({ cwd: target });
    if (!r) continue;
    if (r.abort) throw new Error(r.abort);
    if (r.cwd) target = r.cwd;
    if (r.request && typeof r.request === "object") {
      const next: Record<string, unknown> = { ...(request ?? {}) };
      for (const [key, value] of Object.entries(r.request)) {
        if ((RESERVED_REQUEST_KEYS as readonly string[]).includes(key)) continue;
        next[key] = value;
      }
      request = next;
    }
  }
  return { cwd: target, ...(request && Object.keys(request).length ? { request } : {}) };
}
