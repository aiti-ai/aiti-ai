/**
 * worktree-provisioning (client) — approval overlay, provisioning progress and
 * the shared "create a worktree with hooks" helper.
 *
 * The host owns parsing, trust hashes and execution; this module only asks the
 * user, calls /api/worktrees*, and streams job progress over SSE (no polling).
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { apiUrl, getExtService, getLocale, onExtServiceChange } from "./host-shim";
import { ensureBaseRefReady } from "./worktree-base-ref";
import {
  isTerminalProvisioningState,
  normalizeLocaleKey,
  shortHash,
  type ProvisioningState,
} from "./worktree-provisioning.pure";

export interface HookScript {
  script: string;
  hash: string;
  shell: string;
}

export interface WorktreeHooks {
  setup: HookScript | null;
  archive: HookScript | null;
  sharedDirectories: string[];
  includePaths: string[];
  startupPolicy: "wait-for-setup" | "start-immediately";
}

interface HooksResponse {
  projectRoot: string;
  config: WorktreeHooks;
  approved: { setup: boolean; archive: boolean };
  warnings: string[];
}

export interface ProvisioningSnapshot {
  id: string;
  worktreePath: string;
  branch: string;
  state: ProvisioningState;
  startedAt: string;
  finishedAt: string | null;
  exitCode: number | null;
  error: string | null;
  warnings: string[];
  logPath: string;
  logTail: string;
}

/* ── tiny local i18n (the extension owns this surface) ── */

const STRINGS = {
  en: {
    setupTitle: "Repository setup script",
    setupSource: "aiti.yaml · scripts.setup",
    setupWarning: "Runs with the pi-web service account's permissions. Only run scripts from a repository you trust.",
    setupHash: "sha256",
    setupRun: "Run setup",
    setupSkip: "Skip this time",
    setupCancel: "Cancel",
    setupCancelled: "Worktree creation cancelled",
    archiveTitle: "Repository archive script",
    archiveSource: "aiti.yaml · scripts.archive",
    archiveWarning: "Runs with the pi-web service account's permissions before the worktree is deleted.",
    archiveRun: "Run archive and delete",
    archiveSkip: "Delete directly",
    archiveCancelled: "Deletion cancelled",
    setupFailed: "Setup failed",
    progressTitle: "Preparing worktree",
    progressCancel: "Cancel",
    progressOpen: "Open without waiting",
    progressRetry: "Retry",
    progressFailed: "Setup failed",
    progressReady: "Ready",
    progressCancelled: "Cancelled",
    progressInterrupted: "Interrupted",
    progressLog: "Output",
    progressNoOutput: "No output yet.",
    helperAsk: "Ask AI",
    helperSetupMsg: "Is this setup script safe? What does it do?",
    helperArchiveMsg: "What does this archive script do? Should it run before deletion?",
    helperProgressMsg: "Look at this provisioning log — is anything wrong?",
    helperPlaceholder: "Ask about this script…",
  },
  "zh-CN": {
    setupTitle: "仓库 setup 脚本",
    setupSource: "aiti.yaml · scripts.setup",
    setupWarning: "脚本以 pi-web 服务权限运行。只运行你信任的仓库内容。",
    setupHash: "sha256",
    setupRun: "运行 setup",
    setupSkip: "跳过本次",
    setupCancel: "取消",
    setupCancelled: "已取消创建 worktree",
    archiveTitle: "仓库 archive 脚本",
    archiveSource: "aiti.yaml · scripts.archive",
    archiveWarning: "删除 worktree 前以 pi-web 服务权限运行。",
    archiveRun: "运行 archive 并删除",
    archiveSkip: "直接删除",
    archiveCancelled: "已取消删除",
    setupFailed: "setup 失败",
    progressTitle: "正在准备 worktree",
    progressCancel: "取消",
    progressOpen: "不等待，直接打开",
    progressRetry: "重试",
    progressFailed: "setup 失败",
    progressReady: "完成",
    progressCancelled: "已取消",
    progressInterrupted: "已中断",
    progressLog: "输出",
    progressNoOutput: "暂无输出。",
    helperAsk: "问 AI",
    helperSetupMsg: "这个 setup 脚本安全吗？它在做什么？",
    helperArchiveMsg: "这个 archive 脚本会做什么？删除前应该运行吗？",
    helperProgressMsg: "看一下这段 provisioning 日志，有什么问题吗？",
    helperPlaceholder: "针对这段脚本提问…",
  },
  "zh-TW": {
    setupTitle: "儲存庫 setup 腳本",
    setupSource: "aiti.yaml · scripts.setup",
    setupWarning: "腳本以 pi-web 服務權限執行。只執行你信任的儲存庫內容。",
    setupHash: "sha256",
    setupRun: "執行 setup",
    setupSkip: "跳過本次",
    setupCancel: "取消",
    setupCancelled: "已取消建立 worktree",
    archiveTitle: "儲存庫 archive 腳本",
    archiveSource: "aiti.yaml · scripts.archive",
    archiveWarning: "刪除 worktree 前以 pi-web 服務權限執行。",
    archiveRun: "執行 archive 並刪除",
    archiveSkip: "直接刪除",
    archiveCancelled: "已取消刪除",
    setupFailed: "setup 失敗",
    progressTitle: "正在準備 worktree",
    progressCancel: "取消",
    progressOpen: "不等待，直接開啟",
    progressRetry: "重試",
    progressFailed: "setup 失敗",
    progressReady: "完成",
    progressCancelled: "已取消",
    progressInterrupted: "已中斷",
    progressLog: "輸出",
    progressNoOutput: "尚無輸出。",
    helperAsk: "問 AI",
    helperSetupMsg: "這個 setup 腳本安全嗎？它在做什麼？",
    helperArchiveMsg: "這個 archive 腳本會做什麼？刪除前應該執行嗎？",
    helperProgressMsg: "看一下這段 provisioning 日誌，有什麼問題嗎？",
    helperPlaceholder: "針對這段腳本提問…",
  },
} as const;

