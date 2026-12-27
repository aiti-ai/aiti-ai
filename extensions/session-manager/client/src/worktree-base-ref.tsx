/**
 * worktree-base-ref (client) — prompt shown before creating a worktree from a
 * local branch that is behind its upstream. The host does the ref work; this
 * only asks and reports.
 */
import { useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { apiUrl, getLocale } from "./host-shim";

export interface BaseRefStatus {
  branch: string;
  localOid: string | null;
  remoteRef: string | null;
  remoteShort: string | null;
  remoteOid: string | null;
  ahead: number;
  behind: number;
  eligible: boolean;
  reason?: string;
  checkedOutPath?: string;
  error?: string;
}

const STRINGS = {
  en: {
    title: "Local branch is behind its upstream",
    local: "local",
    remote: "upstream",
    behind: (n: number) => `behind ${n} commit(s)`,
    ahead: (n: number) => `ahead ${n} commit(s)`,
    warning: "Syncing moves these local-only commits to a backup branch and points the branch at the upstream tip.",
    sync: "Sync and create",
    skip: "Use current base",
    cancel: "Cancel",
    cancelled: "Worktree creation cancelled",
    syncFailed: "Base sync failed",
    inspectFailed: "Could not inspect the base branch",
  },
  "zh-CN": {
    title: "本地分支落后于远端",
    local: "本地",
    remote: "远端",
    behind: (n: number) => `落后 ${n} 个提交`,
    ahead: (n: number) => `领先 ${n} 个提交`,
    warning: "同步会把本地独有提交移到备份分支，并把分支指向远端 tip。",
    sync: "同步并创建",
    skip: "直接使用当前 base",
    cancel: "取消",
    cancelled: "已取消创建 worktree",
    syncFailed: "base 同步失败",
    inspectFailed: "无法检查基准分支",
  },
  "zh-TW": {
    title: "本地分支落後於遠端",
    local: "本地",
    remote: "遠端",
    behind: (n: number) => `落後 ${n} 個提交`,
    ahead: (n: number) => `領先 ${n} 個提交`,
    warning: "同步會把本地獨有提交移到備份分支，並把分支指向遠端 tip。",
    sync: "同步並建立",
    skip: "直接使用目前 base",
    cancel: "取消",
    cancelled: "已取消建立 worktree",
    syncFailed: "base 同步失敗",
    inspectFailed: "無法檢查基準分支",
  },
} as const;

type StringKey = keyof (typeof STRINGS)["en"];
type TextKey = Exclude<StringKey, "behind" | "ahead">;

function localeKey(): keyof typeof STRINGS {
  const locale = getLocale().toLowerCase();
  if (locale.startsWith("zh-tw") || locale.startsWith("zh-hk") || locale.startsWith("zh-hant")) return "zh-TW";
  if (locale.startsWith("zh")) return "zh-CN";
  return "en";
}

function tr(key: TextKey): string {
  return STRINGS[localeKey()][key];
}

function trFn(key: "behind" | "ahead"): (n: number) => string {
  return STRINGS[localeKey()][key];
}

/* ── host calls ── */

export async function fetchBaseRefStatus(cwd: string, branch: string): Promise<BaseRefStatus | null> {
  try {
    const res = await fetch(apiUrl("/api/worktrees/base-ref"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd, branch, action: "inspect" }),
    });
    if (!res.ok) return null;
    return (await res.json()) as BaseRefStatus;
  } catch {
    return null;
  }
}

export async function syncBaseRefToUpstream(cwd: string, status: BaseRefStatus): Promise<{ ok: boolean; error?: string }> {
  if (!status.localOid || !status.remoteOid) return { ok: false, error: tr("inspectFailed") };
  try {
    const res = await fetch(apiUrl("/api/worktrees/base-ref"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cwd,
        branch: status.branch,
        action: "sync",
        expectedLocalOid: status.localOid,
        expectedRemoteOid: status.remoteOid,
        acceptLocalOnly: status.ahead > 0,
      }),
    });
    const data = await res.json().catch(() => ({})) as { status?: string; gitOutput?: string; error?: string };
    if (res.ok && data.status === "synced") return { ok: true };
    return { ok: false, error: data.gitOutput ?? data.error ?? `HTTP ${res.status}` };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Prompt (when needed) and sync the base branch before a worktree is created. */
