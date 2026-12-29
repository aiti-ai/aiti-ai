/**
 * ConflictAiDialog · compact "hand this conflict to AI" handoff dialog.
 *
 * Opened from the operation banner (all conflicts + continue) and from a conflict
 * row's AI shortcut (scope defaults to that file, can switch back to all).
 * Session launch reuses POST /api/agent/new via startAiSession; nothing is sent
 * until the user clicks the launch button.
 */
import { useState } from "react";
import { apiUrl, showToast } from "./host-shim";
import { ct, currentLocale } from "./comp-i18n";
import { buildConflictAiPrompt, conflictContinueCommand, type ConflictAiOperation, type ConflictAiScope } from "./conflict-ai";
import { startAiSession } from "@aiti-ai/ext-shared/git-ops-client/start-ai-session";

const OP_LABEL_KEY: Record<ConflictAiOperation, string> = {
  merge: "git.op.merge",
  rebase: "git.op.rebase",
  "cherry-pick": "git.op.cherryPick",
  revert: "git.op.revert",
  am: "git.op.am",
};

export function conflictOperationLabel(operation: ConflictAiOperation | null | undefined): string {
  return operation ? ct(OP_LABEL_KEY[operation]) : "";
}

/** Human label for an unmerged porcelain pair (UU / UD / DU / AA / DD ...). */
export function conflictKindLabel(xy?: string): string {
  const pair = (xy || "").slice(0, 2).toUpperCase();
  if (pair === "UU") return ct("git.aiKind.uu");
  if (pair === "UD") return ct("git.aiKind.ud");
  if (pair === "DU") return ct("git.aiKind.du");
  if (pair === "AA") return ct("git.aiKind.aa");
  if (pair === "DD") return ct("git.aiKind.dd");
  return ct("git.aiKind.other");
}

const chipBtn = (primary = false) => ({
  display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 4,
  height: 24, padding: "0 10px", borderRadius: 5, cursor: "pointer",
  fontSize: 11, fontWeight: 600, fontFamily: "inherit", whiteSpace: "nowrap" as const,
  border: "1px solid " + (primary ? "var(--accent)" : "var(--border)"),
  background: primary ? "var(--accent)" : "var(--bg-panel, var(--bg))",
  color: primary ? "var(--bg, #fff)" : "var(--text, inherit)",
} as const);

/** Scope radios shared by the AI handoff dialog and the conflict dialog's AI mode. */
export function AiScopePicker(p: {
  count: number;
  op: ConflictAiOperation | null;
  file: string | null;
  scope: ConflictAiScope;
  onScope: (s: ConflictAiScope) => void;
  disabled?: boolean;
}) {
  const opLabel = conflictOperationLabel(p.op);
  const cmd = conflictContinueCommand(p.op);
  const allTitle = p.op
    ? ct("git.aiScopeAll", { count: p.count, op: opLabel })
    : ct("git.aiScopeAllNoOp", { count: p.count });
  const allDesc = p.op ? ct("git.aiScopeAllDesc", { cmd }) : ct("git.aiScopeAllDescNoOp");
  const options: { key: ConflictAiScope; title: string; desc: string }[] = [
    { key: "all", title: allTitle, desc: allDesc },
  ];
  if (p.file) {
    options.push({
      key: "file",
      title: ct("git.aiScopeFile", { file: p.file }),
      desc: ct("git.aiScopeFileDesc"),
    });
  }
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <div style={{ fontSize: 10.5, fontWeight: 700, color: "var(--text-dim)", letterSpacing: "0.03em" }}>{ct("git.aiScopeLabel")}</div>
      {options.map((o) => {
        const on = p.scope === o.key;
        return (
          <label key={o.key} onClick={() => { if (!p.disabled) p.onScope(o.key); }}
            style={{ display: "flex", gap: 8, alignItems: "flex-start", padding: "8px 10px", borderRadius: 8, cursor: p.disabled ? "default" : "pointer",
              border: "1px solid " + (on ? "var(--accent)" : "var(--border)"),
              background: on ? "color-mix(in srgb, var(--accent) 10%, transparent)" : "var(--bg-panel, var(--bg))" }}>
            <input type="radio" name="conflictAiScope" checked={on} onChange={() => { if (!p.disabled) p.onScope(o.key); }} style={{ accentColor: "var(--accent)", margin: "2px 0 0" }} />
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 600, fontSize: 11.5, color: "var(--text)" }}>{o.title}</div>
              <div style={{ fontSize: 10.5, color: "var(--text-dim)", marginTop: 2, fontFamily: "var(--font-mono, monospace)", overflowWrap: "anywhere" }}>{o.desc}</div>
            </div>
          </label>
        );
      })}
    </div>
  );
}

/** Compact conflict list summary (badge + path + kind). */
export function AiConflictList(p: { conflicts: { path: string; xy?: string }[] }) {
  return (
    <div style={{ border: "1px solid var(--border)", borderRadius: 8, overflow: "hidden" }}>
      <div style={{ padding: "5px 9px", fontSize: 10, color: "var(--text-dim)", background: "var(--bg-hover)", borderBottom: "1px solid var(--border)" }}>
        {ct("git.aiConflictsHead", { count: p.conflicts.length })}
      </div>
      {p.conflicts.map((c) => (
        <div key={c.path} style={{ display: "flex", alignItems: "center", gap: 7, padding: "4px 9px", fontFamily: "var(--font-mono, monospace)", fontSize: 11 }}>
          <span style={{ width: 24, fontWeight: 700, color: "var(--git-conflict, #ad0707)", flexShrink: 0 }}>{c.xy || "C"}</span>
          <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text)" }}>{c.path}</span>
          <span style={{ color: "var(--text-dim)", fontSize: 10, flexShrink: 0 }}>{conflictKindLabel(c.xy)}</span>
        </div>
      ))}
    </div>
  );
}

