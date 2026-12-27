/**
 * runs-panel — artifacts table + preview (video / GIF / waveform / subtitles / report)
 * with waveform click-to-seek and clip extraction.
 */
import { Fragment, useEffect, useRef, useState } from "react";
import { apiUrl } from "./host-shim";
import { languageLabel } from "../../shared/languages";
import { translateUiText } from "./ui-i18n";
import { SceneAskBar } from "./scene-ask";
import { uiConfirm, uiPrompt } from "@aiti-ai/ext-shared/ui-dialogs";

export interface RunRow {
  runId: string; hasVideo: boolean; hasMp4: boolean; hasTimeline: boolean;
  hasVtt?: boolean; hasReport?: boolean; hasWaveform?: boolean; formats?: string[]; language?: string | null; startedAt: number;
}

interface Props {
  projectId: string;
  compact?: boolean;
  runs: RunRow[];
  preview: { runId: string; file: string } | null;
  setPreview: (p: { runId: string; file: string } | null) => void;
  onRefresh: () => Promise<void> | void;
  setMsg: (m: { kind: string; text: string } | null) => void;
  projectName?: string;
  /** "@ AI" ask bar preferences (feature values owned by app.tsx). */
  askPrefs?: { draftMode: boolean; pinnedEnabled: boolean; steer?: boolean };
}

const API = "/api/extensions/aiti-video-studio";
const input: Record<string, string | number> = {
  padding: "4px 7px", borderRadius: 7, border: "1px solid var(--border)", background: "var(--bg)",
  color: "var(--text)", fontSize: 12, minWidth: 0, boxSizing: "border-box",
};
const btn: Record<string, string | number> = {
  padding: "3px 8px", borderRadius: 6, border: "1px solid var(--border)", background: "var(--bg)",
  color: "var(--text)", cursor: "pointer", fontSize: 11, lineHeight: 1.35,
};
const card: Record<string, string | number> = { border: "1px solid var(--border)", borderRadius: 10, padding: 8, background: "var(--bg)" };
const muted: Record<string, string> = { color: "var(--text-muted)" };

