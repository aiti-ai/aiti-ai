/**
 * step-inspector — structured editor for one scene step.
 *
 * Edits the parsed scene in place through `onChange(mutator)`; the parent owns
 * history/serialization. Only known keys are touched so author-specific fields and
 * future schema additions survive round trips.
 */
import { useEffect, useRef, useState } from "react";
import {
  ACTIONS, ACTION_MAP, BLOCK_MAP, BLOCKS, FX_TYPES, OVERLAY_TYPES, STEP_TEMPLATES, ZONES,
  ANNOTATE_LEVELS, defaultAnnotate, defaultFx, defaultOverlay, defaultsForAction, estimateNarrationSec,
} from "./scene-ops";
import { apiUrl, extSvc } from "./host-shim";
import { ScriptEditor } from "./script-editor";
import { AssertsEditor } from "./setup-editor";
import { GatesEditor } from "./gates-editor";
import { languageLabel, normalizeLanguage } from "../../shared/languages";
import { translateUiText } from "./ui-i18n";
import { uiConfirm, uiAlert } from "@aiti-ai/ext-shared/ui-dialogs";

const API = "/api/extensions/aiti-video-studio";

function AssetPreview({ projectId, src, kind }: { projectId: string; src: string; kind: string }) {
  if (!src || /^https?:\/\//i.test(src) === false && !src.startsWith("assets/")) return null;
  const local = src.startsWith("assets/");
  const url = local ? apiUrl(`${API}/projects/asset?project=${encodeURIComponent(projectId)}&path=${encodeURIComponent(src)}`) : src; // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths // url-path-ok: project-relative asset/script path resolved inside the project dir
  const box: React.CSSProperties = { maxWidth: "100%", maxHeight: 150, borderRadius: 4, border: "1px solid var(--border)", background: "#000" };
  if (kind === "audio") return <audio controls src={url} style={{ width: "100%", maxHeight: 40 }} />;
  if (kind === "video") return <video controls muted playsInline src={url} style={box} />;
  return <img src={url} alt="" style={{ ...box, objectFit: "contain" }} />;
}

function GenCandidates({ projectId, genId, step, scene, onPatch }: { projectId: string; genId: string; step: Record<string, any>; scene: Record<string, any>; onPatch: (patch: Record<string, any>) => void }) {
  const [meta, setMeta] = useState<any>(null);
  const [status, setStatus] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<any>(null);
  const [concurrency, setConcurrency] = useState(1);
  const [sheet, setSheet] = useState("");
  const [error, setError] = useState("");
  const subRef = useRef<{ off?: () => void }>({});
  const load = async () => {
    if (!projectId || !genId) return;
    try {
      const r = await fetch(apiUrl(`${API}/gen/candidates?project=${encodeURIComponent(projectId)}&id=${encodeURIComponent(genId)}`), { cache: "no-store" }); // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths
      const d = await r.json();
      if (!d?.ok) throw new Error(d?.error || `HTTP ${r.status}`);
      setMeta(d.meta || null);
      setStatus(d.status || null);
      setError("");
    } catch (e) { setError(String((e as Error).message || e)); }
  };
  useEffect(() => { void load(); }, [projectId, genId]);
  // Generation progress arrives on the job topic (event-driven; no polling).
  useEffect(() => {
    const svc = extSvc<((h: (f: any) => void, types: string[]) => { off: () => void }) | undefined>("aiti-event-bus.subscribe-topics");
    if (!svc || !genId) return;
    const h = (f: any) => {
      if (!f || f.kind !== "job" || !f.gen) return;
      if (String(f.gen.id || "") !== genId) return;
      setProgress(f.gen);
      if (f.gen.state === "done" || f.gen.state === "error" || f.gen.state === "blocked") { setBusy(false); void load(); }
    };
    const sub = svc(h, ["aiti-video-studio:jobs"]);
    if (sub?.off) subRef.current.off = sub.off;
    return () => { try { subRef.current.off?.(); } catch { /* ignore */ } };
  }, [genId]);
  const post = async (path: string, body: Record<string, unknown> = {}) => {
    const r = await fetch(apiUrl(`${API}/${path}`), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: projectId, id: genId, ...body }) });
    const d = await r.json().catch(() => ({}));
    if (!d?.ok) throw new Error(d?.error || `HTTP ${r.status}`);
    return d;
  };
  const generate = async () => {
    setBusy(true);
    setProgress({ state: "running", id: genId, action: step.action });
    try {
      await post("gen/run", concurrency > 1 ? { concurrency } : {});
      await load();
    } catch (e) { setError(String((e as Error).message || e)); }
    setBusy(false);
  };
  const cancel = async () => {
    try { await post("gen/cancel"); } catch (e) { setError(String((e as Error).message || e)); }
  };
  const pick = async (candidate: string) => {
    setBusy(true);
    try {
      const d = await post("gen/pick", { candidate });
      onPatch({ pick: candidate });
      setMeta((m: any) => m ? { ...m, pick: candidate } : m);
      setError(d?.warnings?.length ? String(d.warnings.join("; ")) : "");
      await load();
    } catch (e) { setError(String((e as Error).message || e)); }
    setBusy(false);
  };
  const refreshVideo = async () => {
    setBusy(true);
    try {
      const d = await post("gen/video/status");
      setMeta(d.meta || null);
      await load();
      setError("");
    } catch (e) { setError(String((e as Error).message || e)); }
    setBusy(false);
  };
  const contactSheet = async () => {
    setBusy(true);
    try {
      const d = await post("gen/contact-sheet");
      if (d?.file) {
        setSheet(apiUrl(`${API}/projects/asset?project=${encodeURIComponent(projectId)}&path=${encodeURIComponent(d.file)}&t=${Date.now()}`)); // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths // url-path-ok: project-relative asset/script path resolved inside the project dir
        setError("");
      }
    } catch (e) { setError(String((e as Error).message || e)); }
    setBusy(false);
  };
  const candidates: string[] = Array.isArray(meta?.candidates) ? meta.candidates : [];
  const assetUrl = (p: string) => /^https?:\/\//i.test(p) ? p : apiUrl(`${API}/projects/asset?project=${encodeURIComponent(projectId)}&path=${encodeURIComponent(p)}`); // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths // url-path-ok: project-relative asset/script path resolved inside the project dir
  const upstreams = (Array.isArray(scene?.steps) ? scene.steps : [])
    .filter((st: any) => st && st.id && (st.action === "ai-gen-image" || st.action === "ai-gen-video") && String(st.id) !== genId)
    .map((st: any) => String(st.id));
  const refs: Array<Record<string, any>> = Array.isArray(step.refs) ? step.refs : [];
  const setRefs = (next: Array<Record<string, any>>) => onPatch({ refs: next.length ? next : undefined });
  const stateBadge = (() => {
    if (progress?.state === "running") return { color: "#0ea5e9", text: translateUiText("生成中…") };
    if (progress?.state === "error") return { color: "#dc2626", text: translateUiText("生成失败") };
    if (progress?.state === "blocked") return { color: "#d97706", text: translateUiText("上游失败，已阻断") };
    if (status?.videoTask) return { color: /SUCCESS/i.test(status.videoTask.status) ? "#16a34a" : "#d97706", text: `task ${status.videoTask.status}` };
    if (status?.hasCandidates) return { color: "#16a34a", text: translateUiText("就绪") };
    return { color: "#9ca3af", text: translateUiText("未生成") };
  })();
  return (
    <div data-vs-gen style={{ ...section, borderColor: "rgba(14,165,233,.35)", background: "rgba(14,165,233,.04)" }}>
      <div style={row}>
        <strong style={{ fontSize: 11.5 }}>{translateUiText("生成候选")}</strong>
        <span data-vs-gen-badge style={chip(stateBadge.color)}>{stateBadge.text}</span>
        {status?.provider && <span style={{ ...muted, fontSize: 10.5 }}>{status.provider}{status.mock ? " · mock" : ""}</span>}
        {status?.hasCandidates && <span style={{ ...muted, fontSize: 10.5 }}>{status.candidateCount} {translateUiText("个候选")}</span>}
        {status?.lastRunMs > 0 && <span style={{ ...muted, fontSize: 10.5 }} data-vs-gen-timing>{(status.lastRunMs / 1000).toFixed(1)}s</span>}
        {status?.stale && <span data-vs-gen-stale style={chip("#d97706")}>{translateUiText("提示词已改")}</span>}
        {status?.refsStale && <span data-vs-gen-refs-stale style={chip("#d97706")}>{translateUiText("上游已变")}</span>}
        <div style={{ flex: 1 }} />
        <button type="button" data-vs-gen-run style={primaryBtn} disabled={busy || !projectId || !genId} onClick={() => void generate()}>{busy ? translateUiText("处理中…") : translateUiText("生成")}</button>
        {busy && <button type="button" data-vs-gen-cancel style={smallBtn} onClick={() => void cancel()}>{translateUiText("取消")}</button>}
      </div>
      <div style={row}>
        <label style={{ ...muted, fontSize: 10.5, display: "flex", gap: 4, alignItems: "center" }}>
          {translateUiText("并发")}
          <select value={concurrency} onChange={(e) => setConcurrency(Number((e.target as HTMLSelectElement).value) || 1)} style={{ ...smallBtn, padding: "2px 4px" }}>
            {[1, 2, 3, 4].map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
        <span style={{ ...muted, fontSize: 10.2 }}>{translateUiText("并发仅用于无依赖的生成步骤（>1 会成倍消耗额度）")}</span>
        <div style={{ flex: 1 }} />
        {candidates.length > 1 && <button type="button" data-vs-gen-contact style={smallBtn} disabled={busy} onClick={() => void contactSheet()}>{translateUiText("对比图")}</button>}
        {step.pick && <span style={{ ...muted, fontSize: 10.5 }}>pick: {String(step.pick)}</span>}
      </div>
      {progress && (progress.state === "running" || progress.error) && (
        <div data-vs-gen-progress style={{ fontSize: 10.5, color: progress.error ? "#dc2626" : "var(--text-muted)" }}>
          {progress.state === "running" ? `${translateUiText("生成中")}${progress.level !== undefined ? ` · L${progress.level}` : ""}` : String(progress.error || "")}
        </div>
      )}
      {error && <div style={{ fontSize: 10.5, color: "#dc2626" }}>{error}</div>}
      {status?.refsStale && (
        <div style={{ fontSize: 10.5, color: "#b45309" }}>
          {translateUiText("上游参考已更换；录制可继续（不会自动重生成）")}：{status.refsChanged.map((r: any) => `${r.from}(${r.role})`).join(", ")}
        </div>
      )}
      {meta?.taskId && (
        <div style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 10.5 }}>
          <span>Video task {String(meta.taskId)} · {String(meta.status || "PROCESSING")}</span>
          <button type="button" style={smallBtn} disabled={busy} onClick={() => void refreshVideo()}>{busy ? translateUiText("处理中…") : translateUiText("刷新状态")}</button>
        </div>
      )}
      {sheet && (
        <a href={sheet} target="_blank" rel="noreferrer" data-vs-gen-sheet style={{ fontSize: 10.5 }}>
          <img src={sheet} alt="contact sheet" style={{ display: "block", maxWidth: "100%", borderRadius: 6, border: "1px solid var(--border)" }} />
        </a>
      )}
      {candidates.length > 0 && (
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {candidates.map((p, i) => {
            const key = `c${i + 1}`;
            const active = meta?.pick === key;
            return (
              <button key={p} type="button" title={`${key} · ${p}`} onClick={() => void pick(key)} disabled={busy}
                style={{ padding: 2, borderRadius: 6, border: active ? "2px solid #0ea5e9" : "1px solid var(--border)", background: "var(--bg)", cursor: "pointer" }}>
                {/\.mp4(\?|$)/i.test(p)
                  ? <video src={assetUrl(p)} muted playsInline style={{ display: "block", width: 92, height: 54, objectFit: "cover", borderRadius: 4 }} />
                  : <img src={assetUrl(p)} alt={key} style={{ display: "block", width: 92, height: 54, objectFit: "cover", borderRadius: 4 }} />}
                <span style={{ fontSize: 10 }}>{key}</span>
              </button>
            );
          })}
        </div>
      )}
      <div data-vs-gen-refs style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <div style={{ ...muted, fontSize: 10.5 }}>{translateUiText("参考图（refs）：生成前先材料化上游，按角色传给 provider")}</div>
        {refs.map((ref, i) => (
          <div key={`${ref.from}-${i}`} style={{ ...row, fontSize: 10.5 }}>
            <code style={{ fontSize: 10.5 }}>{String(ref.from || "")}</code>
            <select value={String(ref.role || "reference")} onChange={(e) => {
              const next = refs.slice();
              next[i] = { ...next[i], role: (e.target as HTMLSelectElement).value };
              setRefs(next);
            }} style={{ ...smallBtn, padding: "2px 4px" }}>
              {["reference", "first-frame", "mask"].map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
            <button type="button" style={smallBtn} onClick={() => setRefs(refs.filter((_x, j) => j !== i))}>×</button>
          </div>
        ))}
        {upstreams.length > 0 && (
          <select value="" onChange={(e) => {
            const from = (e.target as HTMLSelectElement).value;
            if (!from) return;
            setRefs([...refs.filter((r) => String(r.from) !== from), { from, role: "reference" }]);
          }} style={{ ...smallBtn, padding: "2px 4px", maxWidth: 240 }}>
            <option value="">{translateUiText("+ 添加上游步骤")}</option>
            {upstreams.filter((id) => !refs.some((r) => String(r.from) === id)).map((id) => <option key={id} value={id}>{id}</option>)}
          </select>
        )}
      </div>
    </div>
  );
}