export function ConflictAiDialog(p: {
  repo: string;
  operation: ConflictAiOperation | null;
  branch: string | null;
  conflicts: { path: string; xy?: string }[];
  /** When set, the dialog offers "only this file" scope (default) and "all conflicts". */
  file?: string | null;
  initialScope?: ConflictAiScope;
  onClose: () => void;
}) {
  const [scope, setScope] = useState<ConflictAiScope>(p.initialScope ?? (p.file ? "file" : "all"));
  const [guidance, setGuidance] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const opLabel = conflictOperationLabel(p.operation);
  const cmd = conflictContinueCommand(p.operation);

  const launch = async () => {
    if (busy) return;
    setBusy(true);
    setErr(null);
    try {
      const prompt = buildConflictAiPrompt({
        repo: p.repo,
        operation: p.operation,
        branch: p.branch,
        conflicts: p.conflicts,
        scope,
        file: p.file || null,
        guidance,
      }, /^zh/i.test(currentLocale()) ? "zh" : "en");
      const r = await startAiSession(apiUrl, { cwd: p.repo, prompt });
      if (r.error) {
        setErr(ct("git.aiStartFailed", { error: r.error }));
        return;
      }
      showToast(r.sessionId ? ct("git.aiStarted", { id: r.sessionId.slice(0, 8) }) : ct("git.aiStartedShort"), { tone: "success" });
      p.onClose();
    } finally {
      setBusy(false);
    }
  };

  const fixedText = p.operation
    ? ct("git.aiBannerFixed", { count: p.conflicts.length, cmd })
    : ct("git.aiBannerFixedNoOp", { count: p.conflicts.length });

  return (
    <div onClick={(e) => { if (e.target === e.currentTarget && !busy) p.onClose(); }}
      style={{ position: "fixed", inset: 0, zIndex: 610, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", padding: 12 }}>
      <div role="dialog" aria-modal="true" aria-label={ct("git.aiBannerTitle")}
        style={{ width: "min(720px, 96vw)", maxHeight: "88vh", display: "flex", flexDirection: "column", background: "var(--bg-panel, var(--bg))", border: "1px solid var(--border)", borderRadius: 10, boxShadow: "0 12px 40px rgba(0,0,0,0.35)" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 12px 8px", borderBottom: "1px solid var(--border)", minWidth: 0 }}>
          <span style={{ fontWeight: 700, fontSize: 13, color: "var(--accent)", flexShrink: 0 }}>{ct("git.aiBannerTitle")}</span>
          <span style={{ fontFamily: "var(--font-mono, monospace)", fontSize: 11, color: "var(--text-dim)", flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {p.operation ? ct("git.aiBannerSub", { op: opLabel, branch: p.branch || "?" }) : (p.branch || "?")}
          </span>
          <button type="button" disabled={busy} onClick={p.onClose} style={chipBtn()}>✕</button>
        </div>
        <div style={{ padding: "10px 12px", overflowY: "auto", minHeight: 0, display: "flex", flexDirection: "column", gap: 9 }}>
          <div style={{ fontSize: 11, color: "var(--text-muted, var(--text-dim))" }}>{fixedText}</div>
          <AiConflictList conflicts={p.conflicts} />
          {p.file ? (
            <AiScopePicker count={p.conflicts.length} op={p.operation} file={p.file} scope={scope} onScope={setScope} disabled={busy} />
          ) : null}
          <div>
            <div style={{ fontSize: 10.5, fontWeight: 700, color: "var(--text-dim)", marginBottom: 4 }}>{ct("git.aiGuidance")}</div>
            <textarea value={guidance} onChange={(e) => setGuidance(e.target.value)} placeholder={ct("git.aiGuidancePh")} rows={3}
              style={{ width: "100%", boxSizing: "border-box" as const, resize: "vertical" as const, minHeight: 60, maxHeight: 160, background: "var(--bg-panel, var(--bg))", border: "1px solid var(--border)", borderRadius: 7, color: "var(--text)", fontSize: 11.5, padding: "6px 8px", outline: "none", fontFamily: "inherit" }} />
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 10.5, color: "var(--text-dim)" }}>
            <span>{ct("git.aiLocation")}:</span>
            <code style={{ fontFamily: "var(--font-mono, monospace)", background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 4, padding: "1px 5px", fontSize: 10 }}>{p.repo}</code>
            <span>· {ct("git.aiHint")}</span>
          </div>
          {err ? <div role="alert" style={{ fontSize: 11, color: "var(--danger, #f87171)", border: "1px solid color-mix(in srgb, var(--danger, #f87171) 40%, transparent)", borderRadius: 6, padding: "5px 8px" }}>{err}</div> : null}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6, justifyContent: "flex-end", padding: "10px 12px", borderTop: "1px solid var(--border)" }}>
          <button type="button" disabled={busy} onClick={p.onClose} style={chipBtn()}>{ct("git.conflictDialog.close")}</button>
          <button type="button" disabled={busy} onClick={() => void launch()} data-ai-launch="1"
            style={{ ...chipBtn(true), opacity: busy ? 0.6 : 1 }}>
            {busy ? ct("git.aiBusy") : ct("git.aiLaunch")}
          </button>
        </div>
      </div>
    </div>
  );
}