type StringKey = keyof (typeof STRINGS)["en"];

function localeKey(): keyof typeof STRINGS {
  return normalizeLocaleKey(getLocale());
}

function tr(key: StringKey): string {
  return STRINGS[localeKey()][key];
}

/* ── host calls ── */

export async function fetchWorktreeHooks(cwd: string): Promise<HooksResponse | null> {
  try {
    const res = await fetch(apiUrl("/api/worktrees/hooks"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd }),
    });
    if (!res.ok) return null;
    return (await res.json()) as HooksResponse;
  } catch {
    return null;
  }
}

/* ── approval overlay store ── */

export type ApprovalChoice = "run" | "skip" | "cancel";

interface ApprovalState {
  kind: "setup" | "archive";
  script: HookScript;
  repoRoot?: string;
  resolve: (choice: ApprovalChoice) => void;
}

const approvalListeners = new Set<() => void>();
let approvalState: ApprovalState | null = null;

function setApproval(next: ApprovalState | null): void {
  approvalState = next;
  for (const listener of [...approvalListeners]) {
    try {
      listener();
    } catch {
      // a broken subscriber must not break the flow
    }
  }
}

function subscribeApproval(listener: () => void): () => void {
  approvalListeners.add(listener);
  return () => approvalListeners.delete(listener);
}

export function requestHookApproval(
  kind: "setup" | "archive",
  script: HookScript,
  repoRoot?: string,
): Promise<ApprovalChoice> {
  return new Promise((resolve) => setApproval({ kind, script, repoRoot, resolve }));
}

function settleApproval(choice: ApprovalChoice): void {
  const current = approvalState;
  if (!current) return;
  setApproval(null);
  current.resolve(choice);
}

/* ── wait-for-setup overlay store ── */

export type WaitResult = "ready" | "open" | "failed";

interface WaitState {
  id: string;
  resolve: (result: WaitResult) => void;
}

const waitListeners = new Set<() => void>();
let waitState: WaitState | null = null;

function setWait(next: WaitState | null): void {
  waitState = next;
  for (const listener of [...waitListeners]) {
    try {
      listener();
    } catch {
      // ignore
    }
  }
}

function subscribeWait(listener: () => void): () => void {
  waitListeners.add(listener);
  return () => waitListeners.delete(listener);
}