interface ScriptFile { path: string; size: number; mtimeMs: number; sha256: string }
interface ScriptTrust { enabled: boolean; hash: string | null; trustedAt: number | null; currentHash: string; trusted: boolean; changed: boolean }

function ScriptArgsEditor({ value, onChange }: { value: unknown; onChange: (v: Record<string, unknown>) => void }) {
  const [text, setText] = useState(() => JSON.stringify(value || {}, null, 2));
  const [error, setError] = useState("");
  const key = JSON.stringify(value || {});
  useEffect(() => { setText(JSON.stringify(value || {}, null, 2)); setError(""); }, [key]);
  const apply = () => {
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) { setError("args 必须是 JSON 对象"); return; }
      onChange(parsed);
      setError("");
    } catch (e) { setError(String((e as Error).message)); }
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <textarea style={{ ...input, height: 82, resize: "vertical", fontFamily: "ui-monospace,monospace", fontSize: 11 }}
        value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} placeholder={'{ "email": "{{vars.email}}" }'} />
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <button type="button" style={smallBtn} onClick={apply}>应用 args</button>
        {error && <span style={{ fontSize: 10.5, color: "#dc2626", flex: 1 }}>{error}</span>}
      </div>
    </div>
  );
}

interface Props {
  projectId: string;
  compact?: boolean;
  language: string;
  scene: Record<string, any>;
  index: number | null;
  onChange: (mutator: (scene: Record<string, any>) => void) => void;
  onSelect: (index: number) => void;
  onInsertAfter: (action: string) => void;
  onTemplateAfter: (templateId: string) => void;
  onDelete: () => void;
  onDuplicate: () => void;
  onMove: (dir: -1 | 1) => void;
  onDryrunTo: (index: number) => void;
  /** Layer-2 "@ AI" bar for this step (rendered by the parent; scoped to `index`). */
  askNode?: any;
}

