/**
 * self-manage.ts - the narrow self-management surface of a scheduled task.
 *
 * A run gets a short-lived token bound to exactly one plan. Through it the run
 * may read its own task bundle and rewrite ONLY its prompt/memory. Enabling,
 * approval, delivery, mode, model and schedule stay outside this surface.
 */
import { MEMORY_MAX, PROMPT_MAX, listWorkspace } from "./context.ts";
import type { Engine, SelfTokenResult } from "./engine.ts";
import type { Plan } from "./store.ts";

/** Fields compared when auditing plan edits (self or user). */
export const AUDITED_FIELDS = ["name", "prompt", "memory", "schedule"] as const;

export function planSnapshot(plan: Plan): Record<string, unknown> {
  return {
    name: plan.name,
    prompt: plan.prompt,
    memory: plan.memory ?? "",
    schedule: plan.schedule,
  };
}

/**
 * Append one audit entry for the fields that actually changed.
 * Returns the changed field names (empty = nothing logged).
 */
export function logPlanEdit(
  engine: Engine,
  planId: string,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  source: "user" | "self" | string,
  extra?: { note?: string; runId?: string },
): string[] {
  const changedBefore: Record<string, unknown> = {};
  const changedAfter: Record<string, unknown> = {};
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[k]) === JSON.stringify(after[k])) continue;
    changedBefore[k] = before[k];
    changedAfter[k] = after[k];
  }
  const changed = Object.keys(changedAfter);
  if (!changed.length) return [];
  engine.store.appendPlanHistory({
    at: new Date().toISOString(),
    planId,
    source,
    ...(extra?.note ? { note: extra.note } : {}),
    ...(extra?.runId ? { runId: extra.runId } : {}),
    before: changedBefore,
    after: changedAfter,
  });
  return changed;
}

function taskView(plan: Plan) {
  return {
    id: plan.id,
    name: plan.name,
    prompt: plan.prompt,
    memory: plan.memory ?? "",
    memoryUpdatedAt: plan.memoryUpdatedAt ?? null,
    schedule: plan.schedule,
    mode: plan.mode,
    enabled: plan.enabled,
    selfEvolve: plan.selfEvolve !== false,
    runCount: plan.runCount ?? 0,
    lastRunAt: plan.lastRunAt ?? null,
    nextRunAt: plan.nextRunAt ?? null,
    lastStatus: plan.lastStatus ?? null,
    lastError: plan.lastError ?? null,
  };
}

/** GET /self?token=... : the run's own task bundle (bounded slices; no unbounded history dump). */
export function handleSelfGet(engine: Engine, token: string, opts: { runs?: number; edits?: number } = {}): { status: number; body: any } {
  const v: SelfTokenResult = engine.resolveSelfToken(token);
  if (!v.ok) return { status: v.status || 403, body: { ok: false, error: v.error || "token error" } };
  const plan = engine.store.getPlan(v.planId || "");
  if (!plan) return { status: 404, body: { ok: false, error: "task not found" } };
  const runs = Math.min(100, Math.max(1, Number(opts.runs) || 10));
  const edits = Math.min(50, Math.max(0, opts.edits === undefined ? 5 : Number(opts.edits) || 0));
  return {
    status: 200,
    body: {
      ok: true,
      task: taskView(plan),
      remaining: v.remaining,
      runs: engine.store.recentRuns(runs, "plan:" + plan.id),
      edits: engine.store.recentPlanHistory(edits, plan.id),
      workspace: listWorkspace(engine.workspaceDir(plan.id)),
    },
  };
}

/**
 * POST /self {token, patch:{prompt?,memory?}, note}
 * Validates everything first, then consumes one token use and applies.
 */
export function handleSelfPost(engine: Engine, body: any): { status: number; body: any } {
  const token = typeof body?.token === "string" ? body.token : "";
  const v = engine.resolveSelfToken(token);
  if (!v.ok) return { status: v.status || 403, body: { ok: false, error: v.error || "token error" } };
  const plan = engine.store.getPlan(v.planId || "");
  if (!plan) return { status: 404, body: { ok: false, error: "task not found" } };

  const note = typeof body?.note === "string" ? body.note.trim() : "";
  if (!note) return { status: 400, body: { ok: false, error: "note 必填：说明为什么改这个任务" } };
  if (note.length > 500) return { status: 400, body: { ok: false, error: "note 过长（最多 500 字符）" } };

  const patch = body?.patch;
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { status: 400, body: { ok: false, error: "patch 必填：{prompt?, memory?}" } };
  }
  const keys = Object.keys(patch);
  if (!keys.length) return { status: 400, body: { ok: false, error: "patch 为空" } };
  const unknown = keys.filter((k) => k !== "prompt" && k !== "memory");
  if (unknown.length) {
    return { status: 400, body: { ok: false, error: "不支持的字段：" + unknown.join(", ") + "（自管理只允许 prompt / memory）" } };
  }

  let newPrompt: string | undefined;
  let newMemory: string | undefined;
  if (patch.prompt !== undefined) {
    if (typeof patch.prompt !== "string") return { status: 400, body: { ok: false, error: "prompt 必须是字符串" } };
    newPrompt = patch.prompt.trim();
    if (!newPrompt) return { status: 400, body: { ok: false, error: "prompt 不能为空" } };
    if (newPrompt.length > PROMPT_MAX) return { status: 400, body: { ok: false, error: "prompt 过长（最多 " + PROMPT_MAX + " 字符）" } };
  }
  if (patch.memory !== undefined) {
    if (typeof patch.memory !== "string") return { status: 400, body: { ok: false, error: "memory 必须是字符串" } };
    if (patch.memory.length > MEMORY_MAX) {
      return { status: 400, body: { ok: false, error: "memory 超上限（" + patch.memory.length + "/" + MEMORY_MAX + " 字符）——先精简/合并，再写入" } };
    }
    newMemory = patch.memory;
  }

  const used = engine.consumeSelfToken(token);
  if (!used.ok) return { status: used.status || 403, body: { ok: false, error: used.error || "token error" } };

  const before = { prompt: plan.prompt, memory: plan.memory ?? "" };
  const changed: string[] = [];
  if (newPrompt !== undefined && newPrompt !== plan.prompt) {
    plan.prompt = newPrompt;
    changed.push("prompt");
  }
  if (newMemory !== undefined && newMemory !== (plan.memory ?? "")) {
    if (newMemory) plan.memory = newMemory; else delete plan.memory;
    plan.memoryUpdatedAt = new Date().toISOString();
    changed.push("memory");
  }
  if (!changed.length) {
    return { status: 200, body: { ok: true, changed: [], remaining: used.remaining, plan: taskView(plan) } };
  }
  plan.lastSelfEditAt = new Date().toISOString();
  plan.lastSelfEditNote = note;
  engine.store.savePlans();
  engine.upsertPlanEntry(plan);
  logPlanEdit(engine, plan.id, before, { prompt: plan.prompt, memory: plan.memory ?? "" }, "self", {
    note, runId: used.runId,
  });
  return { status: 200, body: { ok: true, changed, remaining: used.remaining, plan: taskView(plan) } };
}
