/**
 * ConflictDialog · resolve one unmerged file from the git changes list.
 *
 * Mirrors the worktree merge card's AI handoff: conflicts preselect "always hand to AI"
 * (uncheck to go back to the manual resolver). AI mode hides the per-block editor,
 * shows scope (all conflicts + continue, or only this file), an optional guidance box
 * and launches a fresh pi session through POST /api/agent/new.
 *
 * Manual mode: parses `<<<<<<< / ======= / >>>>>>>` blocks and lets the user choose
 * current / incoming / both per block, writes the merged text through the host file
 * API (base-hash checked) and stages it as resolved (`git add`).
 */
import { useEffect, useState } from "react";
import { apiUrl, showToast } from "./host-shim";
import { ct, currentLocale } from "./comp-i18n";
import { parseConflictBlocks, resolveConflictBlocks, type ConflictBlock, type ConflictChoice } from "./conflict-text";
import { buildConflictAiPrompt, conflictItemsFromRefs, type ConflictAiOperation, type ConflictAiScope } from "./conflict-ai";
import { AiConflictList, AiScopePicker } from "./conflict-ai-dialog";
import { relFromBase } from "./lib";
import { startAiSession } from "@aiti-ai/ext-shared/git-ops-client/start-ai-session";
import type { FolderGit } from "./git-toolbar";

const btn = (active = false, danger = false) => ({
  display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 4,
  height: 24, padding: "0 9px", borderRadius: 5, cursor: "pointer",
  fontSize: 11, fontWeight: 600, fontFamily: "inherit", whiteSpace: "nowrap" as const,
  border: "1px solid " + (active ? "var(--accent)" : danger ? "color-mix(in srgb, var(--danger, #f87171) 45%, transparent)" : "var(--border)"),
  background: active ? "color-mix(in srgb, var(--accent) 14%, transparent)" : danger ? "color-mix(in srgb, var(--danger, #f87171) 8%, transparent)" : "var(--bg-panel, var(--bg))",
  color: active ? "var(--accent)" : danger ? "var(--danger, #f87171)" : "var(--text, inherit)",
});

