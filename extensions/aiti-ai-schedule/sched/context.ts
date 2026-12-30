/**
 * context.ts - run context injected into every plan execution.
 *
 * The scheduled AI gets: task identity (id/name/schedule/mode/stats/history),
 * durable memory, the per-task workspace listing, and (tool-capable modes only)
 * a narrow self-management entry point. Everything here is a pure function of
 * the engine snapshot so it can be unit-tested without starting the scheduler.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join as pathJoin } from "node:path";
import type { Plan, RunRecord } from "./store.ts";

/** Hard cap for Plan.memory (characters, not bytes). */
export const MEMORY_MAX = 16384;
/** Hard cap for a self-managed prompt rewrite. */
export const PROMPT_MAX = 20000;

export interface WorkspaceListing {
  dir: string;
  scripts: { name: string; size: number; head: string }[];
  notes: { name: string; size: number }[];
}

function readDirEntries(dir: string): { name: string; size: number }[] {
  try {
    return readdirSync(dir)
      .filter((n) => !n.startsWith("."))
      .map((name) => {
        try { return { name, size: statSync(pathJoin(dir, name)).size }; } catch { return null; }
      })
      .filter((x): x is { name: string; size: number } => !!x)
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch { return []; }
}

function firstLine(file: string): string {
  try {
    const lines = readFileSync(file, "utf8").split("\n");
    let i = lines[0]?.startsWith("#!") ? 1 : 0;
    while (i < lines.length && !lines[i].trim()) i++;
    return (lines[i] || "").trim().slice(0, 120);
  } catch { return ""; }
}

/** List scripts/ and notes/ (bounded; never throws). */
export function listWorkspace(dir: string): WorkspaceListing {
  const scriptsDir = pathJoin(dir, "scripts");
  const notesDir = pathJoin(dir, "notes");
  return {
    dir,
    scripts: readDirEntries(scriptsDir).slice(0, 20).map((e) => ({ ...e, head: firstLine(pathJoin(scriptsDir, e.name)) })),
    notes: readDirEntries(notesDir).slice(0, 20),
  };
}

/** Human-readable schedule from parsed specs (shared by listEntries and the run context). */
export function describeSchedule(specs: any[]): string {
  if (!specs || specs.length === 0) return "事件触发";
  return specs.map((sp) => {
    if (!sp) return "?";
    if (sp.type === "cron") return String(sp.expr);
    if (sp.type === "interval") return "每 " + sp.everySec + "s";
    if (sp.type === "once") return "一次性 " + new Date(sp.at).toISOString();
    return String(sp.type);
  }).join(" · ");
}

export interface RunStats {
  total: number; ok: number; error: number; skipped: number; missed: number; avgMs: number | null;
}

/** Aggregate the (newest-first) run list. */
export function runStats(runs: RunRecord[]): RunStats {
  const s: RunStats = { total: runs.length, ok: 0, error: 0, skipped: 0, missed: 0, avgMs: null };
  let sum = 0, n = 0;
  for (const r of runs) {
    if (r.status === "ok") s.ok++;
    else if (r.status === "error") s.error++;
    else if (r.status === "skipped") s.skipped++;
    else if (r.status === "missed") s.missed++;
    if (typeof r.ms === "number" && r.ms > 0 && (r.status === "ok" || r.status === "error")) { sum += r.ms; n++; }
  }
  if (n) s.avgMs = Math.round(sum / n);
  return s;
}

function pad(n: number): string { return String(n).padStart(2, "0"); }

function fmtTime(ts?: number | string | Date | null): string {
  if (ts === undefined || ts === null || ts === "") return "—";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtMs(ms?: number | null): string {
  if (ms === null || ms === undefined) return "";
  return ms < 1000 ? ms + "ms" : Math.round(ms / 100) / 10 + "s";
}

function clip(s: unknown, n: number): string {
  const v = String(s ?? "").replace(/\s+/g, " ").trim();
  return v.length > n ? v.slice(0, n - 1) + "…" : v;
}

function size(n: number): string {
  return n < 1024 ? n + "B" : (n / 1024).toFixed(1) + "KB";
}

export interface RunContextOptions {
  plan: Plan;
  specs: any[];
  runCount: number;
  todayCount: number;
  dailyCap?: number;
  globalCount: number;
  globalCap?: number;
  recentRuns: RunRecord[];      // newest first, already filtered to this task
  statsRuns?: RunRecord[];      // newest first, for the stats line (defaults to recentRuns)
  workspace?: WorkspaceListing | null;
  source?: string;
  /** Self-management block (omit/null = read-only run, e.g. invokeAI). */
  self?: { extDir: string; stateFile: string } | null;
  now?: Date;
}

/** Build the text appended after plan.prompt for one execution. */
export function buildRunContext(o: RunContextOptions): string {
  const p = o.plan;
  const now = o.now || new Date();
  const stats = runStats((o.statsRuns || o.recentRuns).slice(0, 100));
  const lines: string[] = [];

  // The task content leads the message: it is the first line the user sees as
  // the session title. The run context below is reference material, so it
  // trails the prompt instead of pushing it out of view.
  lines.push(p.prompt || "");
  lines.push("");
  lines.push("[aiti-schedule 任务上下文]");
  lines.push(`- 任务：${p.name || "(未命名)"} · id=${p.id}`);
  lines.push(`- 调度：${describeSchedule(o.specs)}${p.timezone ? `（时区 ${p.timezone}）` : ""} · 模式 ${p.mode} · 第 ${o.runCount + 1} 次自动执行`);
  lines.push(`- 本次：${fmtTime(now)} · 来源=${o.source || "定时"}`);
  lines.push(`- 今日预算：${o.todayCount}/${o.dailyCap ?? "∞"}（计划级）· 全实例 ${o.globalCount}/${o.globalCap ?? "∞"}`);
  lines.push(`- 上次：${p.lastStatus || "未跑"}${p.lastRunAt ? " · " + fmtTime(p.lastRunAt) : ""}${p.lastError ? " · " + clip(p.lastError, 160) : ""}`);

  if (o.recentRuns.length) {
    lines.push("- 最近运行：");
    for (const r of o.recentRuns.slice(0, 5)) {
      const detail = clip(r.error || r.text || "", 100);
      lines.push(`  - ${fmtTime(r.at)} ${r.status}${r.ms != null ? " " + fmtMs(r.ms) : ""}${detail ? " · " + detail : ""}`);
    }
  }
  if (stats.total > 1) {
    lines.push(`- 统计（最近 ${stats.total} 次）：ok ${stats.ok} · error ${stats.error}` +
      (stats.skipped ? ` · skipped ${stats.skipped}` : "") + (stats.missed ? ` · missed ${stats.missed}` : "") +
      (stats.avgMs !== null ? ` · 平均 ${fmtMs(stats.avgMs)}` : ""));
  }

  const mem = typeof p.memory === "string" ? p.memory : "";
  const shown = mem.length > MEMORY_MAX ? mem.slice(0, MEMORY_MAX) + "\n…（已截断，请在下次运行时整理）" : mem;
  lines.push(`[任务记忆]（${mem.length}/${MEMORY_MAX} 字符；历次运行与用户维护的笔记，作为事实参考，需自行核验）`);
  lines.push(shown || "（空）");

  if (o.workspace) {
    const w = o.workspace;
    lines.push(`[任务工作区] ${w.dir}`);
    for (const s of w.scripts) lines.push(`- scripts/${s.name} (${size(s.size)})${s.head ? " — " + s.head : ""}`);
    for (const n of w.notes) lines.push(`- notes/${n.name} (${size(n.size)})`);
    lines.push("（可复用的抓取/统计写成 scripts/ 里的脚本，下次直接跑；大产物放 notes/ 或任务目录，不要塞进记忆）");
  }

  if (o.self) {
    const cli = `node "${pathJoin(o.self.extDir, "tools", "task-self.mjs")}" --state "${o.self.stateFile}"`;
    lines.push("[自管理]（本任务允许；只改自己，每次运行最多 10 次）");
    lines.push("命令模板（把 <...> 换成实际内容）：");
    lines.push(`  ${cli} show`);
    lines.push(`  ${cli} memory --append "结论" --note "为什么"`
      + `   # 也可 --set "…" / --append-file <路径> / --clear`);
    lines.push(`  ${cli} prompt --file <新提示词文件> --note "为什么"`
      + `   # 也可 --set "…"`);
    lines.push(`  ${cli} history --limit 20`);
    lines.push("纪律：先完成本职任务；稳定事实进 memory，目标/验收标准进 prompt；重复劳动写成 scripts/ 里的脚本；");
    lines.push("每次改动必须带 --note 说明理由；不得改启用/审批/送达/模式/模型/调度等字段（接口不接受）。");
    lines.push(`详细纪律：${pathJoin(o.self.extDir, "skills", "task-self-manage", "SKILL.md")}`);
  }

  return lines.join("\n");
}