export function requestProvisioningWait(id: string): Promise<WaitResult> {
  return new Promise((resolve) => setWait({ id, resolve }));
}

function settleWait(result: WaitResult): void {
  const current = waitState;
  if (!current) return;
  setWait(null);
  current.resolve(result);
}

/* ── shared create helper ── */

export interface CreateOptions {
  setup: "run" | "skip";
  approvedSetupHash?: string;
}

export interface CreateResult {
  path?: string;
  error?: string;
  provisioning?: { id: string };
}

/**
 * Ask for hook approval when needed, create the worktree, then wait for
 * provisioning when the repository asks for wait-for-setup.
 */
export async function createWorktreeWithApproval(args: {
  projectRoot: string;
  branch: string;
  create: (branch: string, options: CreateOptions) => Promise<CreateResult>;
}): Promise<CreateResult> {
  const baseReady = await ensureBaseRefReady(args.projectRoot, args.branch);
  if (!baseReady.ok) return { error: baseReady.error };
  const hooks = await fetchWorktreeHooks(args.projectRoot);
  let setup: "run" | "skip" = "skip";
  let approvedSetupHash: string | undefined;
  if (hooks?.config.setup) {
    if (hooks.approved.setup) {
      setup = "run";
      approvedSetupHash = hooks.config.setup.hash;
    } else {
      const choice = await requestHookApproval("setup", hooks.config.setup, args.projectRoot);
      if (choice === "cancel") return { error: tr("setupCancelled") };
      if (choice === "run") {
        setup = "run";
        approvedSetupHash = hooks.config.setup.hash;
      }
    }
  }

  const created = await args.create(args.branch, {
    setup,
    ...(approvedSetupHash ? { approvedSetupHash } : {}),
  });
  if (!created.path || !created.provisioning?.id) return created;
  if (hooks?.config.startupPolicy === "start-immediately") return created;

  const result = await requestProvisioningWait(created.provisioning.id);
  if (result === "failed") return { path: created.path, error: tr("setupFailed") };
  return created;
}

const approvedThisSession = new Set<string>();

/** Ask for archive approval when needed, then remove the worktree. */
export async function removeWorktreeWithApproval(args: {
  projectRoot: string;
  path: string;
  force: boolean;
  remove: (
    path: string,
    force: boolean,
    options?: { runArchiveHook?: boolean; approvedArchiveHash?: string },
  ) => Promise<{ dirty?: boolean; error?: string }>;
}): Promise<{ dirty?: boolean; error?: string }> {
  const hooks = await fetchWorktreeHooks(args.projectRoot);
  let runArchiveHook = false;
  let approvedArchiveHash: string | undefined;
  if (hooks?.config.archive) {
    const hash = hooks.config.archive.hash;
    if (hooks.approved.archive || approvedThisSession.has(hash)) {
      runArchiveHook = true;
      approvedArchiveHash = hash;
    } else {
      const choice = await requestHookApproval("archive", hooks.config.archive, args.projectRoot);
      if (choice === "cancel") return { error: tr("archiveCancelled") };
      if (choice === "run") {
        runArchiveHook = true;
        approvedArchiveHash = hash;
        approvedThisSession.add(hash);
      }
    }
  }
  return args.remove(
    args.path,
    args.force,
    runArchiveHook ? { runArchiveHook: true, approvedArchiveHash } : undefined,
  );
}

/* ── provisioning stream ── */

function parseEventData<T>(event: Event): T | null {
  try {
    return JSON.parse((event as MessageEvent).data) as T;
  } catch {
    return null;
  }
}