const input: Record<string, string | number> = {
  padding: "4px 7px", borderRadius: 7, border: "1px solid var(--border)", background: "var(--bg)",
  color: "var(--text)", fontSize: 12, minWidth: 0, width: "100%", boxSizing: "border-box",
};
const row: Record<string, string | number> = { display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" };
const label: Record<string, string | number> = { display: "flex", flexDirection: "column", gap: 3, fontSize: 11, color: "var(--text-muted)", minWidth: 0 };
const muted: Record<string, string> = { color: "var(--text-muted)" };
const smallBtn: Record<string, string | number> = {
  padding: "3px 8px", borderRadius: 7, border: "1px solid var(--border)", background: "var(--bg)",
  color: "var(--text)", cursor: "pointer", fontSize: 11, lineHeight: 1.35,
};
const primaryBtn: Record<string, string | number> = { ...smallBtn, border: "none", background: "var(--primary,#4f46e5)", color: "#fff" };
const section: Record<string, string | number> = { border: "1px solid var(--border)", borderRadius: 10, padding: 9, display: "flex", flexDirection: "column", gap: 7 };
const chip = (color: string) => ({ padding: "1px 7px", borderRadius: "99px", fontSize: 10.5, background: `${color}22`, color, whiteSpace: "nowrap" as const });

function Field({ title, children, hint }: { title: string; children: any; hint?: string }) {
  return (
    <label style={label}>
      <span>{translateUiText(title)}{hint ? <span style={{ opacity: 0.7 }}> · {translateUiText(hint)}</span> : null}</span>
      {children}
    </label>
  );
}

function selectorHint(sel: string): { color: string; text: string } {
  const s = String(sel || "").trim();
  if (!s) return { color: "#9ca3af", text: "未填写" };
  if (/\[data-|data-testid|^text=|\[role=|^#|^aria\//.test(s)) return { color: "#16a34a", text: "稳健" }; // cjk-ok: Chinese UI label
  if (/nth-child|nth-of-type|>.*>/.test(s)) return { color: "#d97706", text: "较脆弱，建议 data-*/role/text" };
  return { color: "#0d9488", text: "一般" };
}

/** Convert a comma-separated input into an array (numbers when all numeric). */
function parseList(v: string): Array<string | number> {
  const parts = v.split(",").map((s) => s.trim()).filter(Boolean);
  return parts.every((p) => Number.isFinite(Number(p))) ? parts.map(Number) : parts;
}

function PropsEditor({ block, props, onChange }: { block: string; props: Record<string, any>; onChange: (next: Record<string, any>) => void }) {
  const spec = BLOCK_MAP[block];
  const keys = Object.keys(props || {});
  if (!keys.length) return <div style={{ fontSize: 11, color: "var(--text-muted)" }}>该卡无 props。</div>;
  return (
    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
      {keys.map((k) => {
        const v = props[k];
        if (Array.isArray(v)) {
          return (
            <Field key={k} title={k} hint="逗号分隔">
              <input style={input} value={v.join(", ")} onChange={(e) => onChange({ ...props, [k]: parseList(e.target.value) })} />
            </Field>
          );
        }
        if (typeof v === "number") {
          return (
            <Field key={k} title={k}>
              <input type="number" style={input} value={v} onChange={(e) => onChange({ ...props, [k]: Number(e.target.value) })} />
            </Field>
          );
        }
        return (
          <Field key={k} title={k}>
            <input style={input} value={String(v ?? "")} onChange={(e) => onChange({ ...props, [k]: e.target.value })} />
          </Field>
        );
      })}
      {spec ? <div style={{ gridColumn: "1 / -1", fontSize: 10.5, color: "var(--text-muted)" }}>{spec.desc}</div> : null}
    </div>
  );
}

function OverlayEditor({ overlay, onChange }: { overlay: Record<string, any> | undefined; onChange: (next: Record<string, any> | null) => void }) {
  if (!overlay) {
    return (
      <div style={row}>
        <span style={{ fontSize: 11, color: "var(--text-muted)" }}>无覆盖层</span>
        <select style={{ ...input, width: 160 }} value="" onChange={(e) => { if (e.target.value) onChange(defaultOverlay(e.target.value)); }}>
          <option value="">＋ 添加覆盖层…</option>
          {OVERLAY_TYPES.map((t) => <option key={t.id} value={t.id}>{t.label} — {t.desc}</option>)}
        </select>
      </div>
    );
  }
  const set = (patch: Record<string, any>) => onChange({ ...overlay, ...patch });
  const type = String(overlay.type || "callout");
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
      <div style={row}>
        <select style={{ ...input, width: 150 }} value={type} onChange={(e) => onChange({ ...defaultOverlay(e.target.value), placement: overlay.placement, motion: overlay.motion, ms: overlay.ms })}>
          {OVERLAY_TYPES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
        </select>
        <span style={chip("#0891b2")}>{type}</span>
        <div style={{ flex: 1 }} />
        <button type="button" style={{ ...smallBtn, color: "#dc2626" }} onClick={() => onChange(null)}>移除覆盖层</button>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
        {type === "headline-card" && (
          <>
            <Field title="标题 title"><input style={input} value={String(overlay.title || "")} onChange={(e) => set({ title: e.target.value })} /></Field>
            <Field title="眉题 kicker"><input style={input} value={String(overlay.kicker || "")} onChange={(e) => set({ kicker: e.target.value })} /></Field>
            <div style={{ gridColumn: "1 / -1" }}>
              <Field title="正文 body"><textarea style={{ ...input, height: 44, resize: "vertical" }} value={String(overlay.body || "")} onChange={(e) => set({ body: e.target.value })} /></Field>
            </div>
          </>
        )}
        {(type === "lower-third" || type === "callout" || type === "badge") && (
          <div style={{ gridColumn: "1 / -1" }}>
            <Field title="文案 text"><input style={input} value={String(overlay.text || "")} onChange={(e) => set({ text: e.target.value })} /></Field>
          </div>
        )}
        {type === "badge" && (
          <Field title="颜色 color"><input type="color" style={{ ...input, padding: 2, height: 26 }} value={String(overlay.color || "#ef4444")} onChange={(e) => set({ color: e.target.value })} /></Field>
        )}
        {type === "arrow" && (
          <>
            <Field title="方向 direction">
              <select style={input} value={String(overlay.direction || "down")} onChange={(e) => set({ direction: e.target.value })}>
                {["down", "up", "left", "right", "down-left", "down-right", "up-left", "up-right"].map((d) => <option key={d}>{d}</option>)}
              </select>
            </Field>
            <Field title="标签 label"><input style={input} value={String(overlay.label || "")} onChange={(e) => set({ label: e.target.value })} /></Field>
            <Field title="颜色"><input type="color" style={{ ...input, padding: 2, height: 26 }} value={String(overlay.color || "#ef4444")} onChange={(e) => set({ color: e.target.value })} /></Field>
            <Field title="大小 size"><input type="number" style={input} value={Number(overlay.size) || 56} onChange={(e) => set({ size: Number(e.target.value) })} /></Field>
          </>
        )}
        {type === "image-card" && (
          <>
            <div style={{ gridColumn: "1 / -1" }}>
              <Field title="图片 src" hint="http(s) / data:"><input style={input} value={String(overlay.src || "")} onChange={(e) => set({ src: e.target.value })} /></Field>
            </div>
            <Field title="标题"><input style={input} value={String(overlay.title || "")} onChange={(e) => set({ title: e.target.value })} /></Field>
            <Field title="说明"><input style={input} value={String(overlay.body || "")} onChange={(e) => set({ body: e.target.value })} /></Field>
          </>
        )}
        {type === "block" && (
          <>
            <div style={{ gridColumn: "1 / -1" }}>
              <div style={{ ...row, marginBottom: 4 }}><span style={{ fontSize: 11, color: "var(--text-muted)" }}>卡片库（13）</span></div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(3,minmax(0,1fr))", gap: 4, maxHeight: 128, overflowY: "auto" }}>
                {BLOCKS.map((b) => {
                  const active = overlay.block === b.id;
                  return (
                    <button key={b.id} type="button" title={b.desc}
                      style={{ ...smallBtn, textAlign: "left", border: active ? "1px solid rgba(99,102,241,.6)" : "1px solid var(--border)", background: active ? "rgba(99,102,241,.12)" : "var(--bg)" }}
                      onClick={() => onChange({ ...overlay, block: b.id, props: { ...b.props } })}>
                      <div style={{ fontSize: 11, fontWeight: active ? 600 : 400 }}>{b.name}</div>
                      <div style={{ fontSize: 9.5, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{b.desc}</div>
                    </button>
                  );
                })}
              </div>
            </div>
            {overlay.block === "custom" && (
              <div style={{ gridColumn: "1 / -1" }}>
                <Field title="本地 HTML 路径 src" hint="工程内相对路径，脚本不执行">
                  <input style={input} placeholder="blocks/my-card.html" value={String(overlay.src || "")} onChange={(e) => set({ src: e.target.value })} />
                </Field>
              </div>
            )}
            <div style={{ gridColumn: "1 / -1" }}>
              <PropsEditor block={String(overlay.block || "x-post")} props={overlay.props || {}} onChange={(props) => set({ props })} />
            </div>
          </>
        )}
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1.4fr) repeat(3,minmax(0,0.8fr))", gap: 6 }}>
        <Field title="落点 placement">
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 2 }}>
            {ZONES.map((z) => (
              <button key={z.id} type="button" title={z.label}
                onClick={() => set({ placement: z.id })}
                style={{ ...smallBtn, padding: "2px 4px", fontSize: 10, background: overlay.placement === z.id ? "rgba(99,102,241,.16)" : "var(--bg)", borderColor: overlay.placement === z.id ? "rgba(99,102,241,.55)" : "var(--border)" }}>
                {z.label}
              </button>
            ))}
          </div>
        </Field>
        <Field title="动效 motion">
          <select style={input} value={String(overlay.motion || "fade-in")} onChange={(e) => set({ motion: e.target.value })}>
            <option value="none">none</option><option value="fade-in">fade-in</option><option value="slide-in">slide-in</option>
          </select>
        </Field>
        <Field title="最短停留 ms"><input type="number" style={input} value={Number(overlay.ms) || 1600} onChange={(e) => set({ ms: Number(e.target.value) })} /></Field>
        {(type === "block" || type === "image-card") && (
          <>
            <Field title="复杂 overlay 快照">
              <label style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 11 }}>
                <input type="checkbox" checked={overlay.animate === true} onChange={(e) => set({ animate: e.target.checked, ...(e.target.checked ? { animationMs: Number(overlay.animationMs) || 900, animationFps: Number(overlay.animationFps) || 10 } : {}) })} />
                录制动效（逐帧 → 透明 WebM）
              </label>
            </Field>
            {overlay.animate === true ? (
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
                <Field title="动画时长 ms"><input type="number" min={100} max={5000} style={input} value={Number(overlay.animationMs) || 900} onChange={(e) => set({ animationMs: Math.max(100, Math.min(5000, Number(e.target.value) || 900)) })} /></Field>
                <Field title="帧率 fps"><input type="number" min={2} max={20} style={input} value={Number(overlay.animationFps) || 10} onChange={(e) => set({ animationFps: Math.max(2, Math.min(20, Number(e.target.value) || 10)) })} /></Field>
              </div>
            ) : (
              <Field title="快照延迟 ms"><input type="number" min={0} max={5000} style={input} value={Number(overlay.snapshotDelayMs ?? 220)} onChange={(e) => set({ snapshotDelayMs: Math.max(0, Math.min(5000, Number(e.target.value) || 0)) })} /></Field>
            )}
          </>
        )}
        <Field title="主题 theme">
          <select style={input} value={String(overlay.theme || "auto")} onChange={(e) => set({ theme: e.target.value })}>
            <option value="auto">auto</option><option value="dark">dark</option><option value="light">light</option>
          </select>
        </Field>
      </div>
    </div>
  );
}

function FxEditor({ fx, onChange }: { fx: any[] | undefined; onChange: (next: any[] | null) => void }) {
  const list = Array.isArray(fx) ? fx : [];
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
      {list.map((f, i) => {
        const set = (patch: Record<string, any>) => onChange(list.map((x, j) => (j === i ? { ...x, ...patch } : x)));
        return (
          <div key={i} style={{ ...row, border: "1px solid var(--border)", borderRadius: 8, padding: 5 }}>
            <select style={{ ...input, width: 100 }} value={String(f.type || "spotlight")}
              onChange={(e) => onChange(list.map((x, j) => (j === i ? defaultFx(e.target.value) : x)))}>
              {FX_TYPES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
            </select>
            {f.type !== "confetti" && (
              <input style={{ ...input, flex: 1, minWidth: 80 }} placeholder="selector" value={String(f.selector || "")} onChange={(e) => set({ selector: e.target.value })} />
            )}
            {f.type === "confetti" ? (
              <>
                <select style={{ ...input, width: 72 }} value={String(f.spread || "burst")} onChange={(e) => set({ spread: e.target.value })}>
                  <option value="burst">burst</option><option value="rain">rain</option>
                </select>
                <input style={{ ...input, width: 64 }} placeholder="🎉,✨" value={Array.isArray(f.emoji) ? f.emoji.join(",") : String(f.emoji || "🎉")}
                  onChange={(e) => set({ emoji: parseList(e.target.value).map(String) })} />
              </>
            ) : (
              <>
                {f.type === "spotlight" && <input type="number" step="0.05" min="0" max="0.95" style={{ ...input, width: 62 }} title="dim" value={Number(f.dim ?? 0.55)} onChange={(e) => set({ dim: Number(e.target.value) })} />}
                {(f.type === "dim-around") && <input type="number" step="0.05" min="0" max="0.95" style={{ ...input, width: 62 }} title="dim" value={Number(f.dim ?? 0.75)} onChange={(e) => set({ dim: Number(e.target.value) })} />}
                {f.type === "focus-ring" && <input type="color" style={{ ...input, width: 30, padding: 1, height: 24 }} value={String(f.color || "#f59e0b")} onChange={(e) => set({ color: e.target.value })} />}
              </>
            )}
            <input type="number" min={100} max={60000} style={{ ...input, width: 64 }} title="ms" value={Number(f.ms) || ""} onChange={(e) => set({ ms: Number(e.target.value) })} />
            <button type="button" style={{ ...smallBtn, color: "#dc2626" }} onClick={() => onChange(list.filter((_, j) => j !== i))}>✕</button>
          </div>
        );
      })}
      <select style={{ ...input, width: 160 }} value="" onChange={(e) => { if (e.target.value) onChange([...list, defaultFx(e.target.value)]); }}>
        <option value="">＋ 添加特效…</option>
        {FX_TYPES.map((t) => <option key={t.id} value={t.id}>{t.label} — {t.desc}</option>)}
      </select>
    </div>
  );
}

function AnnotateEditor({ annotate, onChange }: { annotate: Record<string, any> | undefined; onChange: (next: Record<string, any> | null) => void }) {
  if (!annotate || typeof annotate !== "object" || Array.isArray(annotate)) {
    return (
      <button type="button" style={smallBtn} onClick={() => onChange(defaultAnnotate())}>
        {translateUiText("＋ 添加打标层…")}
      </button>
    );
  }
  const marks: any[] = Array.isArray(annotate.marks) ? annotate.marks : [];
  const set = (patch: Record<string, any>) => onChange({ ...annotate, ...patch });
  const setMark = (i: number, patch: Record<string, any>) => set({ marks: marks.map((m, j) => (j === i ? { ...m, ...patch } : m)) });
  const delMark = (i: number) => set({ marks: marks.filter((_, j) => j !== i) });
  const addMark = () => set({ marks: [...marks, { selector: "", label: "", level: "info", pad: 6 }] });
  const modeOf = (m: any) => (m.selector !== undefined ? "selector" : m.rect ? "rect" : m.at ? "at" : "selector");
  const setMode = (i: number, mode: string) => {
    const m = marks[i] || {};
    const base = { n: m.n, label: m.label, level: m.level, color: m.color, pad: m.pad };
    const next = mode === "selector"
      ? { ...base, selector: typeof m.selector === "string" ? m.selector : "" }
      : mode === "rect"
        ? { ...base, rect: m.rect && typeof m.rect === "object" ? m.rect : { x: 0, y: 0, width: 200, height: 100 } }
        : { ...base, at: m.at && typeof m.at === "object" ? m.at : { x: 0.5, y: 0.5 } };
    set({ marks: marks.map((x, j) => (j === i ? next : x)) });
  };
  const legend = annotate.legend === false ? null : annotate.legend && typeof annotate.legend === "object" ? annotate.legend : {};
  const summary = annotate.summary && typeof annotate.summary === "object" ? annotate.summary : null;
  const summaryItems: any[] = Array.isArray(summary?.items) ? summary.items : [];
  const style = annotate.style && typeof annotate.style === "object" ? annotate.style : {};
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {marks.map((m, i) => {
        const mode = modeOf(m);
        return (
          <div key={i} style={{ ...row, border: "1px solid var(--border)", borderRadius: 8, padding: 5, flexWrap: "wrap" }}>
            <span style={{ ...chip("#6366f1"), minWidth: 20, justifyContent: "center" }}>{m.n ?? i + 1}</span>
            <select style={{ ...input, width: 92 }} value={mode} onChange={(e) => setMode(i, e.target.value)}>
              <option value="selector">{translateUiText("元素 selector")}</option>
              <option value="rect">{translateUiText("区域 rect")}</option>
              <option value="at">{translateUiText("点位 at")}</option>
            </select>
            {mode === "selector" && (
              <input style={{ ...input, flex: 1, minWidth: 110 }} placeholder="#save / .toolbar" value={String(m.selector || "")} onChange={(e) => setMark(i, { selector: e.target.value })} />
            )}
            {mode === "rect" && (
              <div style={{ display: "flex", gap: 3, flex: 1, minWidth: 150 }}>
                {(["x", "y", "width", "height"] as const).map((k) => (
                  <input key={k} type="number" title={k} style={{ ...input, width: 46 }} value={Number(m.rect?.[k]) || 0}
                    onChange={(e) => setMark(i, { rect: { ...(m.rect || {}), [k]: Number(e.target.value) } })} />
                ))}
              </div>
            )}
            {mode === "at" && (
              <div style={{ display: "flex", gap: 3, flex: 1, minWidth: 120 }}>
                {(["x", "y"] as const).map((k) => (
                  <input key={k} type="number" step="0.01" min="0" max="1" title={`${k} (0..1)`} style={{ ...input, width: 64 }} value={Number(m.at?.[k]) || 0}
                    onChange={(e) => setMark(i, { at: { ...(m.at || {}), [k]: Number(e.target.value) } })} />
                ))}
                <span style={{ fontSize: 10, color: "var(--text-muted)", alignSelf: "center" }}>0..1</span>
              </div>
            )}
            <button type="button" style={{ ...smallBtn, color: "#dc2626" }} onClick={() => delMark(i)}>✕</button>
            <div style={{ display: "flex", gap: 4, flex: "1 1 100%" }}>
              <input style={{ ...input, flex: 1, minWidth: 90 }} placeholder={translateUiText("标签 label")} value={String(m.label || "")} onChange={(e) => setMark(i, { label: e.target.value })} />
              <select style={{ ...input, width: 118 }} value={String(m.level || "info")} onChange={(e) => setMark(i, { level: e.target.value })}>
                {ANNOTATE_LEVELS.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
              </select>
              {mode !== "at" && (
                <input type="number" min={0} max={80} title="pad" style={{ ...input, width: 54 }} value={Number(m.pad ?? 6)} onChange={(e) => setMark(i, { pad: Number(e.target.value) })} />
              )}
            </div>
          </div>
        );
      })}
      <div style={{ display: "flex", gap: 4 }}>
        <button type="button" style={smallBtn} onClick={addMark}>{translateUiText("＋ 添加标记")}</button>
        <button type="button" style={smallBtn} onClick={() => onChange(null)}>{translateUiText("移除打标层")}</button>
      </div>
      <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
        <input style={{ ...input, flex: 1, minWidth: 120 }} placeholder={translateUiText("运行时变量 var:marks（可选）")} value={String(annotate.from || "")}
          onChange={(e) => (e.target.value ? set({ from: e.target.value }) : set({ from: undefined }))} />
        <input type="number" min={0} max={600000} title={translateUiText("持续 ms（可跨步骤）")} style={{ ...input, width: 90 }} value={Number(annotate.ms) || ""}
          onChange={(e) => (e.target.value ? set({ ms: Number(e.target.value) }) : set({ ms: undefined }))} />
        <select style={{ ...input, width: 112 }} title="surface" value={String(annotate.surface || "auto")}
          onChange={(e) => (e.target.value === "auto" ? set({ surface: undefined }) : set({ surface: e.target.value }))}>
          <option value="auto">auto</option>
          <option value="burn">burn (post)</option>
          <option value="widget">widget (live)</option>
        </select>
      </div>
      <div style={{ display: "flex", gap: 4, alignItems: "center", flexWrap: "wrap" }}>
        <label style={{ fontSize: 11 }}>
          <input type="checkbox" checked={legend !== null} onChange={(e) => set({ legend: e.target.checked ? { title: legend?.title || "" } : false })} /> {translateUiText("图例")}
        </label>
        {legend !== null && (
          <>
            <input style={{ ...input, flex: 1, minWidth: 80 }} placeholder={translateUiText("图例标题")} value={String(legend?.title || "")}
              onChange={(e) => set({ legend: { ...(legend || {}), title: e.target.value } })} />
            <select style={{ ...input, width: 92 }} value={String(legend?.placement || "top-right")} onChange={(e) => set({ legend: { ...(legend || {}), placement: e.target.value } })}>
              {ZONES.map((z) => <option key={z.id} value={z.id}>{z.label}</option>)}
            </select>
          </>
        )}
      </div>
      <div style={{ display: "flex", gap: 4, alignItems: "center", flexWrap: "wrap" }}>
        <label style={{ fontSize: 11 }}>
          <input type="checkbox" checked={!!summary} onChange={(e) => set({ summary: e.target.checked ? { title: "", items: [{ level: "info", text: "" }] } : undefined })} /> {translateUiText("结论卡")}
        </label>
        {summary && (
          <input style={{ ...input, flex: 1, minWidth: 80 }} placeholder={translateUiText("结论标题")} value={String(summary.title || "")}
            onChange={(e) => set({ summary: { ...summary, title: e.target.value } })} />
        )}
      </div>
      {summary && (
        <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
          {summaryItems.map((it, i) => (
            <div key={i} style={{ display: "flex", gap: 4 }}>
              <select style={{ ...input, width: 118 }} value={String(it.level || "info")}
                onChange={(e) => set({ summary: { ...summary, items: summaryItems.map((x, j) => (j === i ? { ...x, level: e.target.value } : x)) } })}>
                {ANNOTATE_LEVELS.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
              </select>
              <input style={{ ...input, flex: 1 }} value={String(it.text || "")}
                onChange={(e) => set({ summary: { ...summary, items: summaryItems.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)) } })} />
              <button type="button" style={{ ...smallBtn, color: "#dc2626" }} onClick={() => set({ summary: { ...summary, items: summaryItems.filter((_, j) => j !== i) } })}>✕</button>
            </div>
          ))}
          <button type="button" style={{ ...smallBtn, alignSelf: "flex-start" }} onClick={() => set({ summary: { ...summary, items: [...summaryItems, { level: "info", text: "" }] } })}>{translateUiText("＋ 添加结论")}</button>
        </div>
      )}
      <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
        <select style={{ ...input, width: 92 }} value={String(style.theme || "auto")} onChange={(e) => set({ style: { ...style, theme: e.target.value } })}>
          <option value="auto">auto</option><option value="dark">dark</option><option value="light">light</option>
        </select>
        <input type="number" min={10} max={24} title={translateUiText("字号")} style={{ ...input, width: 60 }} value={Number(style.fontSize) || 14} onChange={(e) => set({ style: { ...style, fontSize: Number(e.target.value) } })} />
        <input type="number" min={0} max={2000} title={translateUiText("淡入 ms")} style={{ ...input, width: 70 }} value={Number(style.fadeInMs ?? 200)} onChange={(e) => set({ style: { ...style, fadeInMs: Number(e.target.value) } })} />
      </div>
    </div>
  );
}