async function api<T = any>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(apiUrl(API + path), init);
  return (await r.json().catch(() => null)) as T;
}
const post = <T = any>(path: string, body: Record<string, unknown> = {}) =>
  api<T>(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

function parseSeconds(v: string): number | null {
  const s = String(v || "").trim();
  if (!s) return null;
  const m = /^(\d+):(\d+(?:\.\d+)?)$/.exec(s);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function fmtTime(ms: number): string {
  try { return new Date(ms).toLocaleString("zh-CN", { hour12: false }); } catch { return "—"; }
}

export function RunsPanel({ projectId, compact = false, runs, preview, setPreview, onRefresh, setMsg, projectName, askPrefs }: Props) {
  const [clipFrom, setClipFrom] = useState("0");
  const [clipTo, setClipTo] = useState("5");
  const [clipBusy, setClipBusy] = useState(false);
  const [scenes, setScenes] = useState<Array<{ i: number; start: number; end: number; label: string }>>([]);
  const [currentScene, setCurrentScene] = useState(-1);
  const [playing, setPlaying] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);
  // playback position for the "@ AI" context: a ref, NOT state — timeupdate fires
  // several times a second and state here would re-render the whole panel.
  const currentTimeRef = useRef(0);
  const artBase = preview ? apiUrl(`${API}/artifact?project=${encodeURIComponent(projectId)}&run=${encodeURIComponent(preview.runId)}&file=`) : null; // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths
  const resolved = preview?.file || "";
  const previewRun = preview ? runs.find((r) => r.runId === preview.runId) : undefined;
  const showVideo = !!previewRun?.hasMp4 && (resolved === "waveform.png" || /\.(mp4|webm)$/.test(resolved));
  // Scene times come from the primary final.mp4 timeline; clip/format files have their
  // own timebase, so do not offer scene seeking for them.
  const showScenes = showVideo && (resolved === "final.mp4" || resolved === "waveform.png");

  // Scene/chapter list from timeline: seek targets use lead-corrected runner times.
  useEffect(() => {
    let cancelled = false;
    setScenes([]); setCurrentScene(-1);
    if (!preview || !previewRun?.hasTimeline || !showScenes) return () => { cancelled = true; };
    void api<{ leadMs?: number; steps?: Array<Record<string, any>> }>(`/artifact?project=${encodeURIComponent(projectId)}&run=${encodeURIComponent(preview.runId)}&file=timeline.json`) // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths
      .then((tl) => {
        if (cancelled || !tl?.steps) return;
        const lead = Number(tl.leadMs) || 0;
        const rows = tl.steps.map((s, idx) => {
          const start = Math.max(0, (Number(s.tStart) || 0) + lead) / 1000;
          const end = Math.max(start, (Number(s.tEnd) || 0) + lead) / 1000;
          const text = String(s.narration || "").trim();
          const action = String(s.action || "?");
          return { i: Number(s.index ?? idx), start, end, label: `#${String(s.index ?? idx).padStart(2, "0")} ${action}${text ? ` · ${text}` : ""}` };
        });
        setScenes(rows);
      })
      .catch(() => { if (!cancelled) setScenes([]); });
    return () => { cancelled = true; };
  }, [projectId, preview?.runId, previewRun?.hasTimeline, showScenes]);

  // timeupdate is an event, not polling: keeps the current-scene highlight in sync.
  useEffect(() => {
    const v = videoRef.current;
    if (!v || !showScenes) return;
    const sync = () => {
      setPlaying(!v.paused && !v.ended);
      const t = v.currentTime;
      currentTimeRef.current = t;
      let cur = -1;
      for (let i = 0; i < scenes.length; i++) if (t >= scenes[i].start - 0.03) cur = i;
      setCurrentScene(cur);
    };
    sync();
    v.addEventListener("timeupdate", sync);
    v.addEventListener("play", sync);
    v.addEventListener("pause", sync);
    v.addEventListener("ended", sync);
    v.addEventListener("loadedmetadata", sync);
    return () => {
      v.removeEventListener("timeupdate", sync);
      v.removeEventListener("play", sync);
      v.removeEventListener("pause", sync);
      v.removeEventListener("ended", sync);
      v.removeEventListener("loadedmetadata", sync);
    };
  }, [showScenes, resolved, scenes]);

  // Keep the inline player visible right after clicking a row's play button.
  useEffect(() => {
    if (preview) previewRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [preview?.runId]);

  const seekTo = (start: number, play = true) => {
    const v = videoRef.current;
    if (!v) return;
    v.currentTime = Math.max(0, start);
    if (play) void v.play();
  };
  const seekBy = (delta: number) => {
    const v = videoRef.current;
    if (!v) return;
    v.currentTime = Math.max(0, Math.min(Number.isFinite(v.duration) ? v.duration : Infinity, v.currentTime + delta));
  };
  const jumpScene = (dir: -1 | 1) => {
    const idx = currentScene < 0 ? (dir > 0 ? -1 : scenes.length) : currentScene;
    const next = Math.max(0, Math.min(scenes.length - 1, idx + dir));
    if (scenes[next]) seekTo(scenes[next].start);
  };
  const togglePlay = () => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) void v.play(); else v.pause();
  };

  const extractClip = async (format: "mp4" | "gif") => {
    if (!preview) return;
    const from = parseSeconds(clipFrom);
    const to = parseSeconds(clipTo);
    if (from === null || to === null || to <= from) { setMsg({ kind: "error", text: "剪辑起止时间无效（秒或 mm:ss）" }); return; }
    setClipBusy(true);
    const d = await post<{ ok?: boolean; file?: string; error?: string }>("/clip", { project: projectId, run: preview.runId, from: Math.round(from * 1000), to: Math.round(to * 1000), format });
    setClipBusy(false);
    if (d?.ok && d.file) {
      setMsg({ kind: "ok", text: `已生成 ${d.file}` });
      setPreview({ runId: preview.runId, file: d.file });
      await onRefresh();
    } else setMsg({ kind: "error", text: d?.error || "clip failed" });
  };

  const removeRun = async (runId: string) => {
    if (!(await uiConfirm({ message: `${translateUiText("删除产物")} ${runId}？\n${translateUiText("会移入系统回收站，可在系统回收站恢复。")}`, danger: true }))) return;
    const d = await post<{ ok?: boolean; error?: string }>("/runs/delete", { project: projectId, run: runId });
    if (d?.ok) {
      if (preview?.runId === runId) setPreview(null);
      setMsg({ kind: "ok", text: "已移入系统回收站" });
      await onRefresh();
    } else setMsg({ kind: "error", text: d?.error || "删除失败" });
  };

  const cleanupRuns = async () => {
    const keepRaw = await uiPrompt({ message: translateUiText("只保留最近 N 条产物（其余移入系统回收站）"), value: "5" });
    if (keepRaw === null) return;
    const keep = Number(keepRaw);
    if (!Number.isFinite(keep) || keep < 0) return;
    const d = await post<{ ok?: boolean; moved?: string[]; errors?: string[] }>("/runs/cleanup", { project: projectId, keep });
    setMsg(d?.ok ? { kind: "ok", text: `已清理 ${d.moved?.length || 0} 条（系统回收站）` } : { kind: "error", text: d?.errors?.join("; ") || "清理失败" });
    await onRefresh();
  };

  const cleanupTemp = async () => {
    if (!(await uiConfirm({ message: translateUiText("清理运行临时文件（pass-a / frame / shots / 帧缓存）？这些是可再生的中间文件，直接删除，不进回收站。"), danger: true }))) return;
    const d = await post<{ ok?: boolean; bytes?: number; removed?: string[] }>("/runs/cleanup-temp", { project: projectId });
    setMsg({ kind: "ok", text: `已清理临时文件 ${(d?.removed || []).length} 个 · ${Math.round((d?.bytes || 0) / 1024)}KB` });
    await onRefresh();
  };

  const actionButtons = (r: RunRow) => (
    <span style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
      {r.hasMp4 && <button type="button" style={btn} title="播放成片（打开场景/暂停控制）" onClick={() => setPreview({ runId: r.runId, file: "final.mp4" })}>▶ 成片</button>}
      {r.hasMp4 && <button type="button" style={btn} title="打开成片并填写剪辑起止时间" onClick={() => { setPreview({ runId: r.runId, file: "final.mp4" }); setClipFrom("0"); setClipTo("5"); }}>✂</button>}
      {r.hasWaveform && <button type="button" style={btn} title="查看波形并点击跳转时间" onClick={() => setPreview({ runId: r.runId, file: "waveform.png" })}>〰</button>}
      {r.hasVtt && <button type="button" style={btn} title="查看/下载 SRT 字幕" onClick={() => setPreview({ runId: r.runId, file: "final.srt" })}>SRT</button>}
      {r.hasReport && <button type="button" style={btn} title="查看该 run 的录制/合成报告" onClick={() => setPreview({ runId: r.runId, file: "report.md" })}>报告</button>}
      <button type="button" style={{ ...btn, color: "#dc2626" }} title="移入系统回收站" onClick={() => void removeRun(r.runId)}>🗑</button>
    </span>
  );

  // Rendered inline, directly under the run row it belongs to.
  const previewNode = preview && artBase && (
    <div ref={previewRef} style={{ ...card, display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11.5, flexWrap: "wrap" }}>
        <strong style={{ fontSize: 12 }}>{preview.runId}</strong>
        <span style={{ fontFamily: "ui-monospace,monospace", ...muted }}>{resolved}</span>
        <div style={{ flex: 1 }} />
        <button type="button" style={btn} title="关闭当前产物预览" onClick={() => setPreview(null)}>✕ 关闭</button>
      </div>

      {resolved.endsWith(".mp4") || resolved.endsWith(".webm") ? (
        <video ref={videoRef} src={artBase + resolved} controls style={{ width: "100%", maxHeight: 340, borderRadius: 10, background: "#000" }} />
      ) : resolved.endsWith(".gif") ? (
        <img src={artBase + resolved} style={{ width: "100%", maxHeight: 340, objectFit: "contain", borderRadius: 10 }} />
      ) : resolved === "waveform.png" ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <img src={artBase + "waveform.png"} style={{ width: "100%", borderRadius: 10, background: "rgba(0,0,0,.06)", cursor: "crosshair" }}
            onClick={(e) => {
              const box = (e.currentTarget as HTMLImageElement).getBoundingClientRect();
              const frac = Math.min(1, Math.max(0, (e.clientX - box.left) / box.width));
              const v = videoRef.current;
              if (v && Number.isFinite(v.duration) && v.duration > 0) { v.currentTime = frac * v.duration; void v.play(); }
            }} />
          <div style={{ fontSize: 10.5, ...muted }}>点波形任意位置可跳转成片；下方是同一 run 的成片。</div>
          {showVideo && <video ref={videoRef} src={artBase + "final.mp4"} controls style={{ width: "100%", maxHeight: 300, borderRadius: 10, background: "#000" }} />}
        </div>
      ) : (
        <iframe src={artBase + resolved} style={{ width: "100%", height: 260, border: "1px solid var(--border)", borderRadius: 8 }} />
      )}

      {showScenes && (
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 11.5, padding: "6px 8px", border: "1px solid var(--border)", borderRadius: 8 }}>
          <button type="button" style={btn} onClick={togglePlay} title="播放 / 暂停（也可用原生视频控件）">{playing ? "⏸ 暂停" : "▶ 播放"}</button>
          <button type="button" style={btn} onClick={() => seekBy(-3)} title="后退 3 秒">↺ 3s</button>
          <button type="button" style={btn} onClick={() => seekBy(3)} title="前进 3 秒">↻ 3s</button>
          <button type="button" style={btn} onClick={() => jumpScene(-1)} disabled={!scenes.length} title="上一个场景">⏮</button>
          <button type="button" style={btn} onClick={() => jumpScene(1)} disabled={!scenes.length} title="下一个场景">⏭</button>
          <select style={{ ...input, maxWidth: 300 }} value={currentScene} onChange={(e) => { const i = Number(e.target.value); if (i >= 0 && scenes[i]) seekTo(scenes[i].start); }} disabled={!scenes.length} title="选择场景 / 章节">
            <option value={-1}>选择场景…</option>
            {scenes.map((s, i) => <option key={s.i} value={i}>{s.label.slice(0, 80)}</option>)}
          </select>
          <span style={{ ...muted, fontSize: 10.5 }}>{scenes.length ? `${scenes.length} 个场景 · 当前 #${currentScene >= 0 ? String(scenes[currentScene].i).padStart(2, "0") : "—"}` : "无 timeline（旧产物）"}</span>
          {askPrefs && (
            <SceneAskBar
              projectId={projectId}
              projectName={projectName}
              buildExtra={() => ({
                runId: preview?.runId || null,
                position: currentTimeRef.current > 0 ? `${Math.floor(currentTimeRef.current / 60)}:${String(Math.round(currentTimeRef.current % 60)).padStart(2, "0")}` : null,
                scenePos: currentScene >= 0 && scenes[currentScene] ? `step #${String(scenes[currentScene].i + 1).padStart(2, "0")}/${scenes.length}` : null,
              })}
              draftMode={askPrefs.draftMode}
              pinnedEnabled={askPrefs.pinnedEnabled}
              steer={askPrefs.steer}
            />
          )}
        </div>
      )}

      {previewRun?.hasMp4 && (resolved === "final.mp4" || resolved === "waveform.png") && (
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 11.5 }}>
          <span style={muted}>剪辑</span>
          <input style={{ ...input, width: 72 }} placeholder="起 0:00" value={clipFrom} onChange={(e) => setClipFrom(e.target.value)} />
          <span style={muted}>→</span>
          <input style={{ ...input, width: 72 }} placeholder="止 0:05" value={clipTo} onChange={(e) => setClipTo(e.target.value)} />
          <button type="button" style={btn} disabled={clipBusy} title="从成片截取时间区间，生成可分享的 MP4" onClick={() => void extractClip("mp4")}>剪 MP4</button>
          <button type="button" style={btn} disabled={clipBusy} title="从成片截取时间区间，生成 GIF" onClick={() => void extractClip("gif")}>剪 GIF</button>
          {clipBusy && <span style={muted}>剪辑中…</span>}
        </div>
      )}
    </div>
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={{ ...card, display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
        <strong style={{ fontSize: 12 }}>产物</strong>
        <span style={{ ...muted, fontSize: 11 }}>{runs.length} 条</span>
        <div style={{ flex: 1 }} />
        <button type="button" style={btn} onClick={() => void cleanupTemp()} title="删除 pass-a/frame/shots 等可再生中间文件">清理临时文件</button>
        <button type="button" style={btn} title="只保留最近 N 条产物，其余移入系统回收站" onClick={() => void cleanupRuns()}>清理旧产物…</button>
        <button type="button" style={btn} title="刷新产物列表" onClick={() => void onRefresh()}>⟳</button>
      </div>

      <div style={{ ...card, padding: compact ? 0 : 6, border: compact ? "none" : "1px solid var(--border)", background: compact ? "transparent" : "var(--bg)" }}>
        {compact ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {runs.length === 0 && <div style={{ ...muted, fontSize: 12, padding: 8 }}>还没有产物，先录制一次。</div>}
            {runs.map((r) => (
              <Fragment key={r.runId}>
              <div style={{
                border: "1px solid var(--border)", borderRadius: 9, padding: "7px 8px",
                background: preview?.runId === r.runId ? "rgba(99,102,241,.08)" : "var(--bg)",
                display: "flex", flexDirection: "column", gap: 5, fontSize: 11.5,
              }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <strong style={{ fontSize: 11.5, fontFamily: "ui-monospace,monospace" }}>{r.runId}</strong>
                  {r.language && <span style={{ fontSize: 10, ...muted }}>{languageLabel(r.language)}</span>}
                  <span style={{ flex: 1 }} />
                  <span style={{ ...muted, fontSize: 10 }}>{fmtTime(r.startedAt)}</span>
                </div>
                <div style={{ display: "flex", gap: 4, flexWrap: "wrap", fontSize: 10.5, ...muted }}>
                  <span>成片 {r.hasMp4 ? "✓" : "–"}</span>
                  <span>波形 {r.hasWaveform ? "✓" : "–"}</span>
                  <span>字幕 {r.hasVtt ? "✓" : "–"}</span>
                  <span>报告 {r.hasReport ? "✓" : "–"}</span>
                  {!!r.formats?.length && <span>{r.formats.join(" ")}</span>}
                </div>
                {actionButtons(r)}
              </div>
              {preview?.runId === r.runId ? previewNode : null}
              </Fragment>
            ))}
          </div>
        ) : (
          <>
            <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1.9fr) repeat(5,minmax(0,0.5fr)) minmax(0,2.6fr)", gap: 6, padding: "0 6px 5px", fontSize: 11, ...muted }}>
              <span>run</span><span>成片</span><span>波形</span><span>VTT</span><span>报告</span><span>格式</span><span>操作</span>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              {runs.length === 0 && <div style={{ ...muted, fontSize: 12, padding: 8 }}>还没有产物，先录制一次。</div>}
              {runs.map((r) => (
                <Fragment key={r.runId}>
                <div style={{
                  display: "grid", gridTemplateColumns: "minmax(0,1.9fr) repeat(5,minmax(0,0.5fr)) minmax(0,2.6fr)", gap: 6, alignItems: "center",
                  padding: "5px 6px", borderRadius: 8, fontSize: 11.5, background: preview?.runId === r.runId ? "rgba(99,102,241,.08)" : "none",
                }}>
                  <span style={{ fontFamily: "ui-monospace,monospace", overflow: "hidden", textOverflow: "ellipsis" }} title={fmtTime(r.startedAt)}>
                    {r.runId}{r.language ? <span style={{ marginLeft: 5, fontSize: 10, color: "var(--text-muted)" }}>{languageLabel(r.language)}</span> : null}
                  </span>
                  <span>{r.hasMp4 ? "✓" : "–"}</span>
                  <span>{r.hasWaveform ? "✓" : "–"}</span>
                  <span>{r.hasVtt ? "✓" : "–"}</span>
                  <span>{r.hasReport ? "✓" : "–"}</span>
                  <span style={muted}>{(r.formats || []).join(" ") || "–"}</span>
                  {actionButtons(r)}
                </div>
                {preview?.runId === r.runId ? previewNode : null}
                </Fragment>
              ))}
            </div>
          </>
        )}
      </div>

    </div>
  );
}