export function ConflictDialog(p: {
  filePath: string;
  rel: string;
  git: FolderGit;
  onOpenFile: (path: string) => void;
  onClose: () => void;
  onDone: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [blocks, setBlocks] = useState<ConflictBlock[]>([]);
  const [choices, setChoices] = useState<Record<number, ConflictChoice>>({});
  const [sha, setSha] = useState("");
  const [binary, setBinary] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [action, setAction] = useState<"save" | "side" | "stage" | null>(null);
  // AI handoff (default preselected while conflicts exist, like the merge card's alwaysAi).
  const [alwaysAi, setAlwaysAi] = useState(true);
  const [aiScope, setAiScope] = useState<ConflictAiScope>("all");
  const [aiGuide, setAiGuide] = useState("");
  const [aiBusy, setAiBusy] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);

  const repoRoot = p.git.refs?.repo || "";
  const operation = (p.git.refs?.operation ?? null) as ConflictAiOperation | null;
  const branch = p.git.refs?.current ?? null;
  const promptFile = (relFromBase(p.filePath, repoRoot || undefined) || p.rel).replace(/\\/g, "/");
  const refConflicts = conflictItemsFromRefs(p.git.refs);
  const aiConflicts = refConflicts.length > 0 ? refConflicts : [{ path: promptFile }];

  const load = async () => {
    setLoading(true);
    setErr(null);
    try {
      const r = await fetch(apiUrl("/api/files/get"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: p.filePath, type: "read" }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d?.error || "HTTP " + r.status);
      const normalized = typeof d?.content === "string" ? d.content.replace(/\r\n?/g, "\n") : "";
      const parsed = d?.binary || d?.truncated ? [] : parseConflictBlocks(normalized);
      setText(normalized);
      setBlocks(parsed);
      setChoices({});
      setBinary(!!d?.binary);
      setTruncated(!!d?.truncated);
      setSha(typeof d?.edit?.sha256 === "string" ? d.edit.sha256 : "");
    } catch (e: any) {
      setErr(ct("git.conflictDialog.loadFailed", { error: String(e?.message || e) }));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [p.filePath]);

  const decideSide = async (side: "ours" | "theirs") => {
    if (action) return;
    setAction("side");
    setErr(null);
    try {
      const r = await p.git.resolveConflict(p.filePath, side);
      if (r.status !== 200 || r.data?.ok === false) {
        setErr(ct("git.conflictDialog.resolveFailed", { error: String(r.data?.error || ("HTTP " + r.status)) }));
        return;
      }
      p.onDone();
      p.onClose();
    } finally {
      setAction(null);
    }
  };

  const markResolved = async () => {
    if (action) return;
    setAction("stage");
    setErr(null);
    try {
      const st = await p.git.opPaths("stage", [p.filePath]);
      if (st !== 200) { setErr(ct("git.conflictDialog.stageFailed", { status: st })); return; }
      p.onDone();
      p.onClose();
    } finally {
      setAction(null);
    }
  };

  const save = async () => {
    if (action) return;
    if (blocks.some((_, i) => !choices[i])) { setErr(ct("git.conflictDialog.needChoice")); return; }
    if (!sha) { setErr(ct("git.conflictDialog.loadFailed", { error: "missing hash" })); return; }
    setAction("save");
    setErr(null);
    try {
      const ordered = blocks.map((_, i) => choices[i] as ConflictChoice);
      const resolved = resolveConflictBlocks(text, ordered);
      const r = await fetch(apiUrl("/api/files/write"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: p.filePath, text: resolved, base: sha }),
      });
      if (r.status === 409) {
        setErr(ct("git.conflictDialog.writeConflict"));
        await load();
        return;
      }
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { setErr(d?.error || ("HTTP " + r.status)); return; }
      const st = await p.git.opPaths("stage", [p.filePath]);
      if (st !== 200) {
        setErr(ct("git.conflictDialog.stageFailed", { status: st }));
        await load();
        return;
      }
      p.onDone();
      p.onClose();
    } finally {
      setAction(null);
    }
  };

  const launchAi = async () => {
    if (aiBusy) return;
    if (!repoRoot) {
      setAiError(ct("git.aiStartFailed", { error: "repository root unknown" }));
      return;
    }
    setAiBusy(true);
    setAiError(null);
    try {
      const prompt = buildConflictAiPrompt({
        repo: repoRoot,
        operation,
        branch,
        conflicts: aiConflicts,
        scope: aiScope,
        file: aiScope === "file" ? promptFile : null,
        guidance: aiGuide,
      }, /^zh/i.test(currentLocale()) ? "zh" : "en");
      const r = await startAiSession(apiUrl, { cwd: repoRoot, prompt });
      if (r.error) {
        setAiError(ct("git.aiStartFailed", { error: r.error }));
        return;
      }
      showToast(r.sessionId ? ct("git.aiStarted", { id: r.sessionId.slice(0, 8) }) : ct("git.aiStartedShort"), { tone: "success" });
      p.onClose();
    } finally {
      setAiBusy(false);
    }
  };

  const setAll = (c: ConflictChoice) => setChoices(Object.fromEntries(blocks.map((_, i) => [i, c])));
  const busy = action !== null || aiBusy;

  return (
    <div onClick={(e) => { if (e.target === e.currentTarget && !busy) p.onClose(); }}
      style={{ position: "fixed", inset: 0, zIndex: 600, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", padding: 12 }}>
      <div role="dialog" aria-modal="true" aria-label={ct("git.conflictDialog.title")}
        style={{ width: "min(760px, 96vw)", maxHeight: "88vh", display: "flex", flexDirection: "column", background: "var(--bg-panel, var(--bg))", border: "1px solid var(--border)", borderRadius: 10, boxShadow: "0 12px 40px rgba(0,0,0,0.35)", padding: 12, gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <span style={{ fontWeight: 700, fontSize: 13, color: "var(--git-conflict, #ad0707)", flexShrink: 0 }}>⚠ {ct("git.conflictDialog.title")}</span>
          <span title={p.filePath} style={{ fontFamily: "var(--font-mono, monospace)", fontSize: 11, color: "var(--text-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1, minWidth: 0 }}>{p.rel}</span>
          <button type="button" disabled={busy} onClick={p.onClose} style={btn()} title={ct("git.conflictDialog.close")}>✕</button>
        </div>

        {/* Always-AI toggle: conflicts preselect AI handoff (uncheck to resolve manually). */}
        <div style={{ display: "flex", alignItems: "center", gap: 7, padding: "7px 9px", border: "1px solid var(--border)", borderRadius: 8, background: "var(--bg-hover)" }}>
          <input id="gr-always-ai" type="checkbox" checked={alwaysAi} disabled={busy} onChange={(e) => { setAlwaysAi(e.target.checked); setAiError(null); }}
            style={{ accentColor: "var(--accent)", margin: 0 }} />
          <label htmlFor="gr-always-ai" style={{ fontWeight: 600, fontSize: 11.5, cursor: "pointer", color: alwaysAi ? "var(--text)" : "var(--text-muted, var(--text-dim))" }}>{ct("git.aiAlways")}</label>
          <span style={{ color: "var(--text-dim)", fontSize: 10.5 }}>{alwaysAi ? ct("git.aiPresetNote") : ct("git.aiUncheckedNote")}</span>
        </div>

        {alwaysAi ? (
          <>
            {aiError ? (
              <div role="alert" style={{ fontSize: 11, color: "var(--danger, #f87171)", border: "1px solid color-mix(in srgb, var(--danger, #f87171) 40%, transparent)", borderRadius: 6, padding: "5px 8px" }}>{aiError}</div>
            ) : null}
            <div style={{ overflowY: "auto", minHeight: 0, display: "flex", flexDirection: "column", gap: 9 }}>
              <AiScopePicker count={aiConflicts.length} op={operation} file={promptFile} scope={aiScope} onScope={setAiScope} disabled={busy} />
              <div>
                <div style={{ fontSize: 10.5, fontWeight: 700, color: "var(--text-dim)", marginBottom: 4 }}>{ct("git.aiConflictsLabel")}</div>
                <AiConflictList conflicts={aiConflicts} />
              </div>
              <div>
                <div style={{ fontSize: 10.5, fontWeight: 700, color: "var(--text-dim)", marginBottom: 4 }}>{ct("git.aiGuidance")}</div>
                <textarea value={aiGuide} disabled={busy} onChange={(e) => setAiGuide(e.target.value)} placeholder={ct("git.aiGuidancePh")} rows={3}
                  style={{ width: "100%", boxSizing: "border-box" as const, resize: "vertical" as const, minHeight: 60, maxHeight: 160, background: "var(--bg-panel, var(--bg))", border: "1px solid var(--border)", borderRadius: 7, color: "var(--text)", fontSize: 11.5, padding: "6px 8px", outline: "none", fontFamily: "inherit" }} />
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 10.5, color: "var(--text-dim)" }}>
                <span>{ct("git.aiLocation")}:</span>
                <code style={{ fontFamily: "var(--font-mono, monospace)", background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 4, padding: "1px 5px", fontSize: 10 }}>{repoRoot || "?"}</code>
                <span>· {ct("git.aiHint")}</span>
              </div>
              <div style={{ fontSize: 10.5, color: "var(--text-muted, var(--text-dim))" }}>{ct("git.aiLaunchHint")}</div>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6, justifyContent: "flex-end", borderTop: "1px solid var(--border)", paddingTop: 8 }}>
              <button type="button" disabled={busy} onClick={p.onClose} style={btn()}>{ct("git.conflictDialog.close")}</button>
              <button type="button" disabled={busy} onClick={() => void launchAi()} data-ai-launch="1"
                style={{ ...btn(true), background: "var(--accent)", color: "var(--bg, #fff)", borderColor: "var(--accent)", opacity: busy ? 0.6 : 1 }}>
                {aiBusy ? ct("git.aiBusy") : ct("git.aiLaunch")}
              </button>
            </div>
          </>
        ) : (
          <>
            {err ? (
              <div role="alert" style={{ fontSize: 11, color: "var(--danger, #f87171)", border: "1px solid color-mix(in srgb, var(--danger, #f87171) 40%, transparent)", borderRadius: 6, padding: "5px 8px" }}>{err}</div>
            ) : null}
            <div style={{ overflowY: "auto", minHeight: 0, display: "flex", flexDirection: "column", gap: 8 }}>
              {loading ? (
                <div style={{ padding: 16, textAlign: "center", color: "var(--text-dim)", fontSize: 12 }}>{ct("git.conflictDialog.loading")}</div>
              ) : binary || truncated ? (
                <div style={{ fontSize: 12, color: "var(--text-muted, var(--text-dim))", padding: "4px 0" }}>{ct("git.conflictDialog.binary")}</div>
              ) : blocks.length === 0 ? (
                <div style={{ fontSize: 12, color: "var(--text-muted, var(--text-dim))", padding: "4px 0" }}>{ct("git.conflictDialog.noMarkers")}</div>
              ) : (
                <>
                  <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                    <button type="button" disabled={busy} onClick={() => setAll("ours")} style={btn()}>{ct("git.conflictDialog.allOurs")}</button>
                    <button type="button" disabled={busy} onClick={() => setAll("theirs")} style={btn()}>{ct("git.conflictDialog.allTheirs")}</button>
                    <button type="button" disabled={busy} onClick={() => setAll("both")} style={btn()}>{ct("git.conflictDialog.allBoth")}</button>
                    <span style={{ flex: 1 }} />
                    <button type="button" disabled={busy} onClick={() => decideSide("ours")} style={btn()}>{ct("git.conflictDialog.wholeOurs")}</button>
                    <button type="button" disabled={busy} onClick={() => decideSide("theirs")} style={btn()}>{ct("git.conflictDialog.wholeTheirs")}</button>
                    <button type="button" disabled={busy} onClick={() => { p.onOpenFile(p.filePath); p.onClose(); }} style={btn()}>{ct("git.conflictDialog.openFile")}</button>
                  </div>
                  {blocks.map((b, i) => {
                    const cur = choices[i];
                    return (
                      <div key={b.startLine} style={{ border: "1px solid var(--border)", borderRadius: 8, padding: 8, display: "flex", flexDirection: "column", gap: 6 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          <span style={{ fontSize: 11, fontWeight: 700, color: "var(--text)" }}>{ct("git.conflictDialog.block", { index: i + 1, total: blocks.length })}</span>
                          <span style={{ fontSize: 10, color: "var(--text-dim)", fontFamily: "var(--font-mono, monospace)" }}>L{b.startLine + 1}</span>
                        </div>
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                          {[
                            { key: "ours" as const, title: ct("git.conflictDialog.ours", { label: b.oursLabel || "HEAD" }), lines: b.ours, color: "var(--accent)" },
                            { key: "theirs" as const, title: ct("git.conflictDialog.theirs", { label: b.theirsLabel || "" }), lines: b.theirs, color: "var(--git-conflict, #ad0707)" },
                          ].map((side) => (
                            <div key={side.key} style={{ flex: "1 1 260px", minWidth: 0, border: "1px solid var(--border)", borderRadius: 6, overflow: "hidden" }}>
                              <div style={{ fontSize: 10.5, fontWeight: 600, color: side.color, padding: "3px 6px", borderBottom: "1px solid var(--border)", background: "var(--bg-hover)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{side.title}</div>
                              <pre style={{ margin: 0, padding: 6, fontSize: 11, lineHeight: 1.45, fontFamily: "var(--font-mono, monospace)", color: "var(--text)", maxHeight: 150, overflow: "auto", whiteSpace: "pre", background: "transparent" }}>{side.lines.length ? side.lines.join("\n") : "∅"}</pre>
                            </div>
                          ))}
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                          {(["ours", "theirs", "both"] as const).map((c) => (
                            <button key={c} type="button" disabled={busy} aria-pressed={cur === c} onClick={() => setChoices((prev) => ({ ...prev, [i]: c }))} style={btn(cur === c)}>
                              {ct(c === "ours" ? "git.conflictDialog.choiceOurs" : c === "theirs" ? "git.conflictDialog.choiceTheirs" : "git.conflictDialog.choiceBoth")}
                            </button>
                          ))}
                          {b.baseLabel !== undefined ? <span style={{ fontSize: 10, color: "var(--text-dim)", fontFamily: "var(--font-mono, monospace)" }}>base: {b.baseLabel}</span> : null}
                        </div>
                      </div>
                    );
                  })}
                </>
              )}
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", borderTop: "1px solid var(--border)", paddingTop: 8 }}>
              {blocks.length === 0 && !loading && !binary && !truncated ? (
                <>
                  <button type="button" disabled={busy} onClick={() => decideSide("ours")} style={btn()}>{ct("git.conflictDialog.wholeOurs")}</button>
                  <button type="button" disabled={busy} onClick={() => decideSide("theirs")} style={btn()}>{ct("git.conflictDialog.wholeTheirs")}</button>
                  <button type="button" disabled={busy} onClick={markResolved} style={btn()}>{ct("git.conflictDialog.markResolved")}</button>
                  <button type="button" disabled={busy} onClick={() => { p.onOpenFile(p.filePath); p.onClose(); }} style={btn()}>{ct("git.conflictDialog.openFile")}</button>
                </>
              ) : null}
              {(binary || truncated) ? (
                <>
                  <button type="button" disabled={busy} onClick={() => decideSide("ours")} style={btn()}>{ct("git.conflictDialog.wholeOurs")}</button>
                  <button type="button" disabled={busy} onClick={() => decideSide("theirs")} style={btn()}>{ct("git.conflictDialog.wholeTheirs")}</button>
                  <button type="button" disabled={busy} onClick={() => { p.onOpenFile(p.filePath); p.onClose(); }} style={btn()}>{ct("git.conflictDialog.openFile")}</button>
                </>
              ) : null}
              <span style={{ flex: 1 }} />
              <button type="button" disabled={busy} onClick={p.onClose} style={btn()}>{ct("git.conflictDialog.close")}</button>
              {blocks.length > 0 ? (
                <button type="button" disabled={busy} onClick={save}
                  style={{ ...btn(true), background: "var(--accent)", color: "var(--bg, #fff)", borderColor: "var(--accent)", opacity: busy ? 0.6 : 1 }}>
                  {action === "save" ? ct("git.conflictDialog.saving") : ct("git.conflictDialog.save")}
                </button>
              ) : null}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