export async function ensureBaseRefReady(cwd: string, branch: string): Promise<{ ok: boolean; error?: string }> {
  const status = await fetchBaseRefStatus(cwd, branch);
  if (!status?.eligible || status.behind === 0) return { ok: true };
  const choice = await requestBaseRefChoice(status);
  if (choice === "cancel") return { ok: false, error: tr("cancelled") };
  if (choice === "skip") return { ok: true };
  const synced = await syncBaseRefToUpstream(cwd, status);
  return synced.ok ? { ok: true } : { ok: false, error: `${tr("syncFailed")}: ${synced.error ?? ""}` };
}

/* ── overlay store ── */

export type BaseRefChoice = "sync" | "skip" | "cancel";

interface BaseRefRequest {
  status: BaseRefStatus;
  resolve: (choice: BaseRefChoice) => void;
}

const listeners = new Set<() => void>();
let requestState: BaseRefRequest | null = null;

function setRequest(next: BaseRefRequest | null): void {
  requestState = next;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // ignore
    }
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function requestBaseRefChoice(status: BaseRefStatus): Promise<BaseRefChoice> {
  return new Promise((resolve) => setRequest({ status, resolve }));
}

function settle(choice: BaseRefChoice): void {
  const current = requestState;
  if (!current) return;
  setRequest(null);
  current.resolve(choice);
}

function shortOid(oid: string | null): string {
  return oid ? oid.slice(0, 7) : "?";
}

function Card({ request }: { request: BaseRefRequest }) {
  const { status } = request;
  return (
    <div style={{
      position: "fixed",
      zIndex: 1001,
      left: "50%",
      top: 90,
      transform: "translateX(-50%)",
      width: "min(420px, calc(100vw - 24px))",
      background: "var(--bg)",
      border: "1px solid var(--border)",
      borderRadius: 10,
      boxShadow: "0 14px 36px color-mix(in srgb, var(--text) 14%, transparent)",
      padding: "12px 14px",
      textAlign: "left",
    }}>
      <div style={{ fontSize: 12, fontWeight: 600 }}>{tr("title")}</div>
      <div style={{ fontSize: 10.5, color: "var(--text-muted)", margin: "3px 0 8px", fontFamily: "var(--font-mono)" }}>
        {status.branch}
      </div>
      <div style={{ display: "flex", gap: 14, fontSize: 10.5, fontFamily: "var(--font-mono)", color: "var(--text-muted)" }}>
        <span>{tr("local")} {shortOid(status.localOid)}</span>
        <span>{tr("remote")} {status.remoteShort ?? "?"} {shortOid(status.remoteOid)}</span>
      </div>
      <div style={{ display: "flex", gap: 8, marginTop: 6, fontSize: 10.5 }}>
        <span style={{ color: "var(--accent)" }}>{trFn("behind")(status.behind)}</span>
        {status.ahead > 0 && <span style={{ color: "var(--warn, #d97706)" }}>{trFn("ahead")(status.ahead)}</span>}
      </div>
      {status.ahead > 0 && (
        <div style={{ fontSize: 10.5, color: "var(--warn, #d97706)", marginTop: 7, lineHeight: 1.5 }}>
          {tr("warning")}
        </div>
      )}
      <div style={{ display: "flex", gap: 6, justifyContent: "flex-end", marginTop: 10 }}>
        <button type="button" onClick={() => settle("cancel")} style={{
          height: 27, borderRadius: 7, fontSize: 11.5, cursor: "pointer", background: "none",
          color: "var(--text-dim)", border: "none",
        }}>{tr("cancel")}</button>
        <button type="button" onClick={() => settle("skip")} style={{
          height: 27, borderRadius: 7, fontSize: 11.5, cursor: "pointer",
          background: "var(--bg-hover)", color: "var(--text)", border: "1px solid var(--border)",
        }}>{tr("skip")}</button>
        <button type="button" onClick={() => settle("sync")} style={{
          height: 27, borderRadius: 7, fontSize: 11.5, cursor: "pointer", fontWeight: 600,
          background: "var(--accent)", color: "var(--bg)", border: "1px solid var(--accent)",
        }}>{tr("sync")}</button>
      </div>
    </div>
  );
}

export function WorktreeBaseRefOverlay() {
  const request = useSyncExternalStore(subscribe, () => requestState, () => null);
  if (!request) return null;
  return createPortal(<Card request={request} />, document.body);
}