function SegmentsEditor({ value, onChange, language, baseLanguage }: { value: Array<Record<string, any>>; onChange: (segs: Array<Record<string, any>>) => void; language?: string; baseLanguage?: string }) {  const showI18n = !!language && !!baseLanguage && language !== baseLanguage;
  const rows = value.length ? value : [{ text: "", startMs: 0, endMs: 1000 }];
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const fileRef = useRef<HTMLInputElement | null>(null);
  const setRow = (i: number, patch: Record<string, any>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const del = (i: number) => onChange(rows.filter((_, j) => j !== i));
  const add = () => onChange([...rows, { text: "", startMs: rows.length ? Number(rows[rows.length - 1].endMs) || 0 : 0, endMs: (Number(rows[rows.length - 1]?.endMs) || 0) + 1000 }]);
  const exportJson = () => {
    try {
      const blob = new Blob([JSON.stringify(value.map((r) => ({ text: r.text || "", startMs: r.startMs, endMs: r.endMs, ...(r.textI18n ? { textI18n: r.textI18n } : {}) })), null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "subtitle-segments.json";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      setMsg(translateUiText("已导出"));
    } catch (e) { setMsg(String((e as Error).message || e)); }
  };
  const importJson = async (file: File | null) => {
    setMsg("");
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.segments) ? parsed.segments : null;
      if (!list) throw new Error("expected an array of segments");
      const clean = list.map((r: any, i: number) => {
        const text = String(r?.text ?? "");
        const startMs = Math.max(0, Number(r?.startMs) || 0);
        const endMs = Math.max(startMs + 1, Number(r?.endMs) || startMs + 1000);
        if (!text.trim()) throw new Error(`segment ${i + 1}: text required`);
        return { text, startMs, endMs, ...(r?.textI18n && typeof r.textI18n === "object" ? { textI18n: r.textI18n } : {}) };
      });
      if (!clean.length) throw new Error("empty segment list");
      onChange(clean);
      setMsg(translateUiText("已导入"));
    } catch (e) { setMsg(String((e as Error).message || e)); }
    finally { if (fileRef.current) fileRef.current.value = ""; }
  };
  const translate = async () => {
    if (!showI18n || !language) return;
    setBusy(true); setMsg("");
    try {
      const r = await fetch(apiUrl(`${API}/subtitle/translate`), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ language, segments: rows.map((row) => ({ text: String(row.text || "") })) }),
      });
      const d = await r.json();
      if (!d?.ok) throw new Error(d?.error || `HTTP ${r.status}`);
      const texts = Array.isArray(d.texts) ? d.texts.map(String) : [];
      if (texts.length !== rows.length) throw new Error(`expected ${rows.length} translations, got ${texts.length}`);
      onChange(rows.map((row, i) => {
        const map = { ...((row.textI18n as Record<string, string>) || {}) };
        map[language] = texts[i];
        return { ...row, textI18n: map };
      }));
      setMsg(Array.isArray(d.warnings) && d.warnings.length ? String(d.warnings.join("; ")) : translateUiText("已翻译"));
    } catch (e) { setMsg(String((e as Error).message || e)); }
    setBusy(false);
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
      <div style={row}><span style={{ fontSize: 11, color: "var(--text-muted)" }}>Segments (ms relative to step start)</span><div style={{ flex: 1 }} />
        {showI18n && <button type="button" style={smallBtn} disabled={busy} data-vs-sub-translate onClick={() => void translate()}>{busy ? translateUiText("翻译中…") : translateUiText("批量翻译")}</button>}
        <button type="button" style={smallBtn} data-vs-sub-export onClick={exportJson}>{translateUiText("导出 JSON")}</button>
        <button type="button" style={smallBtn} data-vs-sub-import onClick={() => fileRef.current?.click()}>{translateUiText("导入 JSON")}</button>
        <input ref={fileRef} data-vs-sub-import-file type="file" accept="application/json,.json" style={{ display: "none" }} onChange={(e) => void importJson(e.target.files?.[0] || null)} />
        <button type="button" style={smallBtn} onClick={add}>+ Segment</button></div>
      {msg && <div style={{ fontSize: 10.5, color: "var(--text-muted)" }} data-vs-sub-msg>{msg}</div>}
      {rows.map((r, i) => (
        <div key={i} style={{ ...row, gap: 4 }}>
          <input type="number" min={0} style={{ ...input, width: 84 }} value={Number(r.startMs) || 0} title="startMs"
            onChange={(e) => setRow(i, { startMs: Math.max(0, Number(e.target.value) || 0) })} />
          <input type="number" min={0} style={{ ...input, width: 84 }} value={Number(r.endMs) || 0} title="endMs"
            onChange={(e) => setRow(i, { endMs: Math.max(0, Number(e.target.value) || 0) })} />
          <input style={{ ...input, flex: 1, minWidth: 120 }}
            value={showI18n ? String((r.textI18n || {})[language as string] || "") : String(r.text || "")}
            placeholder={showI18n ? `Text (${language})` : "Text"}
            onChange={(e) => {
              if (!showI18n) { setRow(i, { text: e.target.value }); return; }
              const map = { ...((r.textI18n as Record<string, string>) || {}) };
              if (e.target.value.trim()) map[language as string] = e.target.value;
              else delete map[language as string];
              setRow(i, { textI18n: Object.keys(map).length ? map : undefined });
            }} />
          <button type="button" style={{ ...smallBtn, color: "#dc2626" }} onClick={() => del(i)}>✕</button>
        </div>
      ))}
    </div>
  );
}

