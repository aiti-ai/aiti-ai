/**
 * worktree-cleanup (client) — disk usage and plan-based cleanup dialog.
 *
 * Data comes from /api/worktrees/{space,cleanup/*}; every request is user
 * driven (open, refresh, preview, apply), so there is no polling. A plan is
 * only an intent: the host re-checks every hold before deleting.
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { apiUrl, getLocale } from "./host-shim";
import { showConfirm } from "./confirm-dialog";

interface SpaceItem { name: string; bytes: number; entries: number }
interface SpaceEntry {
  path: string; branch: string | null; isMain: boolean; isCurrent: boolean;
  bytes: number; entries: number; topLevel: SpaceItem[];
  omittedTopLevelCount: number; omittedTopLevelBytes: number;
  lastCommitAt: string | null; dirty: boolean; merged: boolean | null;
  savedSessions: number; activeSessions: number; provisioning: boolean;
  error?: string; truncated?: boolean;
}
interface SpaceAnalysis {
  scannedAt: string; repoRoot: string; totalBytes: number; worktreeCount: number;
  scannedWorktreeCount: number; unavailableWorktreeCount: number; truncated: boolean;
  worktrees: SpaceEntry[];
}
interface CleanupHold { code: string; count?: number; days?: number; detail?: string }
interface CleanupCandidate { path: string; branch: string | null; bytes: number; eligible: boolean; holds: CleanupHold[] }
interface CleanupPlan {
  id: string; repoRoot: string; createdAt: string; expiresAt: string; rulesHash: string;
  planHash: string; rules: { minAgeDays: number; requireMerged: boolean; requireClean: boolean; includeSavedSessions: boolean };
  analysisScannedAt: string; candidates: CleanupCandidate[]; eligibleCount: number; reclaimableBytes: number;
}
interface CleanupApplyResult {
  planId: string;
  removed: Array<{ path: string; bytes: number }>;
  kept: Array<{ path: string; holds: CleanupHold[] }>;
  failed: Array<{ path: string; error: string }>;
  reclaimedBytes: number;
}

const STRINGS = {
  en: {
    menuLabel: "Worktree cleanup…",
    title: "Worktree cleanup",
    total: "total",
    worktrees: "worktrees",
    truncated: "Some sizes are lower bounds (scan truncated).",
    minAge: "Older than (days)",
    requireMerged: "Only merged branches",
    requireClean: "Only clean worktrees",
    refresh: "Refresh",
    preview: "Preview cleanup",
    apply: "Apply plan",
    scanning: "Scanning…",
    planTitle: "Plan",
    eligible: "eligible",
    reclaimable: "reclaimable",
    expires: "expires",
    applyTitle: "Apply cleanup plan?",
    applyMessage: (n: number, size: string) => `Removes ${n} worktree(s), reclaiming about ${size}. Branches are kept.`,
    applyConfirm: "Remove worktrees",
    noCandidates: "Nothing is eligible under these rules.",
    removed: "Removed",
    kept: "Kept",
    failed: "Failed",
    reclaimed: "Reclaimed",
    main: "main",
    current: "current",
    dirty: "dirty",
    merged: "merged",
    unmerged: "unmerged",
    unknown: "merge unknown",
    sessions: (n: number) => `${n} session(s)`,
    active: (n: number) => `${n} active`,
    provisioning: "provisioning",
    failedRequest: (status: number) => `Request failed (HTTP ${status})`,
    error: "Error",
  },
  "zh-CN": {
    menuLabel: "Worktree 清理…",
    title: "Worktree 清理",
    total: "合计",
    worktrees: "个工作树",
    truncated: "部分大小是下限（扫描被截断）。",
    minAge: "早于（天）",
    requireMerged: "只清已合并分支",
    requireClean: "只清清空工作树",
    refresh: "刷新",
    preview: "预览清理",
    apply: "执行计划",
    scanning: "扫描中…",
    planTitle: "清理计划",
    eligible: "可清理",
    reclaimable: "可回收",
    expires: "过期时间",
    applyTitle: "执行清理计划？",
    applyMessage: (n: number, size: string) => `将删除 ${n} 个 worktree，预计回收 ${size}。分支会保留。`,
    applyConfirm: "删除 worktree",
    noCandidates: "当前规则下没有可清理项。",
    removed: "已删除",
    kept: "保留",
    failed: "失败",
    reclaimed: "已回收",
    main: "主工作树",
    current: "当前",
    dirty: "有改动",
    merged: "已合并",
    unmerged: "未合并",
    unknown: "合并状态未知",
    sessions: (n: number) => `${n} 个会话`,
    active: (n: number) => `${n} 个活跃`,
    provisioning: "provisioning 中",
    failedRequest: (status: number) => `请求失败（HTTP ${status}）`,
    error: "错误",
  },
  "zh-TW": {
    menuLabel: "Worktree 清理…",
    title: "Worktree 清理",
    total: "合計",
    worktrees: "個工作樹",
    truncated: "部分大小是下限（掃描被截斷）。",
    minAge: "早於（天）",
    requireMerged: "只清已合併分支",
    requireClean: "只清清空工作樹",
    refresh: "重新整理",
    preview: "預覽清理",
    apply: "執行計畫",
    scanning: "掃描中…",
    planTitle: "清理計畫",
    eligible: "可清理",
    reclaimable: "可回收",
    expires: "過期時間",
    applyTitle: "執行清理計畫？",
    applyMessage: (n: number, size: string) => `將刪除 ${n} 個 worktree，預計回收 ${size}。分支會保留。`,
    applyConfirm: "刪除 worktree",
    noCandidates: "目前規則下沒有可清理項。",
    removed: "已刪除",
    kept: "保留",
    failed: "失敗",
    reclaimed: "已回收",
    main: "主工作樹",
    current: "目前",
    dirty: "有改動",
    merged: "已合併",
    unmerged: "未合併",
    unknown: "合併狀態未知",
    sessions: (n: number) => `${n} 個會話`,
    active: (n: number) => `${n} 個活躍`,
    provisioning: "provisioning 中",
    failedRequest: (status: number) => `請求失敗（HTTP ${status}）`,
    error: "錯誤",
  },
} as const;

type LocaleKey = keyof typeof STRINGS;
function localeKey(): LocaleKey {
  const locale = getLocale().toLowerCase();
  if (locale.startsWith("zh-tw") || locale.startsWith("zh-hk") || locale.startsWith("zh-hant")) return "zh-TW";
  if (locale.startsWith("zh")) return "zh-CN";
  return "en";
}
function tr<K extends keyof (typeof STRINGS)["en"]>(key: K): (typeof STRINGS)["en"][K] {
  return STRINGS[localeKey()][key] as (typeof STRINGS)["en"][K];
}

type HoldCode =
  | "main_worktree"
  | "current_worktree"
  | "detached_head"
  | "scan_error"
  | "scan_truncated"
  | "provisioning"
  | "active_session"
  | "saved_session"
  | "dirty"
  | "unmerged"
  | "merge_unknown"
  | "last_commit_unknown"
  | "younger_than"
  | "no_longer_registered";

/** Host holds are stable codes; the wording belongs to this client. */
const HOLD_LABELS: Record<LocaleKey, Record<HoldCode, string | ((hold: CleanupHold) => string)>> = {
  en: {
    main_worktree: "main worktree",
    current_worktree: "current worktree",
    detached_head: "detached HEAD",
    scan_error: (hold) => `scan error: ${hold.detail ?? "unknown"}`,
    scan_truncated: "size is a lower bound (scan truncated)",
    provisioning: "provisioning in progress",
    active_session: (hold) => `active session (${hold.count ?? 0})`,
    saved_session: (hold) => `saved session (${hold.count ?? 0})`,
    dirty: "dirty worktree",
    unmerged: "branch is not merged",
    merge_unknown: "merge state unknown",
    last_commit_unknown: "last commit time unknown",
    younger_than: (hold) => `younger than ${hold.days ?? 0} day(s)`,
    no_longer_registered: "worktree no longer registered",
  },
  "zh-CN": {
    main_worktree: "主工作树",
    current_worktree: "当前工作树",
    detached_head: "detached HEAD（无分支可回）",
    scan_error: (hold) => `扫描错误：${hold.detail ?? "未知"}`,
    scan_truncated: "大小是下限（扫描截断）",
    provisioning: "provisioning 进行中",
    active_session: (hold) => `活跃会话（${hold.count ?? 0}）`,
    saved_session: (hold) => `已保存会话（${hold.count ?? 0}）`,
    dirty: "有未提交改动",
    unmerged: "分支未合并",
    merge_unknown: "合并状态未知",
    last_commit_unknown: "最后提交时间未知",
    younger_than: (hold) => `不足 ${hold.days ?? 0} 天`,
    no_longer_registered: "worktree 已不在注册表",
  },
  "zh-TW": {
    main_worktree: "主工作樹",
    current_worktree: "目前工作樹",
    detached_head: "detached HEAD（無分支可回）",
    scan_error: (hold) => `掃描錯誤：${hold.detail ?? "未知"}`,
    scan_truncated: "大小是下限（掃描截斷）",
    provisioning: "provisioning 進行中",
    active_session: (hold) => `活躍會話（${hold.count ?? 0}）`,
    saved_session: (hold) => `已儲存會話（${hold.count ?? 0}）`,
    dirty: "有未提交改動",
    unmerged: "分支未合併",
    merge_unknown: "合併狀態未知",
    last_commit_unknown: "最後提交時間未知",
    younger_than: (hold) => `不足 ${hold.days ?? 0} 天`,
    no_longer_registered: "worktree 已不在註冊表",
  },
};