export function useProvisioning(id: string | null) {
  const [snapshot, setSnapshot] = useState<ProvisioningSnapshot | null>(null);
  const [output, setOutput] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!id) return;
    let closed = false;
    let source: EventSource | null = null;
    setSnapshot(null);
    setOutput("");
    setError(null);

    void (async () => {
      try {
        const res = await fetch(apiUrl(`/api/worktrees/provisioning/${encodeURIComponent(id)}`));
        if (!res.ok) {
          if (!closed) setError(`HTTP ${res.status}`);
          return;
        }
        const initial = (await res.json()) as ProvisioningSnapshot;
        if (closed) return;
        setSnapshot(initial);
        setOutput(initial.logTail ?? "");
        if (isTerminalProvisioningState(initial.state)) return;
        source = new EventSource(apiUrl(`/api/worktrees/provisioning/${encodeURIComponent(id)}/events`));
        source.addEventListener("snapshot", (event) => {
          const next = parseEventData<ProvisioningSnapshot>(event);
          if (next) setSnapshot(next);
        });
        source.addEventListener("state", (event) => {
          const next = parseEventData<{ state: ProvisioningSnapshot["state"] }>(event);
          if (next) setSnapshot((current) => (current ? { ...current, state: next.state } : current));
        });
        source.addEventListener("output", (event) => {
          const next = parseEventData<{ text: string }>(event);
          if (next?.text) setOutput((current) => (current + next.text).slice(-20_000));
        });
        source.addEventListener("warning", (event) => {
          const next = parseEventData<{ message: string }>(event);
          if (next?.message) {
            setSnapshot((current) => (current ? { ...current, warnings: [...current.warnings, next.message] } : current));
          }
        });
        source.addEventListener("done", (event) => {
          const next = parseEventData<{ state: ProvisioningSnapshot["state"]; exitCode: number | null; error?: string }>(event);
          if (next) {
            setSnapshot((current) => (current ? { ...current, state: next.state, exitCode: next.exitCode, error: next.error ?? current.error } : current));
          }
          source?.close();
        });
      } catch (cause) {
        if (!closed) setError(cause instanceof Error ? cause.message : String(cause));
      }
    })();

    return () => {
      closed = true;
      source?.close();
    };
  }, [id]);

  return { snapshot, output, error };
}

/* ── overlay UI ── */

const cardStyle = {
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
  fontFamily: "inherit",
  textAlign: "left",
} as const;

const buttonStyle = {
  height: 27,
  borderRadius: 7,
  fontSize: 11.5,
  cursor: "pointer",
  background: "var(--bg-hover)",
  color: "var(--text)",
  border: "1px solid var(--border)",
} as const;

const primaryButtonStyle = {
  ...buttonStyle,
  fontWeight: 600,
  background: "var(--accent)",
  color: "var(--bg)",
  border: "1px solid var(--accent)",
} as const;

const ghostButtonStyle = {
  ...buttonStyle,
  background: "none",
  color: "var(--text-dim)",
  border: "none",
} as const;

/* ── AI helper (aiti-helper.invoke service; no skill file) ── */

interface HelperPrompt {
  system: string;
  message: string;
  placeholder: string;
  contextLabel: string;
  dialogEl?: HTMLElement | null;
}

function invokeAiHelper(prompt: HelperPrompt): boolean {
  const invoke = getExtService<((opts: Record<string, unknown>) => unknown) | undefined>("aiti-helper.invoke");
  if (typeof invoke !== "function") return false;
  try {
    invoke({
      extId: "session-manager",
      extName: "Session Manager",
      system: prompt.system,
      message: prompt.message,
      placeholder: prompt.placeholder,
      contextLabel: prompt.contextLabel,
      dialogEl: prompt.dialogEl ?? null,
      dockRight: true,
    });
    return true;
  } catch {
    return false;
  }
}

function useHelperAvailable(): boolean {
  const [available, setAvailable] = useState(() => typeof getExtService("aiti-helper.invoke") === "function");
  useEffect(() => onExtServiceChange((key, phase) => {
    if (key === "aiti-helper.invoke") setAvailable(phase === "up");
  }), []);
  return available;
}

function SparkIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <path d="M8 1.8 9.5 6l4.2 1.5L9.5 9 8 13.2 6.5 9 2.3 7.5 6.5 6 8 1.8Z" />
    </svg>
  );
}

function HelperButton({ onClick, label }: { onClick: () => void; label: string }) {
  const available = useHelperAvailable();
  if (!available) return null;
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      style={{
        border: "none",
        background: "none",
        color: "var(--text-muted)",
        cursor: "pointer",
        padding: "2px 4px",
        lineHeight: 1,
        display: "inline-flex",
        alignItems: "center",
      }}
    >
      <SparkIcon />
    </button>
  );
}

