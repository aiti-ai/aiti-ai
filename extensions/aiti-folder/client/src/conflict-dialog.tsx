/**
 * ConflictDialog · resolve one unmerged file from the git changes list.
 *
 * Text files: parses `<<<<<<< / ======= / >>>>>>>` blocks and lets the user choose
 * current / incoming / both per block, writes the merged text through the host file
 * API (base-hash checked) and stages it as resolved (`git add`).
 * Binary / truncated files: falls back to whole-file side picks or the editor.
 */
import { useEffect, useState } from "react";
import { apiUrl } from "./host-shim";
import { ct } from "./comp-i18n";
import { parseConflictBlocks, resolveConflictBlocks, type ConflictBlock, type ConflictChoice } from "./conflict-text";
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

  const setAll = (c: ConflictChoice) => setChoices(Object.fromEntries(blocks.map((_, i) => [i, c])));
  const busy = action !== null;

  return (
    <div onClick={(e) => { if (e.target === e.currentTarget && !busy) p.onClose(); }}
      style={{ position: "fixed", inset: 0, zIndex: 600, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", padding: 12 }}>
      <div role="dialog" aria-label={ct("git.conflictDialog.title")}
        style={{ width: "min(760px, 96vw)", maxHeight: "88vh", display: "flex", flexDirection: "column", background: "var(--bg-panel, var(--bg))", border: "1px solid var(--border)", borderRadius: 10, boxShadow: "0 12px 40px rgba(0,0,0,0.35)", padding: 12, gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <span style={{ fontWeight: 700, fontSize: 13, color: "var(--git-conflict, #ad0707)", flexShrink: 0 }}>⚠ {ct("git.conflictDialog.title")}</span>
          <span title={p.filePath} style={{ fontFamily: "var(--font-mono, monospace)", fontSize: 11, color: "var(--text-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1, minWidth: 0 }}>{p.rel}</span>
          <button type="button" disabled={busy} onClick={p.onClose} style={btn()} title={ct("git.conflictDialog.close")}>✕</button>
        </div>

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
      </div>
    </div>
  );
}
