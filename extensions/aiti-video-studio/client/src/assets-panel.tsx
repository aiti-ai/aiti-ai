/**
 * assets-panel — project asset workbench (thumbnails, usage, preview, upload,
 * replace, trim, delete-with-reference-check).
 *
 * The list comes from GET /projects/assets; thumbnails are rendered lazily by
 * ffmpeg and cached server-side. Deleting a referenced asset requires an explicit
 * force flag, so scene.json never silently points at a missing file.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { apiUrl } from "./host-shim";
import { translateUiText } from "./ui-i18n";

const API = "/api/extensions/aiti-video-studio";

interface AssetRow {
  path: string; name: string; size: number; mtimeMs: number;
  kind: "image" | "audio" | "video" | "subtitle" | "other";
  usage: number[];
  readOnly?: boolean;
}

const KIND_LABEL: Record<string, string> = { image: "图片", audio: "音频", video: "视频", subtitle: "字幕", other: "其他" };
const KIND_ICON: Record<string, string> = { image: "🖼", audio: "🎵", video: "🎞", subtitle: "🅢", other: "📄" };

function fmtBytes(n: number): string {
  if (!n) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

const btn: React.CSSProperties = {
  fontSize: 11.5, padding: "3px 8px", borderRadius: 7, border: "1px solid var(--border)",
  background: "transparent", color: "var(--text)", cursor: "pointer",
};
const input: React.CSSProperties = {
  fontSize: 11.5, padding: "5px 7px", borderRadius: 7, border: "1px solid var(--border)",
  background: "var(--bg)", color: "var(--text)", width: "100%", boxSizing: "border-box",
};
const muted: React.CSSProperties = { color: "var(--text-muted,#6b7280)" };

async function jsonApi<T = any>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(apiUrl(API + path), init);
  return (await r.json().catch(() => null)) as T;
}

export function AssetsPanel({ projectId, sceneText, selectedStep, onUse }: {
  projectId: string;
  sceneText: string;
  selectedStep: number | null;
  onUse: (path: string, kind: AssetRow["kind"]) => void;
}) {
  const [rows, setRows] = useState<AssetRow[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | AssetRow["kind"]>("all");
  const [search, setSearch] = useState("");
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(false);
  const [replaceTarget, setReplaceTarget] = useState<string | null>(null);
  const [deleteRefs, setDeleteRefs] = useState<number[] | null>(null);
  const [durationMs, setDurationMs] = useState(0);
  const [trimOpen, setTrimOpen] = useState(false);
  const [trimStart, setTrimStart] = useState("0");
  const [trimEnd, setTrimEnd] = useState("1");
  const uploadRef = useRef<HTMLInputElement | null>(null);
  const replaceRef = useRef<HTMLInputElement | null>(null);

  const sceneObj = useMemo(() => { try { return JSON.parse(sceneText); } catch { return null; } }, [sceneText]);
  const current = rows.find((r) => r.path === selected) || null;

  const load = async (keep?: string | null) => {
    if (!projectId) { setRows([]); return; }
    setLoading(true); setErr("");
    try {
      const d = await jsonApi<{ ok: boolean; assets?: AssetRow[]; error?: string }>(`/projects/assets?project=${encodeURIComponent(projectId)}`); // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths
      if (!d?.ok) throw new Error(d?.error || "load failed");
      const next = d.assets || [];
      setRows(next);
      const target = keep === undefined ? selected : keep;
      setSelected(target && next.some((r) => r.path === target) ? target : null);
    } catch (e) { setErr(String((e as Error).message || e)); }
    finally { setLoading(false); }
  };

  useEffect(() => { setSelected(null); setDurationMs(0); setMsg(""); setErr(""); void load(null); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [projectId]);
  useEffect(() => { setDurationMs(0); setTrimOpen(false); setDeleteRefs(null); }, [selected]);

  const visible = rows.filter((r) => (filter === "all" || r.kind === filter)
    && (!search.trim() || r.path.toLowerCase().includes(search.trim().toLowerCase())));
  const totalBytes = rows.reduce((n, r) => n + r.size, 0);
  const unused = rows.filter((r) => !r.usage.length).length;

  const assetUrl = (path: string) => apiUrl(`${API}/projects/asset?project=${encodeURIComponent(projectId)}&path=${encodeURIComponent(path)}`); // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths // url-path-ok: project-relative asset/script path resolved inside the project dir
  const thumbUrl = (path: string) => apiUrl(`${API}/projects/asset-thumb?project=${encodeURIComponent(projectId)}&path=${encodeURIComponent(path)}&w=240`); // url-path-ok: project-relative asset/script path resolved inside the project dir

  const upload = async (file: File) => {
    setMsg(""); setErr("");
    try {
      const r = await fetch(apiUrl(`${API}/projects/assets?project=${encodeURIComponent(projectId)}&name=${encodeURIComponent(file.name)}`), { method: "POST", body: file }); // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths
      const d = await r.json().catch(() => null);
      if (!d?.ok) throw new Error(d?.error || `upload failed (${r.status})`);
      setMsg(`已上传 ${d.path}`);
      await load(d.path);
    } catch (e) { setErr(String((e as Error).message || e)); }
  };

  const replace = async (file: File) => {
    if (!replaceTarget) return;
    setMsg(""); setErr("");
    try {
      const r = await fetch(apiUrl(`${API}/projects/assets/replace?project=${encodeURIComponent(projectId)}&path=${encodeURIComponent(replaceTarget)}`), { method: "POST", body: file }); // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths // url-path-ok: project-relative asset/script path resolved inside the project dir
      const d = await r.json().catch(() => null);
      if (!d?.ok) throw new Error(d?.error || `replace failed (${r.status})`);
      setMsg(`已替换 ${replaceTarget}`);
      await load(replaceTarget);
    } catch (e) { setErr(String((e as Error).message || e)); }
  };

  const doDelete = async (force = false) => {
    if (!current) return;
    setMsg(""); setErr("");
    try {
      const d = await jsonApi<{ ok: boolean; error?: string; refs?: number[]; trashedTo?: string }>("/projects/assets/delete", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ project: projectId, path: current.path, scene: sceneObj, force }),
      });
      if (!d?.ok) {
        if (d?.refs?.length) { setDeleteRefs(d.refs); setMsg(""); return; }
        throw new Error(d?.error || "delete failed");
      }
      setDeleteRefs(null);
      setMsg(`已删除 ${current.path} → ${d.trashedTo || "trash"}`);
      await load(null);
    } catch (e) { setErr(String((e as Error).message || e)); }
  };

  const doTrim = async () => {
    if (!current) return;
    setMsg(""); setErr("");
    try {
      const d = await jsonApi<{ ok: boolean; error?: string; path?: string }>("/projects/assets/trim", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ project: projectId, path: current.path, startMs: Math.round(Number(trimStart) * 1000), endMs: Math.round(Number(trimEnd) * 1000) }),
      });
      if (!d?.ok) throw new Error(d?.error || "trim failed");
      setMsg(`已生成 ${d.path}`);
      setTrimOpen(false);
      await load(d.path || null);
    } catch (e) { setErr(String((e as Error).message || e)); }
  };

  const copy = async (text: string) => {
    try { await navigator.clipboard?.writeText(text); setMsg(`已复制 ${text}`); }
    catch { setMsg(`路径：${text}`); }
  };

  if (!projectId) return <div style={{ ...muted, fontSize: 12, padding: 12 }}>先选择一个工程。</div>;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
        <input style={{ ...input, width: 180 }} placeholder="搜索资产…" value={search} onChange={(e) => setSearch(e.target.value)} />
        {([["all", "全部"], ["image", "图片"], ["audio", "音频"], ["video", "视频"], ["subtitle", "字幕"], ["other", "其他"]] as const).map(([k, label]) => (
          <button key={k} type="button" onClick={() => setFilter(k)}
            style={{ ...btn, background: filter === k ? "rgba(99,102,241,.14)" : "transparent", borderColor: filter === k ? "rgba(99,102,241,.45)" : "var(--border)" }}>
            {label}{k === "all" ? ` ${rows.length}` : ""}
          </button>
        ))}
        <div style={{ flex: 1 }} />
        <span style={{ ...muted, fontSize: 10.5 }}>{translateUiText(`${rows.length} 个 · ${fmtBytes(totalBytes)} · 未引用 ${unused}`)}</span>
        <input ref={uploadRef} type="file" style={{ display: "none" }} accept=".png,.jpg,.jpeg,.webp,.gif,.svg,.mp4,.webm,.mov,.m4a,.mp3,.wav,.ogg,.flac,.srt,.vtt"
          onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); e.currentTarget.value = ""; }} />
        <input ref={replaceRef} type="file" style={{ display: "none" }} accept=".png,.jpg,.jpeg,.webp,.gif,.svg,.mp4,.webm,.mov,.m4a,.mp3,.wav,.ogg,.flac,.srt,.vtt"
          onChange={(e) => { const f = e.target.files?.[0]; if (f) void replace(f); e.currentTarget.value = ""; }} />
        <button type="button" style={{ ...btn, borderColor: "rgba(99,102,241,.5)", color: "var(--primary,#6366f1)" }} onClick={() => uploadRef.current?.click()}>＋ 上传资产</button>
        <button type="button" style={btn} disabled={loading} onClick={() => void load()}>{loading ? "刷新中…" : "⟳ 刷新"}</button>
      </div>

      {(msg || err) && (
        <div style={{ fontSize: 11, color: err ? "#dc2626" : "#16a34a", background: err ? "rgba(220,38,38,.06)" : "rgba(22,163,74,.07)", border: `1px solid ${err ? "rgba(220,38,38,.25)" : "rgba(22,163,74,.25)"}`, borderRadius: 8, padding: "5px 8px" }}>
          {translateUiText(err || msg)}
        </div>
      )}

      {!rows.length && !loading && (
        <div style={{ ...muted, fontSize: 12, padding: 16, border: "1px dashed var(--border)", borderRadius: 10, textAlign: "center" }}>
          还没有资产。上传图片/音频/视频/字幕，或在步骤检查器里上传。
        </div>
      )}

      <div style={{ display: "grid", gridTemplateColumns: current ? "minmax(0,1fr) minmax(250px, 330px)" : "1fr", gap: 10, alignItems: "start" }}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(132px,1fr))", gap: 8 }}>
          {visible.map((r) => {
            const active = selected === r.path;
            return (
              <button key={r.path} type="button" onClick={() => setSelected(active ? null : r.path)} title={r.path}
                style={{ textAlign: "left", padding: 0, border: `1px solid ${active ? "rgba(99,102,241,.65)" : "var(--border)"}`, borderRadius: 10, overflow: "hidden", background: active ? "rgba(99,102,241,.07)" : "var(--bg)", cursor: "pointer", display: "flex", flexDirection: "column", minWidth: 0 }}>
                <div style={{ height: 74, background: "rgba(0,0,0,.06)", display: "flex", alignItems: "center", justifyContent: "center", overflow: "hidden", position: "relative" }}>
                  {r.kind === "image" || r.kind === "audio" || r.kind === "video"
                    ? <img src={thumbUrl(r.path)} alt="" loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                    : <span style={{ fontSize: 26 }}>{KIND_ICON[r.kind]}</span>}
                  {r.usage.length > 0 && <span style={{ position: "absolute", top: 4, right: 4, fontSize: 9.5, padding: "1px 5px", borderRadius: 999, background: "rgba(99,102,241,.9)", color: "#fff" }}>×{r.usage.length}</span>}
                  {r.readOnly && <span title={translateUiText("来自只读共享目录")} style={{ position: "absolute", bottom: 4, left: 4, fontSize: 9, padding: "1px 5px", borderRadius: 999, background: "rgba(0,0,0,.55)", color: "#fff" }}>共享</span>}
                </div>
                <div style={{ padding: "5px 7px 6px", display: "flex", flexDirection: "column", gap: 1, minWidth: 0 }}>
                  <span style={{ fontSize: 11, fontWeight: 550, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.name}</span>
                  <span style={{ ...muted, fontSize: 9.5 }}>{translateUiText(`${KIND_LABEL[r.kind]} · ${fmtBytes(r.size)}${r.usage.length ? ` · 步骤 ${r.usage.map((i) => i + 1).join(",")}` : ""}`)}</span>
                </div>
              </button>
            );
          })}
        </div>

        {current && (
          <div style={{ border: "1px solid var(--border)", borderRadius: 10, padding: 10, display: "flex", flexDirection: "column", gap: 8, background: "rgba(0,0,0,.015)", position: "sticky", top: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <strong style={{ fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{current.name}</strong>
              <div style={{ flex: 1 }} />
              <button type="button" style={btn} onClick={() => setSelected(null)}>✕</button>
            </div>
            <div style={{ maxHeight: 190, overflow: "hidden", borderRadius: 7, background: "#000", display: "flex", alignItems: "center", justifyContent: "center" }}>
              {current.kind === "image" && <img src={assetUrl(current.path)} alt="" style={{ maxWidth: "100%", maxHeight: 190, objectFit: "contain" }} />}
              {current.kind === "video" && <video controls muted playsInline src={assetUrl(current.path)} style={{ width: "100%", maxHeight: 190 }} onLoadedMetadata={(e) => setDurationMs((e.currentTarget.duration || 0) * 1000)} />}
              {current.kind === "audio" && <audio controls src={assetUrl(current.path)} style={{ width: "100%" }} onLoadedMetadata={(e) => setDurationMs((e.currentTarget.duration || 0) * 1000)} />}
              {current.kind === "subtitle" && <div style={{ color: "#e5e7eb", fontSize: 11, padding: 12 }}>字幕文件 · 在步骤检查器里配置 offsetMs</div>}
              {current.kind === "other" && <div style={{ color: "#e5e7eb", fontSize: 11, padding: 12 }}>无预览</div>}
            </div>
            <div style={{ ...muted, fontSize: 10.5, lineHeight: 1.5, wordBreak: "break-all" }}>
              <div>{current.path}</div>
              <div>{fmtBytes(current.size)} · {new Date(current.mtimeMs).toLocaleString()}</div>
              <div>{current.usage.length ? `引用步骤：${current.usage.map((i) => i + 1).join(", ")}` : "未被 scene.json 引用"}</div>
              {current.readOnly && <div style={{ color: "#d97706" }}>{translateUiText("来自只读共享目录（共享素材不可替换/裁剪/删除）")}</div>}
            </div>
            <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
              <button type="button" style={btn} onClick={() => void copy(current.path)}>复制路径</button>
              {current.kind === "image" || current.kind === "audio" || current.kind === "video" ? (
                <button type="button" style={btn} title="把 src 填入当前选中的 media 步骤；否则追加一个 media 步骤" onClick={() => onUse(current.path, current.kind)}>
                  {selectedStep !== null ? "填入当前步骤" : "追加媒体步骤"}
                </button>
              ) : current.kind === "subtitle" ? (
                <span style={{ ...muted, fontSize: 10, alignSelf: "center" }}>字幕请用检查器配置</span>
              ) : null}
              {!current.readOnly && (
                <button type="button" style={btn} onClick={() => { setReplaceTarget(current.path); replaceRef.current?.click(); }}>替换</button>
              )}
              {!current.readOnly && (current.kind === "audio" || current.kind === "video") && (
                <button type="button" style={btn} onClick={() => {
                  setTrimOpen((v) => !v);
                  setTrimStart("0");
                  setTrimEnd(String(Math.max(0.1, (durationMs || 3000) / 1000)));
                }}>裁剪</button>
              )}
            </div>

            {trimOpen && !current.readOnly && (
              <div style={{ display: "flex", flexDirection: "column", gap: 5, borderTop: "1px solid var(--border)", paddingTop: 7 }}>
                <span style={{ fontSize: 10.5, ...muted }}>裁剪为新的 assets/ 文件（秒；{durationMs ? `原长 ${(durationMs / 1000).toFixed(2)}s` : "时长加载中"}）</span>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 5 }}>
                  <label style={{ fontSize: 10 }}>开始<input style={input} type="number" min={0} step={0.1} value={trimStart} onChange={(e) => setTrimStart(e.target.value)} /></label>
                  <label style={{ fontSize: 10 }}>结束<input style={input} type="number" min={0} step={0.1} value={trimEnd} onChange={(e) => setTrimEnd(e.target.value)} /></label>
                </div>
                <button type="button" style={{ ...btn, borderColor: "rgba(99,102,241,.5)" }} onClick={() => void doTrim()}>生成裁剪副本</button>
              </div>
            )}

            {!current.readOnly && (
              <div style={{ borderTop: "1px solid var(--border)", paddingTop: 7, display: "flex", flexDirection: "column", gap: 5 }}>
                {deleteRefs ? (
                  <>
                    <span style={{ fontSize: 10.5, color: "#d97706" }}>{`仍被步骤 ${deleteRefs.map((i) => i + 1).join(", ")} 引用。删除后这些步骤会失效。`}</span>
                    <div style={{ display: "flex", gap: 5 }}>
                      <button type="button" style={{ ...btn, color: "#dc2626", borderColor: "rgba(220,38,38,.4)" }} onClick={() => void doDelete(true)}>仍要删除</button>
                      <button type="button" style={btn} onClick={() => setDeleteRefs(null)}>取消</button>
                    </div>
                  </>
                ) : (
                  <button type="button" style={{ ...btn, color: "#dc2626", borderColor: "rgba(220,38,38,.3)" }} onClick={() => void doDelete(false)}>删除（进回收站）</button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