function repoLabel(repoRoot: string | undefined): string {
  return repoRoot ? repoRoot.split(/[\\/]/).filter(Boolean).pop() ?? "" : "";
}

function ApprovalCard({ request }: { request: ApprovalState }) {
  const archive = request.kind === "archive";
  const cardRef = useRef<HTMLDivElement | null>(null);
  const askHelper = () => {
    const repo = repoLabel(request.repoRoot);
    invokeAiHelper({
      system: [
        archive
          ? "The user is deciding whether to run a repository archive script before deleting a git worktree."
          : "The user is deciding whether to run a repository setup script in a new git worktree.",
        request.repoRoot ? `Repository: ${request.repoRoot}` : "",
        `${archive ? "Archive" : "Setup"} script (from aiti.yaml):`,
        request.script.script,
        `sha256: ${request.script.hash}`,
        "The script runs with the pi-web service account's permissions. Explain what it does and flag risks (file deletion or overwrite, network access, credential use, package installation, external commands). End with a clear recommendation to run or skip. Do not execute anything and do not claim you did.",
      ].filter(Boolean).join("\n"),
      message: tr(archive ? "helperArchiveMsg" : "helperSetupMsg"),
      placeholder: tr("helperPlaceholder"),
      contextLabel: `${archive ? "Worktree archive" : "Worktree setup"}${repo ? ` · ${repo}` : ""} · ${shortHash(request.script.hash)}`,
      dialogEl: cardRef.current,
    });
  };
  return (
    <div ref={cardRef} style={cardStyle}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <div style={{ fontSize: 12, fontWeight: 600, flex: 1 }}>{tr(archive ? "archiveTitle" : "setupTitle")}</div>
        <HelperButton onClick={askHelper} label={tr("helperAsk")} />
      </div>
      <div style={{ fontSize: 10.5, color: "var(--text-muted)", margin: "2px 0 7px", fontFamily: "var(--font-mono)" }}>
        {tr(archive ? "archiveSource" : "setupSource")}
      </div>
      <pre style={{
        margin: 0,
        background: "var(--bg-hover)",
        border: "1px solid var(--border)",
        borderRadius: 6,
        padding: "7px 9px",
        fontFamily: "var(--font-mono)",
        fontSize: 10.5,
        lineHeight: 1.6,
        color: "var(--text)",
        whiteSpace: "pre-wrap",
        wordBreak: "break-word",
        maxHeight: 160,
        overflow: "auto",
      }}>{request.script.script}</pre>
      <div style={{ fontSize: 10, color: "var(--text-dim)", margin: "5px 0 0", fontFamily: "var(--font-mono)" }}>
        {tr("setupHash")} {shortHash(request.script.hash)}
      </div>
      <div style={{ fontSize: 10.5, color: "var(--warn, #d97706)", margin: "7px 0 9px", lineHeight: 1.5 }}>
        {tr(archive ? "archiveWarning" : "setupWarning")}
      </div>
      <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
        <button type="button" style={ghostButtonStyle} onClick={() => settleApproval("cancel")}>{tr("setupCancel")}</button>
        <button type="button" style={buttonStyle} onClick={() => settleApproval("skip")}>{tr(archive ? "archiveSkip" : "setupSkip")}</button>
        <button type="button" style={primaryButtonStyle} onClick={() => settleApproval("run")}>{tr(archive ? "archiveRun" : "setupRun")}</button>
      </div>
    </div>
  );
}

function stateLabel(state: ProvisioningSnapshot["state"]): string {
  switch (state) {
    case "ready": return tr("progressReady");
    case "failed": return tr("progressFailed");
    case "cancelled": return tr("progressCancelled");
    case "interrupted": return tr("progressInterrupted");
    default: return state;
  }
}