function holdLabel(hold: CleanupHold): string {
  const entry = HOLD_LABELS[localeKey()][hold.code as HoldCode];
  if (!entry) return hold.code;
  return typeof entry === "function" ? entry(hold) : entry;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

async function postJson<T>(pathName: string, body: unknown): Promise<{ ok: boolean; status: number; data: T | null }> {
  try {
    const response = await fetch(apiUrl(pathName), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => null) as T | null;
    return { ok: response.ok, status: response.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}

/* ── open state ── */

let openState: { open: boolean; cwd: string } = { open: false, cwd: "" };
const openListeners = new Set<() => void>();
function emitOpen(): void {
  for (const listener of [...openListeners]) {
    try { listener(); } catch { /* ignore */ }
  }
}
export function openWorktreeCleanup(cwd: string): void {
  openState = { open: true, cwd };
  emitOpen();
}
export function worktreeCleanupMenuLabel(): string {
  return tr("menuLabel");
}
export function closeWorktreeCleanup(): void {
  openState = { ...openState, open: false };
  emitOpen();
}
export function useWorktreeCleanupOpen(): { open: boolean; cwd: string } {
  return useSyncExternalStore(
    (callback) => { openListeners.add(callback); return () => { openListeners.delete(callback); }; },
    () => openState,
  );
}

/* ── dialog ── */

const chipStyle = {
  fontSize: 9.5,
  padding: "1px 5px",
  borderRadius: 4,
  border: "1px solid var(--border)",
  color: "var(--text-dim)",
  whiteSpace: "nowrap" as const,
};

function entryChips(entry: SpaceEntry): string[] {
  const chips: string[] = [];
  if (entry.isMain) chips.push(tr("main"));
  else if (entry.isCurrent) chips.push(tr("current"));
  if (entry.dirty) chips.push(tr("dirty"));
  if (entry.merged === true) chips.push(tr("merged"));
  else if (entry.merged === false) chips.push(tr("unmerged"));
  else chips.push(tr("unknown"));
  if (entry.savedSessions > 0) chips.push(tr("sessions")(entry.savedSessions));
  if (entry.activeSessions > 0) chips.push(tr("active")(entry.activeSessions));
  if (entry.provisioning) chips.push(tr("provisioning"));
  if (entry.truncated) chips.push("≥");
  return chips;
}

export function WorktreeCleanupDialog({ cwd, onClose }: { cwd: string; onClose: () => void }) {
  const [analysis, setAnalysis] = useState<SpaceAnalysis | null>(null);
  const [plan, setPlan] = useState<CleanupPlan | null>(null);
  const [result, setResult] = useState<CleanupApplyResult | null>(null);
  const [busy, setBusy] = useState<"scan" | "preview" | "apply" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [minAgeDays, setMinAgeDays] = useState(30);
  const [requireMerged, setRequireMerged] = useState(true);
  const [requireClean, setRequireClean] = useState(true);

  const scan = useCallback(async () => {
    setBusy("scan");
    setError(null);
    const response = await postJson<SpaceAnalysis>("/api/worktrees/space", { cwd });
    if (response.ok && response.data) setAnalysis(response.data);
    else setError(tr("failedRequest")(response.status));
    setBusy(null);
  }, [cwd]);

  useEffect(() => { void scan(); }, [scan]);

  const preview = async () => {
    setBusy("preview");
    setError(null);
    setResult(null);
    const response = await postJson<CleanupPlan>("/api/worktrees/cleanup/preview", {
      cwd,
      rules: { minAgeDays, requireMerged, requireClean },
    });
    if (response.ok && response.data) setPlan(response.data);
    else setError(tr("failedRequest")(response.status));
    setBusy(null);
  };

  const apply = () => {
    if (!plan) return;
    showConfirm({
      title: tr("applyTitle"),
      message: tr("applyMessage")(plan.eligibleCount, formatBytes(plan.reclaimableBytes)),
      confirmLabel: tr("applyConfirm"),
      danger: true,
      onConfirm: async () => {
        setBusy("apply");
        const response = await postJson<CleanupApplyResult>("/api/worktrees/cleanup/apply", {
          cwd,
          planId: plan.id,
          planHash: plan.planHash,
        });
        setBusy(null);
        if (!response.ok || !response.data) {
          throw new Error(tr("failedRequest")(response.status));
        }
        setResult(response.data);
        setPlan(null);
        await scan();
      },
    });
  };

  const candidateByPath = new Map((plan?.candidates ?? []).map((candidate) => [candidate.path, candidate]));
  const rows = analysis?.worktrees ?? [];

  return (
    <div
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
      style={{ position: "fixed", inset: 0, zIndex: 900, background: "rgba(0,0,0,0.35)", display: "flex", alignItems: "center", justifyContent: "center" }}
    >
      <div
        data-ext-float="1" data-ext-float-full="1" data-ext-float-keepmask="1"
        data-ext-float-key="sm.worktree-cleanup" data-ext-float-w={760} data-ext-float-h={600} data-ext-float-min-h={340}
        onClick={(event) => event.stopPropagation()}
        style={{ width: 760, height: 600, maxWidth: "94vw", maxHeight: "84vh", display: "flex", flexDirection: "column", borderRadius: 10, background: "var(--bg)", border: "1px solid var(--border)", boxShadow: "0 14px 36px color-mix(in srgb, var(--text) 16%, transparent)", fontSize: 12, color: "var(--text)" }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", borderBottom: "1px solid var(--border)", fontWeight: 600 }}>
          {tr("title")}
          <span style={{ color: "var(--text-dim)", fontSize: 10.5, fontFamily: "var(--font-mono)", fontWeight: 400, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{cwd}</span>
          <button type="button" onClick={onClose} aria-label="✕" style={{ border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer", fontSize: 12, padding: "2px 4px" }}>✕</button>
        </div>

        <div style={{ padding: "8px 12px", borderBottom: "1px solid var(--border)", display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <span style={{ color: "var(--text-dim)", fontSize: 11 }}>
            {analysis ? `${formatBytes(analysis.totalBytes)} · ${analysis.worktreeCount} ${tr("worktrees")}` : tr("scanning")}
          </span>
          <span style={{ flex: 1 }} />
          <label style={{ display: "flex", gap: 5, alignItems: "center", fontSize: 11, color: "var(--text-dim)" }}>
            {tr("minAge")}
            <input
              type="number" min={0} value={minAgeDays}
              onChange={(event) => setMinAgeDays(Math.max(0, Number(event.target.value) || 0))}
              style={{ width: 56, height: 22, background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 5, color: "var(--text)", fontSize: 11, padding: "0 6px" }}
            />
          </label>
          <label style={{ display: "flex", gap: 4, alignItems: "center", fontSize: 11, color: "var(--text-dim)" }}>
            <input type="checkbox" checked={requireMerged} onChange={(event) => setRequireMerged(event.target.checked)} />
            {tr("requireMerged")}
          </label>
          <label style={{ display: "flex", gap: 4, alignItems: "center", fontSize: 11, color: "var(--text-dim)" }}>
            <input type="checkbox" checked={requireClean} onChange={(event) => setRequireClean(event.target.checked)} />
            {tr("requireClean")}
          </label>
          <button type="button" onClick={() => void scan()} disabled={busy !== null} style={{ height: 24, borderRadius: 6, fontSize: 11, cursor: "pointer", background: "var(--bg-hover)", color: "var(--text)", border: "1px solid var(--border)" }}>{tr("refresh")}</button>
          <button type="button" onClick={() => void preview()} disabled={busy !== null} style={{ height: 24, borderRadius: 6, fontSize: 11, cursor: "pointer", fontWeight: 600, background: "var(--accent)", color: "var(--bg)", border: "1px solid var(--accent)" }}>{tr("preview")}</button>
        </div>

        <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", padding: "8px 12px" }}>
          {error && <div style={{ color: "var(--danger, #ef4444)", marginBottom: 8 }}>{tr("error")}: {error}</div>}
          {analysis?.truncated && <div style={{ color: "var(--text-dim)", marginBottom: 8, fontSize: 10.5 }}>{tr("truncated")}</div>}

          {rows.map((entry) => {
            const candidate = candidateByPath.get(entry.path);
            return (
              <div key={entry.path} style={{ display: "flex", gap: 8, alignItems: "flex-start", padding: "6px 0", borderBottom: "1px solid var(--border)" }}>
                <span style={{ width: 14, flexShrink: 0, color: candidate ? (candidate.eligible ? "var(--ok, #10b981)" : "var(--text-dim)") : "var(--text-dim)" }}>
                  {candidate ? (candidate.eligible ? "●" : "○") : "·"}
                </span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontFamily: "var(--font-mono)", fontSize: 10.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={entry.path}>
                    {entry.branch ?? "(detached)"} <span style={{ color: "var(--text-dim)" }}>· {entry.path}</span>
                  </div>
                  <div style={{ display: "flex", gap: 4, marginTop: 3, flexWrap: "wrap" }}>
                    {entryChips(entry).map((chip, index) => <span key={`${chip}-${index}`} style={chipStyle}>{chip}</span>)}
                    {candidate?.holds.map((hold, index) => (
                      <span key={`hold-${index}`} style={{ ...chipStyle, color: "var(--warn, #d97706)", borderColor: "color-mix(in srgb, var(--warn, #d97706) 40%, transparent)" }}>{holdLabel(hold)}</span>
                    ))}
                  </div>
                </div>
                <span style={{ fontFamily: "var(--font-mono)", fontSize: 10.5, color: "var(--text-muted)", whiteSpace: "nowrap" }}>
                  {entry.truncated ? "≥" : ""}{formatBytes(entry.bytes)}
                </span>
              </div>
            );
          })}

          {plan && (
            <div style={{ marginTop: 10, padding: "8px 10px", border: "1px solid var(--border)", borderRadius: 8, background: "var(--bg-hover)" }}>
              <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                <b style={{ fontSize: 11.5 }}>{tr("planTitle")}</b>
                <span style={{ fontSize: 10.5, color: "var(--text-dim)" }}>{plan.eligibleCount} {tr("eligible")} · {formatBytes(plan.reclaimableBytes)} {tr("reclaimable")} · {tr("expires")} {new Date(plan.expiresAt).toLocaleTimeString()}</span>
                <span style={{ flex: 1 }} />
                <button type="button" onClick={apply} disabled={busy !== null || plan.eligibleCount === 0} style={{ height: 24, borderRadius: 6, fontSize: 11, cursor: plan.eligibleCount ? "pointer" : "default", fontWeight: 600, background: "var(--danger, #ef4444)", color: "#fff", border: "1px solid var(--danger, #ef4444)", opacity: plan.eligibleCount ? 1 : 0.5 }}>{tr("apply")}</button>
              </div>
              {plan.eligibleCount === 0 && <div style={{ fontSize: 10.5, color: "var(--text-dim)", marginTop: 5 }}>{tr("noCandidates")}</div>}
            </div>
          )}

          {result && (
            <div style={{ marginTop: 10, padding: "8px 10px", border: "1px solid var(--border)", borderRadius: 8 }}>
              <div style={{ fontSize: 11.5, fontWeight: 600 }}>{tr("reclaimed")}: {formatBytes(result.reclaimedBytes)}</div>
              {result.removed.length > 0 && <div style={{ fontSize: 10.5, color: "var(--ok, #10b981)", marginTop: 4 }}>{tr("removed")}: {result.removed.map((entry) => entry.path).join(", ")}</div>}
              {result.kept.length > 0 && <div style={{ fontSize: 10.5, color: "var(--text-dim)", marginTop: 2 }}>{tr("kept")}: {result.kept.map((entry) => `${entry.path} (${entry.holds.map(holdLabel).join(", ")})`).join(", ")}</div>}
              {result.failed.length > 0 && <div style={{ fontSize: 10.5, color: "var(--danger, #ef4444)", marginTop: 2 }}>{tr("failed")}: {result.failed.map((entry) => `${entry.path} (${entry.error})`).join(", ")}</div>}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
