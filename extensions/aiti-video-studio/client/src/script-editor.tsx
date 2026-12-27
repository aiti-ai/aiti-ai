/** script-editor — CodeMirror 6 JS editor for a project-local scripts/*.mjs file. */
import { useEffect, useRef, useState } from "react";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { basicSetup } from "codemirror";
import { javascript } from "@codemirror/lang-javascript";
import { apiUrl } from "./host-shim";
import { uiPrompt } from "@aiti-ai/ext-shared/ui-dialogs";

interface Props {
  projectId: string;
  path: string;
  onClose: () => void;
  onSaved?: () => void;
}

const API = "/api/extensions/aiti-video-studio";

export function ScriptEditor({ projectId, path, onClose, onSaved }: Props) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const [text, setText] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [patch, setPatch] = useState("");
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const textRef = useRef("");
  textRef.current = text;

  const load = async () => {
    setLoading(true); setMsg(null);
    try {
      const r = await fetch(apiUrl(`${API}/projects/script?project=${encodeURIComponent(projectId)}&path=${encodeURIComponent(path)}`), { cache: "no-store" }); // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths // url-path-ok: project-relative asset/script path resolved inside the project dir
      const d = await r.json();
      if (!d?.ok) throw new Error(d?.error || `HTTP ${r.status}`);
      setText(String(d.content ?? ""));
    } catch (e) { setMsg({ kind: "error", text: String((e as Error).message || e) }); }
    setLoading(false);
  };

  useEffect(() => { void load(); }, [projectId, path]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || loading) return;
    const view = new EditorView({
      state: EditorState.create({
        doc: textRef.current,
        extensions: [
          basicSetup,
          javascript({ typescript: false }),
          keymap.of([{ key: "Mod-s", run: () => { void save(); return true; } }]),
          EditorView.updateListener.of((u) => { if (u.docChanged) setText(u.state.doc.toString()); }),
          EditorView.theme({
            "&": { height: "100%", fontSize: "12px", background: "transparent", color: "var(--text)" },
            ".cm-scroller": { fontFamily: "ui-monospace,SFMono-Regular,Menlo,monospace", lineHeight: "1.5" },
            ".cm-gutters": { background: "transparent", color: "var(--text-muted)", borderRight: "1px solid var(--border)" },
            ".cm-content": { padding: "8px 0" },
          }),
        ],
      }),
      parent: host,
    });
    viewRef.current = view;
    return () => { view.destroy(); viewRef.current = null; };
  }, [loading]);

  const askAI = async () => {
    const instruction = await uiPrompt({ message: "AI 修改要求（会生成 unified diff，确认后才写入）", value: "修复这个 Playwright 脚本的错误" });
    if (!instruction) return;
    setAiBusy(true); setMsg(null);
    try {
      const r = await fetch(apiUrl(`${API}/projects/script/patch`), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ project: projectId, path, instruction, apply: false }),
      });
      const d = await r.json();
      if (!d?.ok) throw new Error(d?.error || `HTTP ${r.status}`);
      setPatch(String(d.patch || ""));
      setMsg({ kind: "ok", text: "AI diff 已生成；确认后点「应用 diff」；不会自动写入" });
    } catch (e) { setMsg({ kind: "error", text: String((e as Error).message || e) }); }
    setAiBusy(false);
  };

  const applyAI = async () => {
    if (!patch) return;
    setAiBusy(true); setMsg(null);
    try {
      const r = await fetch(apiUrl(`${API}/projects/script/patch`), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ project: projectId, path, patch, apply: true }),
      });
      const d = await r.json();
      if (!d?.ok) throw new Error(d?.error || `HTTP ${r.status}`);
      setPatch("");
      setMsg({ kind: "ok", text: "diff 已应用；脚本信任已失效，请重新授权" });
      onSaved?.();
      await load();
    } catch (e) { setMsg({ kind: "error", text: String((e as Error).message || e) }); }
    setAiBusy(false);
  };

  const save = async () => {
    if (saving) return;
    setSaving(true); setMsg(null);
    try {
      const r = await fetch(apiUrl(`${API}/projects/script`), {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ project: projectId, path, content: textRef.current }),
      });
      const d = await r.json();
      if (!d?.ok) throw new Error(d?.error || `HTTP ${r.status}`);
      setMsg({ kind: "ok", text: `已保存 ${d.bytes ?? 0} bytes；脚本信任已失效，需重新授权` });
      onSaved?.();
    } catch (e) { setMsg({ kind: "error", text: String((e as Error).message || e) }); }
    setSaving(false);
  };

  const btn: Record<string, string | number> = { padding: "4px 10px", borderRadius: 7, border: "1px solid var(--border)", background: "var(--bg)", color: "var(--text)", cursor: "pointer", fontSize: 11.5 };
  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 1000, background: "rgba(0,0,0,.45)", display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div style={{ width: "min(980px,94vw)", height: "min(720px,88vh)", display: "flex", flexDirection: "column", background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 12, overflow: "hidden", boxShadow: "0 20px 70px rgba(0,0,0,.45)" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", borderBottom: "1px solid var(--border)" }}>
          <strong style={{ fontSize: 12 }}>编辑脚本</strong>
          <span style={{ fontSize: 10.5, color: "var(--text-muted)", fontFamily: "ui-monospace,monospace" }}>{path}</span>
          <div style={{ flex: 1 }} />
          <button type="button" style={btn} onClick={() => void askAI()} disabled={aiBusy || saving}>{aiBusy ? "AI…" : "AI 修改"}</button>
          <button type="button" style={btn} onClick={() => void save()} disabled={saving || !!patch}>{saving ? "保存中…" : "保存"}</button>
          <button type="button" style={btn} onClick={onClose}>关闭</button>
        </div>
        {msg && <div style={{ padding: "5px 12px", fontSize: 11, color: msg.kind === "error" ? "#dc2626" : "#16a34a" }}>{msg.text}</div>}
        {patch && (
          <div style={{ borderBottom: "1px solid var(--border)", background: "rgba(99,102,241,.04)" }}>
            <pre style={{ margin: 0, padding: "8px 12px", maxHeight: 180, overflow: "auto", fontSize: 11, lineHeight: 1.45, fontFamily: "ui-monospace,SFMono-Regular,Menlo,monospace" }}>
              {patch.split("\n").map((line, i) => <div key={i} style={{ color: line.startsWith("+") && !line.startsWith("+++") ? "#16a34a" : line.startsWith("-") && !line.startsWith("---") ? "#dc2626" : "var(--text-muted)", whiteSpace: "pre-wrap" }}>{line || " "}</div>)}
            </pre>
            <div style={{ display: "flex", gap: 6, padding: "0 12px 8px" }}>
              <button type="button" style={btn} onClick={() => void applyAI()} disabled={aiBusy}>应用 diff</button>
              <button type="button" style={btn} onClick={() => setPatch("")}>取消</button>
            </div>
          </div>
        )}
        {loading ? <div style={{ padding: 20, fontSize: 12, color: "var(--text-muted)" }}>加载中…</div> : <div ref={hostRef} style={{ flex: 1, minHeight: 0, overflow: "hidden" }} />}
      </div>
    </div>
  );
}