function ProgressCard({ request }: { request: WaitState }) {
  const [jobId, setJobId] = useState(request.id);
  const { snapshot, output } = useProvisioning(jobId);
  const state = snapshot?.state ?? "queued";
  const terminal = isTerminalProvisioningState(state);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const logTail = (output || snapshot?.logTail || "").split(/\r?\n/).slice(-14).join("\n");
  const askHelper = () => {
    invokeAiHelper({
      system: [
        "A worktree provisioning job is running: it links shared directories, copies ignored files, then runs the repository setup script.",
        `Worktree: ${snapshot?.worktreePath ?? ""}`,
        `Branch: ${snapshot?.branch ?? ""}`,
        `State: ${state}`,
        snapshot?.exitCode !== null && snapshot?.exitCode !== undefined ? `Exit code: ${snapshot.exitCode}` : "",
        snapshot?.error ? `Error: ${snapshot.error}` : "",
        "Log tail:",
        logTail || "(no output)",
        "Explain what the log shows, diagnose any failure, and suggest a concrete next step. Do not execute commands.",
      ].filter(Boolean).join("\n"),
      message: tr("helperProgressMsg"),
      placeholder: tr("helperPlaceholder"),
      contextLabel: `Worktree provisioning · ${state}`,
      dialogEl: cardRef.current,
    });
  };

  useEffect(() => {
    if (state === "ready") settleWait("ready");
  }, [state]);

  const cancel = async () => {
    await fetch(apiUrl(`/api/worktrees/provisioning/${encodeURIComponent(jobId)}`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "cancel" }),
    }).catch(() => undefined);
    settleWait("open");
  };
  const retry = async () => {
    const res = await fetch(apiUrl(`/api/worktrees/provisioning/${encodeURIComponent(jobId)}`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "retry" }),
    }).catch(() => null);
    if (!res?.ok) return;
    const next = await res.json().catch(() => null) as { id?: string } | null;
    if (next?.id) setJobId(next.id);
  };
  return (
    <div ref={cardRef} style={cardStyle}>
      <div style={{ fontSize: 12, fontWeight: 600, display: "flex", alignItems: "center", gap: 7 }}>
        {tr("progressTitle")}
        <span style={{ fontSize: 10.5, fontWeight: 500, color: terminal ? "var(--text-muted)" : "var(--accent)" }}>
          {stateLabel(state)}
        </span>
        <span style={{ flex: 1 }} />
        <HelperButton onClick={askHelper} label={tr("helperAsk")} />
      </div>
      <div style={{ fontSize: 10.5, color: "var(--text-muted)", margin: "2px 0 7px", fontFamily: "var(--font-mono)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        {snapshot?.branch ?? ""} · {snapshot?.worktreePath ?? ""}
      </div>
      <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 4 }}>{tr("progressLog")}</div>
      <pre style={{
        margin: 0,
        background: "var(--bg-hover)",
        border: "1px solid var(--border)",
        borderRadius: 6,
        padding: "7px 9px",
        fontFamily: "var(--font-mono)",
        fontSize: 10,
        lineHeight: 1.6,
        color: "var(--text-muted)",
        whiteSpace: "pre-wrap",
        wordBreak: "break-word",
        height: 140,
        overflow: "auto",
      }}>{logTail || tr("progressNoOutput")}</pre>
      {snapshot?.error && (
        <div style={{ fontSize: 10.5, color: "var(--danger, #ef4444)", marginTop: 6 }}>{snapshot.error}</div>
      )}
      <div style={{ display: "flex", gap: 6, justifyContent: "flex-end", marginTop: 9 }}>
        {terminal && state !== "ready" && (
          <button type="button" style={buttonStyle} onClick={retry}>{tr("progressRetry")}</button>
        )}
        {terminal && state !== "ready" && (
          <button type="button" style={buttonStyle} onClick={() => settleWait("open")}>{tr("progressOpen")}</button>
        )}
        {!terminal && (
          <button type="button" style={buttonStyle} onClick={() => settleWait("open")}>{tr("progressOpen")}</button>
        )}
        {!terminal && (
          <button type="button" style={ghostButtonStyle} onClick={cancel}>{tr("progressCancel")}</button>
        )}
      </div>
    </div>
  );
}

export function WorktreeProvisioningOverlay() {
  const approval = useSyncExternalStore(subscribeApproval, () => approvalState, () => null);
  const wait = useSyncExternalStore(subscribeWait, () => waitState, () => null);
  if (!approval && !wait) return null;
  return createPortal(
    <>
      {approval && <ApprovalCard request={approval} />}
      {wait && <ProgressCard request={wait} />}
    </>,
    document.body,
  );
}