/** Cue-by-cue subtitle review: plays the step's media and highlights the active cue. */
function SubtitleReview({ projectId, src, segments, onChange }: { projectId: string; src: string; segments: Array<Record<string, any>>; onChange: (segs: Array<Record<string, any>>) => void }) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [nowMs, setNowMs] = useState(0);
  const [msg, setMsg] = useState("");
  if (!src) return null;
  const url = /^https?:\/\//i.test(src) ? src : apiUrl(`${API}/projects/asset?project=${encodeURIComponent(projectId)}&path=${encodeURIComponent(src)}`); // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths // url-path-ok: project-relative asset/script path resolved inside the project dir
  const active = segments.findIndex((row) => nowMs >= Number(row.startMs) && nowMs <= Number(row.endMs));
  const seek = (ms: number) => {
    const el = videoRef.current;
    if (!el) return;
    try { el.currentTime = Math.max(0, ms / 1000); void el.play?.(); } catch { /* ignore */ }
  };
  const shiftAll = (delta: number) => {
    const next = segments.map((row) => {
      const startMs = Math.max(0, Number(row.startMs) + delta);
      const endMs = Math.max(startMs + 1, Number(row.endMs) + delta);
      return { ...row, startMs, endMs };
    });
    if (next.some((row, i) => i > 0 && row.startMs < Number(next[i - 1].endMs))) { setMsg(translateUiText("整体平移会导致重叠，请先调整个别 cue")); return; }
    setMsg(""); onChange(next);
  };
  return (
    <div data-vs-subreview style={{ display: "flex", flexDirection: "column", gap: 6, border: "1px solid var(--border)", borderRadius: 8, padding: 8 }}>
      <div style={row}>
        <strong style={{ fontSize: 11.5 }}>{translateUiText("字幕审片")}</strong>
        <span style={{ ...muted, fontSize: 10.5 }}>{translateUiText("点击 cue 跳转；边播边高亮")}</span>
        <div style={{ flex: 1 }} />
        <button type="button" style={smallBtn} onClick={() => shiftAll(-100)}>-100ms</button>
        <button type="button" style={smallBtn} onClick={() => shiftAll(100)}>+100ms</button>
      </div>
      <video ref={videoRef} src={url} controls muted playsInline style={{ width: "100%", maxHeight: 220, background: "#000", borderRadius: 6 }}
        onTimeUpdate={(e) => setNowMs(Math.round((e.target as HTMLVideoElement).currentTime * 1000))} />
      {msg && <div style={{ fontSize: 10.5, color: "#b45309" }}>{msg}</div>}
      <div style={{ display: "flex", flexDirection: "column", gap: 3, maxHeight: 180, overflow: "auto" }}>
        {segments.map((row, i) => (
          <button key={i} type="button" data-vs-subcue={i} {...(i === active ? { "data-vs-subactive": "1" } : {})}
            onClick={() => seek(Number(row.startMs) || 0)}
            style={{ textAlign: "left", display: "flex", gap: 6, alignItems: "baseline", padding: "3px 6px", borderRadius: 6, cursor: "pointer", border: i === active ? "1px solid #0ea5e9" : "1px solid transparent", background: i === active ? "rgba(14,165,233,.10)" : "transparent", color: "var(--text)", fontSize: 11 }}>
            <span style={{ ...muted, fontVariantNumeric: "tabular-nums", fontSize: 10 }}>{Number(row.startMs) || 0}–{Number(row.endMs) || 0}</span>
            <span style={{ flex: 1 }}>{String(row.text || "")}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function StepInspector({ projectId, compact = false, language, scene, index, onChange, onSelect, onInsertAfter, onTemplateAfter, onDelete, onDuplicate, onMove, onDryrunTo, askNode }: Props) {
  const [scriptFiles, setScriptFiles] = useState<ScriptFile[]>([]);
  const [scriptTrust, setScriptTrust] = useState<ScriptTrust | null>(null);
  const [scriptDir, setScriptDir] = useState("");
  const [scriptMsg, setScriptMsg] = useState("");
  const [editingScript, setEditingScript] = useState("");
  const [trustBusy, setTrustBusy] = useState(false);
  const [assetBusy, setAssetBusy] = useState(false);
  const [resolvedPreview, setResolvedPreview] = useState<string>("");
  const [resolvedBusy, setResolvedBusy] = useState(false);
  const assetInput = useRef<HTMLInputElement | null>(null);
  const posterInput = useRef<HTMLInputElement | null>(null);
  const loadScripts = async () => {
    if (!projectId) { setScriptFiles([]); setScriptTrust(null); setScriptDir(""); return; }
    try {
      const r = await fetch(apiUrl(`/api/extensions/aiti-video-studio/projects/scripts?project=${encodeURIComponent(projectId)}`), { cache: "no-store" }); // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths
      const d = await r.json();
      if (!d?.ok) { setScriptMsg(d?.error || "脚本列表加载失败"); return; }
      setScriptFiles(Array.isArray(d.scripts) ? d.scripts : []);
      setScriptTrust(d.trust || null);
      setScriptDir(String(d.dir || ""));
      setScriptMsg("");
    } catch (e) { setScriptMsg(String((e as Error).message || e)); }
  };
  useEffect(() => { void loadScripts(); }, [projectId]);
  const toggleTrust = async () => {
    if (!projectId || !scriptTrust) return;
    if (!scriptTrust.trusted && !(await uiConfirm({ message: translateUiText("允许运行本项目 scripts/ 下的本地 JS 脚本？")+"\n\n"+translateUiText("脚本与扩展同用户权限，可读取文件/访问网络；只应在审查内容后授权。"), danger: true }))) return;
    setTrustBusy(true);
    try {
      const r = await fetch(apiUrl("/api/extensions/aiti-video-studio/projects/trust"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ project: projectId, trusted: !scriptTrust.trusted }),
      });
      const d = await r.json();
      if (!d?.ok) setScriptMsg(d?.error || "信任状态更新失败");
      else setScriptTrust(d.trust || null);
    } catch (e) { setScriptMsg(String((e as Error).message || e)); }
    setTrustBusy(false);
  };

  const steps: any[] = Array.isArray(scene?.steps) ? scene.steps : [];
  if (index === null || !steps[index]) {
  return (
      <div style={{ ...section, alignItems: "center", justifyContent: "center", minHeight: 180, color: "var(--text-muted)", fontSize: 12, gap: 8 }}>
        <div>左侧选一个步骤进行编辑，或插入新步骤。</div>
        <div style={row}>
          <select style={{ ...input, width: 190 }} value="" onChange={(e) => { if (e.target.value) onInsertAfter(e.target.value); }}>
            <option value="">＋ 插入动作…</option>
            {ACTIONS.map((a) => <option key={a.action} value={a.action}>{a.label}</option>)}
          </select>
          <select style={{ ...input, width: 170 }} value="" onChange={(e) => { if (e.target.value) onTemplateAfter(e.target.value); }}>
            <option value="">＋ 演示组件…</option>
            {STEP_TEMPLATES.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </div>
      </div>
    );
  }

  const step = steps[index];
  const action = String(step.action || "wait");
  const spec = ACTION_MAP[action];
  const set = (patch: Record<string, any>) => onChange((sc) => { Object.assign(sc.steps[index], patch); });
  const unset = (key: string) => onChange((sc) => { delete sc.steps[index][key]; });
  const setRedact = (rules: any[]) => {
    if (rules.length) set({ redact: rules });
    else unset("redact");
  };
  const hint = selectorHint(String(step.selector || ""));
  const vars = Object.keys(scene.vars || {});
  const baseLanguage = normalizeLanguage(scene.baseLanguage, "zh-CN");
  const activeLanguage = normalizeLanguage(language, baseLanguage);
  const isBaseLanguage = activeLanguage === baseLanguage;
  const localized = (field: "narration" | "prompt" | "detail", fallback = ""): string => {
    const map = step[`${field}I18n`] as Record<string, string> | undefined;
    if (isBaseLanguage) return String(step[field] ?? fallback);
    return String(map?.[activeLanguage] ?? "");
  };
  const setLocalized = (field: "narration" | "prompt" | "detail", value: string) => {
    if (isBaseLanguage) set({ [field]: value });
    else set({ [`${field}I18n`]: { ...(step[`${field}I18n`] || {}), [activeLanguage]: value } });
  };
  const clearLocalized = (field: "narration" | "prompt" | "detail") => {
    if (isBaseLanguage) { unset(field); return; }
    const next = { ...(step[`${field}I18n`] || {}) };
    delete next[activeLanguage];
    set({ [`${field}I18n`]: next });
  };
  const sourceNarration = String(step.narration || "");
  const narrationText = localized("narration");
  const effectiveNarration = !isBaseLanguage && narrationText.trim() ? narrationText : sourceNarration;
  const narrationSec = estimateNarrationSec(effectiveNarration);

  const loadResolved = async () => {
  setResolvedBusy(true);
  try {
    const r = await fetch(apiUrl(`${API}/projects/resolved?project=${encodeURIComponent(projectId)}`), { cache: "no-store" }); // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths
    const d = await r.json();
    if (!d?.ok) throw new Error(d?.error || `HTTP ${r.status}`);
    setResolvedPreview(JSON.stringify(d.resolved, null, 2));
  } catch (e) { setResolvedPreview(`读取失败：${String((e as Error).message || e)}`); }
  setResolvedBusy(false);
  };

  const applyResolved = async () => {
  if (!(await uiConfirm({ message: "把最近一次解析结果固化到 scene.json？\n\n动态步骤会被替换成静态步骤，可再编辑/回退（不会自动保存脚本变更）。", danger: true }))) return;
  setResolvedBusy(true);
  try {
    const r = await fetch(apiUrl(`${API}/projects/resolved/apply`), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: projectId }),
    });
    const d = await r.json();
    if (!d?.ok) throw new Error(d?.error || `HTTP ${r.status}`);
    if (Array.isArray(d.scene?.steps)) onChange((sc) => { sc.steps = d.scene.steps; });
    setResolvedPreview(JSON.stringify(d.scene, null, 2));
  } catch (e) { setResolvedPreview(`固化失败：${String((e as Error).message || e)}`); }
  setResolvedBusy(false);
  };

  const uploadAsset = async (file: File, field: "src" | "poster" = "src") => {
  setAssetBusy(true);
  try {
    const r = await fetch(apiUrl(`${API}/projects/assets?project=${encodeURIComponent(projectId)}&name=${encodeURIComponent(file.name)}`), { method: "POST", body: file }); // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths
    const d = await r.json();
    if (!d?.ok) throw new Error(d?.error || `HTTP ${r.status}`);
    set({ [field]: String(d.path) });
  } catch (e) { await uiAlert({ message: `上传失败：${String((e as Error).message || e)}`, kind: "error" }); }
  setAssetBusy(false);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 9 }}>
      {/* header / actions */}
      <div style={{ ...row, gap: 5 }}>
        <span style={chip("#6366f1")}>#{String(index).padStart(2, "0")}</span>
        <span style={{ fontSize: 11, color: "var(--text-muted)" }}>{spec?.group || "动作"} · {spec?.desc || ""}</span>
        <div style={{ flex: 1 }} />
        <button type="button" style={smallBtn} title="上移步骤" disabled={index === 0} onClick={() => onMove(-1)}>↑</button>
        <button type="button" style={smallBtn} title="下移步骤" disabled={index === steps.length - 1} onClick={() => onMove(1)}>↓</button>
        <button type="button" style={smallBtn} title="复制当前步骤（含翻译和设置）" onClick={onDuplicate}>复制</button>
        <button type="button" style={smallBtn} title="预演检查直到当前步骤，不录制/不合成" onClick={() => { onSelect(index); onDryrunTo(index); }}>试跑到此</button>
        {askNode}
        <button type="button" style={{ ...smallBtn, color: "#dc2626" }} title="删除当前步骤" onClick={onDelete}>删除</button>
      </div>

      {/* action + common */}
      <div style={{ ...section }}>
        <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1.1fr) minmax(0,1fr) minmax(0,0.7fr)", gap: 6 }}>
          <Field title="动作 action">
            <select style={input} value={action} onChange={(e) => {
              const nextAction = e.target.value;
              onChange((sc) => {
                const old = sc.steps[index];
                const keep: Record<string, any> = {};
                for (const k of ["id", "name", "narration", "narrationI18n", "promptI18n", "detailI18n", "pace", "when", "shot", "frame", "followPopup", "overlay", "fx", "annotate", "camera", "playbackSpeed", "redact", "expect", "__template"]) {
                  if (old[k] !== undefined) keep[k] = old[k];
                }
                sc.steps[index] = { ...defaultsForAction(nextAction), ...keep, action: nextAction };
              });
            }}>
              {ACTIONS.map((a) => <option key={a.action} value={a.action}>{a.label}</option>)}
            </select>
          </Field>
          <Field title="步骤 id（可选）"><input style={input} value={String(step.id || "")} onChange={(e) => (e.target.value ? set({ id: e.target.value }) : unset("id"))} /></Field>
          <Field title="播放速度"><input type="number" step="0.1" min="0.25" max="4" style={input} value={step.playbackSpeed ?? 1} onChange={(e) => { const v = Number(e.target.value); if (!v || v === 1) unset("playbackSpeed"); else set({ playbackSpeed: v }); }} /></Field>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
          <Field title="音色 voice（可选，覆盖全局）">
            <input style={input} placeholder={String(scene.tts?.voice || "全局音色")} value={String(step.voice || "")} onChange={(e) => (e.target.value ? set({ voice: e.target.value }) : unset("voice"))} />
          </Field>
          <Field title="模型 model（可选，覆盖全局；多模型服务）">
            <input style={input} placeholder={String(scene.tts?.model || "全局模型")} value={String(step.model || "")} onChange={(e) => (e.target.value ? set({ model: e.target.value }) : unset("model"))} />
          </Field>
        </div>

        {/* action-specific */}
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
          {["goto", "browser-open", "browser-goto"].includes(action) && (
            <>
              <div style={{ gridColumn: "1 / -1" }}>
                <Field title="URL"><input style={input} value={String(step.url || "")} onChange={(e) => set({ url: e.target.value })} /></Field>
              </div>
              <Field title="waitUntil">
                <select style={input} value={String(step.waitUntil || "load")} onChange={(e) => set({ waitUntil: e.target.value })}>
                  <option value="load">load</option><option value="domcontentloaded">domcontentloaded</option><option value="networkidle">networkidle</option>
                </select>
              </Field>
              <Field title="timeoutMs"><input type="number" style={input} value={step.timeoutMs ?? ""} placeholder="默认" onChange={(e) => (e.target.value ? set({ timeoutMs: Number(e.target.value) }) : unset("timeoutMs"))} /></Field>
            </>
          )}
          {["click", "dblclick", "hover", "waitFor", "highlight", "type", "browser-click", "browser-type", "browser-waitFor", "browser-scroll"].includes(action) && (
            <div style={{ gridColumn: "1 / -1" }}>
              <Field title="选择器 selector" hint={hint.text}>
                <input style={{ ...input, borderColor: hint.color }} placeholder="#id / [data-testid=…] / text=…" value={String(step.selector || "")} onChange={(e) => set({ selector: e.target.value })} />
              </Field>
              <div style={{ fontSize: 10.5, color: hint.color, marginTop: 2 }}>{hint.text}</div>
            </div>
          )}
          {["type", "browser-type"].includes(action) && (
            <div style={{ gridColumn: "1 / -1" }}>
              <Field title="输入文本 text"><textarea style={{ ...input, height: 44, resize: "vertical" }} value={String(step.text || "")} onChange={(e) => set({ text: e.target.value })} /></Field>
              <Field title="逐字延迟 delayMs"><input type="number" style={input} value={step.delayMs ?? 0} onChange={(e) => set({ delayMs: Number(e.target.value) })} /></Field>
            </div>
          )}
          {["press", "browser-key"].includes(action) && (
            <>
              <Field title="按键 key"><input style={input} value={String(step.key || "")} onChange={(e) => set({ key: e.target.value })} /></Field>
              <Field title="选择器 selector（可选）"><input style={input} value={String(step.selector || "")} onChange={(e) => (e.target.value ? set({ selector: e.target.value }) : unset("selector"))} /></Field>
            </>
          )}
          {action === "browser-evaluate" && (
            <div style={{ gridColumn: "1 / -1" }}>
              <Field title="浏览器表达式 fn"><input style={input} value={String(step.fn || "")} onChange={(e) => set({ fn: e.target.value })} /></Field>
            </div>
          )}
          {action === "browser-screenshot" && (
            <div style={{ gridColumn: "1 / -1" }}>
              <Field title="截图名称 name（可选）"><input style={input} value={String(step.name || "")} onChange={(e) => (e.target.value ? set({ name: e.target.value }) : unset("name"))} /></Field>
            </div>
          )}
          {["scroll", "browser-scroll"].includes(action) && (
            <>
              <Field title="dy"><input type="number" style={input} value={Number(step.dy) || 0} onChange={(e) => set({ dy: Number(e.target.value) })} /></Field>
              <Field title="dx"><input type="number" style={input} value={Number(step.dx) || 0} onChange={(e) => set({ dx: Number(e.target.value) })} /></Field>
              <div style={{ gridColumn: "1 / -1" }}><Field title="选择器 selector（可选）"><input style={input} value={String(step.selector || "")} onChange={(e) => (e.target.value ? set({ selector: e.target.value }) : unset("selector"))} /></Field></div>
            </>
          )}
          {action === "wait" && (
            <Field title="等待 ms"><input type="number" style={input} value={Number(step.ms) || 0} onChange={(e) => set({ ms: Number(e.target.value) })} /></Field>
          )}
          {action === "waitFor" && (
            <Field title="状态 state">
              <select style={input} value={String(step.state || "visible")} onChange={(e) => set({ state: e.target.value })}>
                {["visible", "hidden", "attached", "detached"].map((s) => <option key={s}>{s}</option>)}
              </select>
            </Field>
          )}
          {action === "highlight" && (
            <>
              <Field title="停留 ms"><input type="number" style={input} value={Number(step.ms) || 1500} onChange={(e) => set({ ms: Number(e.target.value) })} /></Field>
              <Field title="颜色 color"><input type="color" style={{ ...input, padding: 2, height: 26 }} value={String(step.color || "#f59e0b")} onChange={(e) => set({ color: e.target.value })} /></Field>
            </>
          )}
          {action === "evaluate" && (
            <div style={{ gridColumn: "1 / -1" }}>
              <Field title="页面表达式 fn" hint="返回真值即通过"><textarea style={{ ...input, height: 52, resize: "vertical" }} value={String(step.fn || "")} onChange={(e) => set({ fn: e.target.value })} /></Field>
            </div>
          )}
          {action === "screenshot" && (
            <Field title="名称 name"><input style={input} value={String(step.name || "")} onChange={(e) => set({ name: e.target.value })} /></Field>
          )}
          {action === "inspect" && (
            <>
              <div style={{ gridColumn: "1 / -1" }}>
                <Field title={translateUiText("选择器 selectors（逗号分隔）")}>
                  <input style={input} value={(Array.isArray(step.selectors) ? step.selectors : [step.selectors || ""]).join(", ")}
                    onChange={(e) => set({ selectors: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) })} />
                </Field>
              </div>
              <Field title={translateUiText("全部匹配 all")}>
                <label style={{ fontSize: 11 }}><input type="checkbox" checked={step.all === true} onChange={(e) => (e.target.checked ? set({ all: true }) : unset("all"))} /> {translateUiText("列出每个匹配元素")}</label>
              </Field>
              <Field title={translateUiText("名称 name（可选）")}><input style={input} value={String(step.name || "")} onChange={(e) => (e.target.value ? set({ name: e.target.value }) : unset("name"))} /></Field>
            </>
          )}
          {action === "user-confirm" && (
            <>
              <div style={{ gridColumn: "1 / -1" }}>
                <Field title={`提示 prompt · ${languageLabel(activeLanguage)}`}><textarea style={{ ...input, height: 46, resize: "vertical" }} value={localized("prompt", "")} onChange={(e) => setLocalized("prompt", e.target.value)} /></Field>
              </div>
              <div style={{ gridColumn: "1 / -1" }}>
                <Field title={`补充说明 detail · ${languageLabel(activeLanguage)}（可选）`}><input style={input} value={localized("detail", "")} onChange={(e) => (e.target.value ? setLocalized("detail", e.target.value) : clearLocalized("detail"))} /></Field>
              </div>
              <Field title="交互类型 kind">
                <select style={input} value={String(step.kind || "confirm")} onChange={(e) => set({ kind: e.target.value })}>
                  <option value="confirm">confirm（继续/取消）</option>
                  <option value="choose">choose（选项）</option>
                  <option value="input">input（文本输入）</option>
                </select>
              </Field>
              <Field title="输出变量 output"><input style={input} placeholder="var:name" value={String(step.output || "")} onChange={(e) => (e.target.value ? set({ output: e.target.value }) : unset("output"))} /></Field>
              {String(step.kind || "confirm") === "choose" && (
                <div style={{ gridColumn: "1 / -1" }}>
                  <Field title="选项 options（逗号分隔，1–8 个）"><input style={input} value={(Array.isArray(step.options) ? step.options : []).join(", ")} onChange={(e) => set({ options: e.target.value.split(",").map((x) => x.trim()).filter(Boolean) })} /></Field>
                </div>
              )}
              <Field title="超时秒 timeout（0=不限）"><input type="number" style={input} value={step.timeout ?? 300} onChange={(e) => set({ timeout: Number(e.target.value) })} /></Field>
              <Field title="超时策略 onTimeout">
                <select style={input} value={String(step.onTimeout || "abort")} onChange={(e) => set({ onTimeout: e.target.value })}>
                  <option value="abort">abort（中止）</option><option value="continue">continue（继续）</option>
                </select>
              </Field>
              <Field title="取消策略 onCancel">
                <select style={input} value={String(step.onCancel || "abort")} onChange={(e) => set({ onCancel: e.target.value })}>
                  <option value="abort">abort（中止）</option><option value="continue">continue（继续）</option>
                </select>
              </Field>
              <Field title="录制等待">
                {(() => {
                  const cut = step.pauseCapture !== undefined ? step.pauseCapture !== false : scene.interaction?.pauseCapture !== false;
                  return (
                    <label style={{ fontSize: 11 }}>
                      <input type="checkbox" checked={cut} onChange={(e) => set({ pauseCapture: e.target.checked })} /> 剪掉等待（暂停采集）
                    </label>
                  );
                })()}
              </Field>
              <Field title="画面内提示">
                {(() => {
                  const cut = step.pauseCapture !== undefined ? step.pauseCapture !== false : scene.interaction?.pauseCapture !== false;
                  const show = step.showInPage !== undefined ? step.showInPage === true : (scene.interaction?.showInPage !== undefined ? scene.interaction.showInPage === true : !cut);
                  return (
                    <label style={{ fontSize: 11 }}>
                      <input type="checkbox" checked={show} onChange={(e) => set({ showInPage: e.target.checked })} /> 在录制画面顶部显示提示
                    </label>
                  );
                })()}
              </Field>
            </>
          )}
          {action === "ai-decide" && (
            <>
              <Field title="决策 id"><input style={input} value={String(step.id || "")} onChange={(e) => set({ id: e.target.value })} /></Field>
              <Field title="输出变量 output" hint="var:name"><input style={input} value={String(step.output || "")} onChange={(e) => set({ output: e.target.value })} /></Field>
              <div style={{ gridColumn: "1 / -1" }}>
                <Field title={`决策提示 prompt · ${languageLabel(activeLanguage)}`}><textarea style={{ ...input, height: 46, resize: "vertical" }} value={localized("prompt", "")} onChange={(e) => setLocalized("prompt", e.target.value)} /></Field>
              </div>
              <Field title="超时秒 timeout"><input type="number" style={input} value={Number(step.timeout) || 60} onChange={(e) => set({ timeout: Number(e.target.value) })} /></Field>
              <Field title="超时策略 onTimeout">
                <select style={input} value={String(step.onTimeout || "ask-human")} onChange={(e) => set({ onTimeout: e.target.value })}>
                  <option value="ask-human">ask-human</option><option value="abort">abort</option>
                </select>
              </Field>
              <Field title="证据 context">
                <div style={row}>
                  {["dom", "screenshot", "vars"].map((c) => {
                    const cur = new Set(Array.isArray(step.context) ? step.context : ["screenshot"]);
                    return (
                      <label key={c} style={{ fontSize: 11 }}>
                        <input type="checkbox" checked={cur.has(c)} onChange={(e) => { if (e.target.checked) cur.add(c); else cur.delete(c); set({ context: Array.from(cur) }); }} /> {c}
                      </label>
                    );
                  })}
                </div>
              </Field>
              <Field title="schema 类型">
                <select style={input} value={String(step.schema?.type || "string")} onChange={(e) => set({ schema: { ...(step.schema || {}), type: e.target.value } })}>
                  <option value="string">string</option><option value="object">object</option>
                </select>
              </Field>
            </>
          )}
          {action === "verify" && (
            <>
              <div style={{ gridColumn: "1 / -1" }}>
                <Field title="断言 asserts（Playwright，全部失败一次性列出）">
                  <AssertsEditor asserts={Array.isArray(step.asserts) ? step.asserts : []} onChange={(next) => set({ asserts: next })} />
                </Field>
              </div>
              <Field title="URL（可选，断言前导航）"><input style={input} placeholder="https://… 或 {{target.url}}" value={String(step.url || "")} onChange={(e) => (e.target.value ? set({ url: e.target.value }) : unset("url"))} /></Field>
              <Field title="waitUntil">
                <select style={input} value={String(step.waitUntil || "load")} onChange={(e) => set({ waitUntil: e.target.value })}>
                  <option value="load">load</option><option value="domcontentloaded">domcontentloaded</option><option value="networkidle">networkidle</option>
                </select>
              </Field>
              <Field title="timeoutMs"><input type="number" style={input} value={step.timeoutMs ?? ""} placeholder="默认 10000" onChange={(e) => (e.target.value ? set({ timeoutMs: Number(e.target.value) }) : unset("timeoutMs"))} /></Field>
            </>
          )}
        </div>

        {(action === "ai-gen-image" || action === "ai-gen-video") && (
          <div style={{ ...section }}>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
              <Field title="Generation id"><input style={input} value={String(step.id || "")} onChange={(e) => (e.target.value ? set({ id: e.target.value }) : unset("id"))} /></Field>
              <Field title="Candidates count"><input type="number" min={1} max={8} style={input} value={Number(step.count) || 1} onChange={(e) => set({ count: Math.max(1, Math.min(8, Number(e.target.value) || 1)) })} /></Field>
            </div>
            <Field title="Prompt"><textarea style={{ ...input, height: 56, resize: "vertical" }} value={String(step.prompt || "")} onChange={(e) => (e.target.value ? set({ prompt: e.target.value }) : unset("prompt"))} /></Field>
            <Field title="Refs (comma-separated ai-gen ids)">
              <input style={input} placeholder="base, style-board" value={(Array.isArray(step.refs) ? step.refs : []).map((r: any) => String(r?.from || "")).filter(Boolean).join(", ")}
                onChange={(e) => {
                  const refs = e.target.value.split(",").map((x) => x.trim()).filter(Boolean).map((from) => ({ from, role: "reference" }));
                  if (refs.length) set({ refs }); else unset("refs");
                }} />
            </Field>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 6 }}>
              <Field title="Duration ms"><input type="number" min={100} style={input} value={Number(step.durationMs) || 4000} onChange={(e) => set({ durationMs: Math.max(100, Number(e.target.value) || 4000) })} /></Field>
              <Field title="Pick">
                <select style={input} value={String(step.pick || "c1")} onChange={(e) => set({ pick: e.target.value })}>
                  <option value="auto">auto</option>
                  {Array.from({ length: Math.max(1, Math.min(8, Number(step.count) || 1)) }, (_, i) => <option key={i} value={`c${i + 1}`}>c{i + 1}</option>)}
                </select>
              </Field>
              <Field title="Size"><input style={input} placeholder="16:9 / 1280x720" value={String(step.size || "")} onChange={(e) => (e.target.value ? set({ size: e.target.value }) : unset("size"))} /></Field>
            </div>
            <GenCandidates projectId={projectId} genId={String(step.id || "")} step={step} scene={scene} onPatch={(patch) => set(patch)} />
          </div>
        )}
        {action === "media" && (
          <div style={{ ...section, borderColor: "rgba(14,165,233,.35)", background: "rgba(14,165,233,.04)" }}>
            <div style={row}>
              <strong style={{ fontSize: 11.5 }}>图片段 media</strong>
              <span style={{ ...muted, fontSize: 10.5 }}>P1a：图片作为一段视频；原图保留，合成时生成片段</span>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
              <Field title="类型 kind">
                <select style={input} value={String(step.kind || "image")} onChange={(e) => set({ kind: e.target.value })}>
                  <option value="image">image（图片段）</option>
                  <option value="audio">audio（音频段）</option>
                  <option value="video">video（视频段，P1c）</option>
                </select>
              </Field>
              <Field title="展示时长 durationMs" hint="图片必填">
                <input type="number" min={100} max={600000} style={input} value={Number(step.durationMs) || 3000} onChange={(e) => set({ durationMs: Number(e.target.value) || 3000 })} />
              </Field>
            </div>
            <Field title="媒体来源 src" hint="assets/... 或 https://...">
              <div style={{ display: "flex", gap: 4 }}>
                <input style={input} value={String(step.src || "")} placeholder="assets/intro.png 或 https://…/intro.png" onChange={(e) => (e.target.value ? set({ src: e.target.value }) : unset("src"))} />
                <button type="button" style={smallBtn} disabled={assetBusy} title="上传到工程 assets/ 并填入路径" onClick={() => assetInput.current?.click()}>{assetBusy ? "上传中…" : "上传"}</button>
                <input ref={assetInput} type="file" accept="image/*,video/*,audio/*,.srt,.vtt" style={{ display: "none" }}
                  onChange={(e) => { const f = e.target.files?.[0]; e.currentTarget.value = ""; if (!f) return; void uploadAsset(f); }} />
              </div>
            </Field>
            {String(step.kind || "image") === "audio" && (
              <Field title="封面 poster" hint="可选；音频段的静帧图片">
                <div style={{ display: "flex", gap: 4 }}>
                  <input style={input} value={String(step.poster || "")} placeholder="assets/poster.png"
                    onChange={(e) => (e.target.value ? set({ poster: e.target.value }) : unset("poster"))} />
                  <button type="button" style={smallBtn} disabled={assetBusy} title="上传封面并填入 poster" onClick={() => posterInput.current?.click()}>{assetBusy ? "上传中…" : "上传"}</button>
                  <input ref={posterInput} type="file" accept="image/*" style={{ display: "none" }}
                    onChange={(e) => { const f = e.target.files?.[0]; e.currentTarget.value = ""; if (f) void uploadAsset(f, "poster"); }} />
                </div>
              </Field>
            )}
            {step.src && <AssetPreview projectId={projectId} src={String(step.src)} kind={String(step.kind || "image")} />}
            {String(step.kind || "image") === "audio" && step.poster && <AssetPreview projectId={projectId} src={String(step.poster)} kind="image" />}
            {String(step.kind || "image") !== "audio" ? (
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
                <Field title="填充 fit">
                  <select style={input} value={String(step.fit || "contain")} onChange={(e) => set({ fit: e.target.value })}>
                    <option value="contain">contain（完整显示）</option>
                    <option value="cover">cover（裁切填满）</option>
                  </select>
                </Field>
                <Field title="背景 background">
                  <input style={input} value={String(step.background || "#0b1020")} onChange={(e) => set({ background: e.target.value })} />
                </Field>
              </div>
            ) : null}
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
              <Field title="源音频音量 audioVolume" hint="0..1；video 的源音轨">
                <input type="number" step="0.05" min={0} max={1} style={input} value={Number(step.audioVolume ?? 1)} onChange={(e) => set({ audioVolume: Math.max(0, Math.min(1, Number(e.target.value) || 0)) })} />
              </Field>
              {String(step.kind || "image") === "video" && (
                <Field title="视频起点 trimStartMs">
                  <input type="number" min={0} max={600000} style={input} value={Number(step.trimStartMs) || 0} onChange={(e) => set({ trimStartMs: Math.max(0, Number(e.target.value) || 0) })} />
                </Field>
              )}
            </div>
            <Field title="静态字幕 subtitle.text（可选；仅无旁白时生效）">
              <input style={input} value={String(step.subtitle?.text || "")} placeholder="这张图要说明什么…"
                onChange={(e) => { const text = e.target.value; set({ subtitle: { ...(step.subtitle || {}), text } }); }} />
            </Field>
            <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1.5fr) 100px", gap: 6 }}>
              <Field title="预置字幕 subtitle.src" hint="assets/*.srt / *.vtt">
                <input style={input} value={String(step.subtitle?.src || "")} placeholder="assets/intro.srt"
                  onChange={(e) => set({ subtitle: { ...(step.subtitle || {}), src: e.target.value } })} />
              </Field>
              <Field title="字幕偏移 offsetMs">
                <input type="number" min={0} max={600000} style={input} value={Number(step.subtitle?.offsetMs) || 0}
                  onChange={(e) => set({ subtitle: { ...(step.subtitle || {}), offsetMs: Math.max(0, Number(e.target.value) || 0) } })} />
              </Field>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
              <Field title="Multi-segment subtitle.mode">
                <select style={input} value={String(step.subtitle?.mode || "off")} onChange={(e) => {
                  const mode = e.target.value;
                  if (mode === "off") { const sub = { ...(step.subtitle || {}) }; delete sub.mode; set({ subtitle: sub }); }
                  else set({ subtitle: { ...(step.subtitle || {}), mode } });
                }}>
                  <option value="off">off (text/src)</option>
                  <option value="explicit">explicit (segments)</option>
                  <option value="asr">asr (transcribe)</option>
                  <option value="tts">tts (split narration)</option>
                </select>
              </Field>
              {String(step.subtitle?.mode || "") === "asr" && (
                <Field title="Transcriber asrEngine">
                  <select style={input} value={String(step.subtitle?.asrEngine || "local")} onChange={(e) => set({ subtitle: { ...(step.subtitle || {}), asrEngine: e.target.value } })}>
                    <option value="local">local (SenseVoice+fsmn-vad)</option>
                    <option value="mock">mock (tests)</option>
                    <option value="cloud">cloud (glm-asr-2512)</option>
                  </select>
                </Field>
              )}
            </div>
            {String(step.subtitle?.mode || "") === "asr" && (
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
                <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11 }}>
                  <input type="checkbox" checked={step.subtitle?.alignAi === true} onChange={(e) => set({ subtitle: { ...(step.subtitle || {}), alignAi: e.target.checked || undefined } })} />
                  AI correction alignAi (span-checked, falls back)
                </label>
                <Field title="Hotwords" hint="comma separated">
                  <input style={input} value={String(step.subtitle?.hotwords || "")} placeholder="product, terms"
                    onChange={(e) => set({ subtitle: { ...(step.subtitle || {}), hotwords: e.target.value } })} />
                </Field>
              </div>
            )}
            {String(step.subtitle?.mode || "") === "explicit" && (
              <SegmentsEditor value={Array.isArray(step.subtitle?.segments) ? step.subtitle.segments : []}
                language={activeLanguage} baseLanguage={scene.baseLanguage || "zh-CN"}
                onChange={(segs) => set({ subtitle: { ...(step.subtitle || {}), segments: segs.length ? segs : undefined } })} />
            )}
            {String(step.action || "") === "media" && String(step.kind || "image") === "video" && Array.isArray(step.subtitle?.segments) && step.subtitle.segments.length > 0 && (
              <SubtitleReview projectId={projectId} src={String(step.src || "")} segments={step.subtitle.segments}
                onChange={(segs) => set({ subtitle: { ...(step.subtitle || {}), segments: segs } })} />
            )}
            {(String(step.subtitle?.mode || "") === "explicit" || String(step.subtitle?.mode || "") === "asr") && (
              <Field title="Cue placement position" hint="generated videos default to top (avoids watermark)">
                <select style={input} value={String(step.subtitle?.position || "top")} onChange={(e) => set({ subtitle: { ...(step.subtitle || {}), position: e.target.value } })}>
                  <option value="top">top</option>
                  <option value="bottom">bottom</option>
                </select>
              </Field>
            )}
            {String(step.kind || "image") === "video" && (
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11 }}>
                <input type="checkbox" checked={step.loop === true} onChange={(e) => (e.target.checked ? set({ loop: true }) : unset("loop"))} />
                视频短于旁白时循环 loop（默认 freeze 最后一帧）
              </label>
            )}
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11 }}>
              <input type="checkbox" checked={step.capture === true} onChange={(e) => (e.target.checked ? set({ capture: true }) : unset("capture"))} />
              强制浏览器 overlay 捕获 capture（跳过 segment prepass）
            </label>
            <div style={{ ...muted, fontSize: 10.5 }}>图片/视频媒体短于旁白时 freeze 最后一帧；audio 会从工程 assets/（或远程）抽取并混入合成音频，video 会替换该段时间轴并保留源音轨（重新编码）；src 必须是工程 assets/ 下的相对路径或 http(s) URL（远程会缓存原文件）。</div>
          </div>
        )}

        {(action === "script" || action === "dynamic") && (
          <div style={{ ...section, borderColor: "rgba(99,102,241,.35)", background: "rgba(99,102,241,.04)" }}>
            <div style={row}>
              <strong style={{ fontSize: 11.5 }}>{action === "dynamic" ? "动态步骤 dynamic" : "外部脚本 script"}</strong>
              <span style={{ ...muted, fontSize: 10.5 }}>{action === "dynamic" ? "运行时 resolver 返回 Step[]；P1a 不生成动态旁白" : "工程内 scripts/*.mjs；一个模块可导出多个函数"}</span>
              <div style={{ flex: 1 }} />
              <button type="button" style={smallBtn} title="刷新 scripts 列表和信任 hash" onClick={() => void loadScripts()}>⟳ 刷新</button>
            </div>
            {scriptTrust && (
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 10.5,
                color: scriptTrust.trusted ? "#16a34a" : "#b45309" }}>
                <span>{scriptTrust.trusted ? "✓ 已授权运行脚本" : scriptTrust.changed ? "⚠ 脚本已变更，需重新授权" : "⚠ 尚未授权运行脚本"}</span>
                <span style={{ ...muted }}>{scriptFiles.length} 个文件 · hash {String(scriptTrust.currentHash).slice(0, 10)}</span>
                <div style={{ flex: 1 }} />
                {scriptDir && <button type="button" style={smallBtn} title="复制脚本目录路径，用外部编辑器创建/修改 .mjs" onClick={() => { void navigator.clipboard?.writeText(scriptDir); setScriptMsg("脚本目录路径已复制"); }}>复制目录</button>}
                <button type="button" style={{ ...smallBtn, color: scriptTrust.trusted ? "#b45309" : "#16a34a" }} disabled={trustBusy} onClick={() => void toggleTrust()}>
                  {trustBusy ? "处理中…" : scriptTrust.trusted ? "撤销脚本授权" : "允许运行脚本"}
                </button>
              </div>
            )}
            {scriptMsg && <div style={{ fontSize: 10.5, color: "#b45309" }}>{scriptMsg}</div>}
            <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1.4fr) minmax(0,0.8fr)", gap: 6 }}>
              <Field title="模块 module" hint="scripts/*.mjs">
                <div style={{ display: "flex", gap: 4 }}>
                  <select style={input} value={String(step.module || "")} onChange={(e) => (e.target.value ? set({ module: e.target.value }) : unset("module"))}>
                    <option value="">选择脚本…</option>
                    {scriptFiles.map((f) => <option key={f.path} value={f.path}>{f.path}</option>)}
                    {step.module && !scriptFiles.some((f) => f.path === step.module) && <option value={String(step.module)}>⚠ 缺失：{String(step.module)}</option>}
                  </select>
                  {step.module && <button type="button" style={smallBtn} title="内置 CodeMirror 编辑脚本；保存后信任失效" onClick={() => setEditingScript(String(step.module))}>编辑</button>}
                </div>
              </Field>
              <Field title="导出函数 entry" hint="缺省 default / run">
                <input style={input} value={String(step.entry || "")} placeholder="login / default" onChange={(e) => (e.target.value ? set({ entry: e.target.value }) : unset("entry"))} />
              </Field>
            </div>
            {scriptFiles.length === 0 && <div style={{ ...muted, fontSize: 10.5 }}>工程还没有 scripts/*.mjs。P0 请用外部编辑器在脚本目录创建（P1 提供内置编辑器）。</div>}
            {action === "dynamic" && (
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <button type="button" style={smallBtn} disabled={resolvedBusy} onClick={() => void loadResolved()}>{resolvedBusy ? "读取中…" : "查看最近解析结果"}</button>
                {resolvedPreview && <button type="button" style={smallBtn} disabled={resolvedBusy} onClick={() => void applyResolved()}>{resolvedBusy ? "处理中…" : "固化到 scene.json"}</button>}
                <span style={{ ...muted, fontSize: 10.5 }}>只读 resolved-steps.json（不写回 scene.json）</span>
              </div>
            )}
            {resolvedPreview && <pre style={{ margin: 0, maxHeight: 220, overflow: "auto", fontSize: 10.5, lineHeight: 1.4, background: "rgba(0,0,0,.18)", border: "1px solid var(--border)", borderRadius: 4, padding: 8, whiteSpace: "pre-wrap" }}>{resolvedPreview}</pre>}
            {action === "dynamic" && <div style={{ ...muted, fontSize: 10.5 }}>resolver 签名 <code>export async function run(ctx) {"{ return { steps: [...] } }"}</code>；P1a 返回步骤可执行，但动态旁白 TTS 尚未支持。</div>}
            <Field title="参数 args（JSON；支持 {{vars.x}} / {{target.url}} 递归插值）">
              <ScriptArgsEditor value={step.args} onChange={(v) => set({ args: v })} />
            </Field>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
              <Field title="超时 timeoutMs" hint="1000..600000，默认 120000">
                <input type="number" style={input} value={Number(step.timeoutMs) || 120000} onChange={(e) => set({ timeoutMs: Number(e.target.value) || 120000 })} />
              </Field>
              {action === "dynamic" ? (
                <Field title="最多步骤 maxSteps" hint="1..50，默认 20">
                  <input type="number" min={1} max={50} style={input} value={Number(step.maxSteps) || 20} onChange={(e) => set({ maxSteps: Math.max(1, Math.min(50, Number(e.target.value) || 20)) })} />
                </Field>
              ) : (
                <Field title="dryrun 策略 check">
                  <select style={input} value={String(step.check || "run")} onChange={(e) => set({ check: e.target.value })}>
                    <option value="run">run（执行并检查）</option>
                    <option value="skip">skip（预演跳过）</option>
                  </select>
                </Field>
              )}
            </div>
          </div>
        )}

        {editingScript && (
          <ScriptEditor projectId={projectId} path={editingScript}
            onClose={() => setEditingScript("")}
            onSaved={() => { setScriptMsg("脚本已保存；信任已失效，请重新授权"); void loadScripts(); }}
          />
        )}

        {/* narration + pacing */}
        <Field title={`旁白 narration · ${languageLabel(activeLanguage)}（约 ${narrationSec.toFixed(1)}s）`} hint={isBaseLanguage ? "源语言" : `翻译；留空回退源语言（${languageLabel(baseLanguage)}）`}>
          <textarea style={{ ...input, height: 54, resize: "vertical" }} value={narrationText} onChange={(e) => setLocalized("narration", e.target.value)}
            placeholder={isBaseLanguage ? "一句话说明这个动作（≤2 句 / 40 字）" : `输入 ${languageLabel(activeLanguage)} 翻译；留空使用 ${languageLabel(baseLanguage)} 原文`} />
          {!isBaseLanguage && (
            <div style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 10.5, color: "var(--text-muted)" }}>
              <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>源：{sourceNarration || "—"}</span>
              {sourceNarration && <button type="button" style={smallBtn} title="把基础语言旁白填入当前语言的翻译，之后再改词" onClick={() => setLocalized("narration", sourceNarration)}>复制源旁白</button>}
            </div>
          )}
        </Field>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(4,minmax(0,1fr))", gap: 6 }}>
          <Field title="步前停留 preMs"><input type="number" style={input} value={Number(step.pace?.preMs) || 0} onChange={(e) => set({ pace: { ...(step.pace || {}), preMs: Number(e.target.value) } })} /></Field>
          <Field title="步后停留 postMs"><input type="number" style={input} value={Number(step.pace?.postMs) || 0} onChange={(e) => set({ pace: { ...(step.pace || {}), postMs: Number(e.target.value) } })} /></Field>
          <Field title="条件 when" hint="留空=总是">
            <input list="demo-when-vars" style={input} placeholder="vars.appName / !vars.x" value={String(step.when || "")} onChange={(e) => (e.target.value ? set({ when: e.target.value }) : unset("when"))} />
            <datalist id="demo-when-vars">
              {vars.map((v) => <option key={v} value={`vars.${v}`} />)}
              {vars.map((v) => <option key={`!${v}`} value={`!vars.${v}`} />)}
            </datalist>
          </Field>
          <Field title="自动截图 shot"><label style={{ fontSize: 11 }}><input type="checkbox" checked={step.shot !== false} onChange={(e) => set({ shot: e.target.checked })} /> 开启</label></Field>
        </div>
      </div>

      {/* presentation */}
      <div style={section}>
        <div style={row}><strong style={{ fontSize: 11.5 }}>覆盖层 overlay</strong><span style={{ fontSize: 10.5, color: "var(--text-muted)" }}>旁白更长时自动延长</span></div>
        <OverlayEditor overlay={step.overlay} onChange={(next) => (next ? set({ overlay: next }) : unset("overlay"))} />
      </div>

      <div style={section}>
        <div style={row}><strong style={{ fontSize: 11.5 }}>特效 fx</strong><span style={{ fontSize: 10.5, color: "var(--text-muted)" }}>聚光/聚焦环/压暗/撒花</span></div>
        <FxEditor fx={step.fx} onChange={(next) => (next && next.length ? set({ fx: next }) : unset("fx"))} />
      </div>

      <div style={section}>
        <div style={row}>
          <strong style={{ fontSize: 11.5 }}>{translateUiText("打标 annotate")}</strong>
          <span style={{ fontSize: 10.5, color: "var(--text-muted)" }}>{translateUiText("元素锚定编号标注 / 图例 / 结论卡")}</span>
        </div>
        <AnnotateEditor annotate={step.annotate} onChange={(next) => (next ? set({ annotate: next }) : unset("annotate"))} />
      </div>

      <div style={section}>
        <div style={row}>
          <strong style={{ fontSize: 11.5 }}>运镜 camera</strong>
          <span style={{ fontSize: 10.5, color: "var(--text-muted)" }}>后期 zoompan，不改页面</span>
          <div style={{ flex: 1 }} />
          <label style={{ fontSize: 11 }}><input type="checkbox" checked={!!step.camera} onChange={(e) => (e.target.checked ? set({ camera: { scale: 1.35, durationMs: 900, holdMs: 1200 } }) : unset("camera"))} /> 启用</label>
        </div>
        {step.camera && (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(4,minmax(0,1fr))", gap: 6 }}>
            <div style={{ gridColumn: "1 / -1" }}><Field title="焦点 selector（可选）"><input style={input} value={String(step.camera.selector || "")} onChange={(e) => set({ camera: { ...step.camera, selector: e.target.value || undefined } })} /></Field></div>
            <Field title="缩放 scale"><input type="number" step="0.05" min="1" max="4" style={input} value={Number(step.camera.scale) || 1.35} onChange={(e) => set({ camera: { ...step.camera, scale: Number(e.target.value) } })} /></Field>
            <Field title="淡入 ms"><input type="number" style={input} value={Number(step.camera.durationMs) || 900} onChange={(e) => set({ camera: { ...step.camera, durationMs: Number(e.target.value) } })} /></Field>
            <Field title="保持 ms"><input type="number" style={input} value={Number(step.camera.holdMs) || 1200} onChange={(e) => set({ camera: { ...step.camera, holdMs: Number(e.target.value) } })} /></Field>
          </div>
        )}
      </div>

      {/* step-scoped privacy masks */}
      <div style={{ ...section, borderColor: "rgba(220,38,38,.25)" }}>
        <div style={row}>
          <strong style={{ fontSize: 11.5 }}>隐私打码 · 本步</strong>
          <span style={{ fontSize: 10.5, color: "var(--text-muted)" }}>只在此步骤执行/停留/截图期间启用</span>
          <div style={{ flex: 1 }} />
          <button type="button" style={smallBtn} onClick={() => setRedact([...(Array.isArray(step.redact) ? step.redact : []), { selector: "", mode: "mosaic", blocks: 12, color: "#111111" }])}>＋ 添加本步规则</button>
        </div>
        <div style={{ ...muted, fontSize: 10.5 }}>场景级规则可在「导出 → 隐私打码」里填步骤 name/id 过滤；这里定义只属于当前 step 的规则。</div>
        {(Array.isArray(step.redact) ? step.redact : []).map((r: any, ri: number) => (
          <div key={ri} style={{ border: "1px solid var(--border)", borderRadius: 8, padding: 7, display: "flex", flexDirection: "column", gap: 5 }}>
            <div style={{ display: "flex", gap: 5, alignItems: "center" }}>
              <input style={{ ...input, flex: 1 }} placeholder="CSS selector, e.g. img.avatar" value={String(r?.selector || "")}
                onChange={(e) => { const next = [...(step.redact || [])]; next[ri] = { ...next[ri], selector: e.target.value }; setRedact(next); }} />
              <button type="button" style={{ ...smallBtn, color: "#dc2626" }} title="删除本步打码规则"
                onClick={() => setRedact((step.redact || []).filter((_: any, j: number) => j !== ri))}>✕</button>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) 64px 76px", gap: 5 }}>
              <select style={input} value={String(r?.mode || "mosaic")}
                onChange={(e) => { const next = [...(step.redact || [])]; next[ri] = { ...next[ri], mode: e.target.value }; setRedact(next); }}>
                <option value="mosaic">mosaic</option><option value="blur">blur</option><option value="cover">cover</option>
              </select>
              <input type="number" min={4} max={64} style={input} title="mosaic 像素块" value={Number(r?.blocks) || 12}
                onChange={(e) => { const next = [...(step.redact || [])]; next[ri] = { ...next[ri], blocks: Number(e.target.value) || 12 }; setRedact(next); }} />
              <input style={input} title="颜色" value={String(r?.color || "#111111")}
                onChange={(e) => { const next = [...(step.redact || [])]; next[ri] = { ...next[ri], color: e.target.value }; setRedact(next); }} />
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(5,minmax(0,1fr)) auto", gap: 4, alignItems: "center" }}>
              {([['x','x'],['y','y'],['width','w'],['height','h']] as const).map(([k,label]) => (
                <input key={k} type="number" min={0} max={100} style={input} title={`区域 ${label}（%）`} placeholder={label}
                  value={Math.round(Number(r?.region?.[k] ?? (k === "width" || k === "height" ? 1 : 0)) * 100)}
                  onChange={(e) => {
                    const next = [...(step.redact || [])];
                    const cur = next[ri]?.region || { x: 0, y: 0, width: 1, height: 1 };
                    next[ri] = { ...next[ri], region: { ...cur, [k]: Math.max(0, Math.min(1, (Number(e.target.value) || 0) / 100)) } };
                    setRedact(next);
                  }} />
              ))}
              <input type="number" min={0} max={200} style={input} title="区域 padding（px）" placeholder="pad" value={Number(r?.region?.padding) || 0}
                onChange={(e) => { const next = [...(step.redact || [])]; next[ri] = { ...next[ri], region: { ...(next[ri]?.region || { x: 0, y: 0, width: 1, height: 1 }), padding: Math.max(0, Number(e.target.value) || 0) } }; setRedact(next); }} />
              <button type="button" style={smallBtn} title="恢复全元素" onClick={() => { const next = [...(step.redact || [])]; const copy = { ...next[ri] }; delete copy.region; next[ri] = copy; setRedact(next); }}>全</button>
            </div>
          </div>
        ))}
        {!Array.isArray(step.redact) || !step.redact.length ? <div style={{ ...muted, fontSize: 10.5 }}>本步骤没有专属打码规则。</div> : null}
      </div>

      {/* guard/expect gates (shared vocabulary with the runner) */}
      <div style={section}>
        <GatesEditor
          step={step}
          surface={scene.surface === "desktop" ? "desktop" : "browser"}
          onChange={(patch) => set(patch)}
          onUnset={unset}
        />
      </div>

      {/* insert after */}
      <div style={{ ...row, borderTop: "1px dashed var(--border)", paddingTop: 8 }}>
        <select style={{ ...input, width: 190 }} value="" onChange={(e) => { if (e.target.value) onInsertAfter(e.target.value); }}>
          <option value="">＋ 在此步后插入动作…</option>
          {ACTIONS.map((a) => <option key={a.action} value={a.action}>{a.label}</option>)}
        </select>
        <select style={{ ...input, width: 170 }} value="" onChange={(e) => { if (e.target.value) onTemplateAfter(e.target.value); }}>
          <option value="">＋ 插入演示组件…</option>
          {STEP_TEMPLATES.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
      </div>
    </div>
  );
}
