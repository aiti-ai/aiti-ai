/**
 * export-panel — presentation/export controls (Argo-parity pack) for scene.json.
 *
 * Every control patches the parsed scene in place through `applyPatch` (the parent
 * owns history + serialization); nothing is auto-saved.
 */
import { useEffect, useState } from "react";
import { apiUrl } from "./host-shim";
import { translateUiText } from "./ui-i18n";
import { SUBTITLE_STYLES, TRANSITIONS, TTS_ENGINES } from "./scene-ops";
import { GenerationRegistryPanel } from "./generation-registry-panel";
import { DEFAULT_PACING, PACING_PRESETS, PACING_PRESET_LABELS, pacingForPreset, pacingPresetOf, type PacingPreset } from "../../shared/pacing";
import { defaultVoiceForLanguage, isKnownDefaultVoice, languageChoices, languageLabel, normalizeLanguage } from "../../shared/languages";

interface Props {
  projectId?: string;
  sceneText: string;
  applyPatch: (fn: (scene: Record<string, any>) => void) => void;
}

interface PreflightRow {
  id: string;
  action: string;
  hasCandidates: boolean;
  candidateCount: number;
  stale: boolean;
  refsStale: boolean;
  videoTask?: { status: string };
  warnings: string[];
}

/** Record preflight for generated steps: missing candidates / stale / refsStale. */
function GenPreflight({ projectId }: { projectId?: string }) {
  const [rows, setRows] = useState<PreflightRow[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");
  const load = async () => {
    if (!projectId) return;
    setState("loading");
    try {
      const r = await fetch(apiUrl(`${API}/gen/preflight?project=${encodeURIComponent(projectId)}`), { cache: "no-store" }); // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths
      const d = await r.json();
      if (!d?.ok) throw new Error(d?.error || `HTTP ${r.status}`);
      setRows(Array.isArray(d.steps) ? d.steps : []);
      setWarnings(Array.isArray(d.warnings) ? d.warnings : []);
      setState("idle");
    } catch { setState("error"); }
  };
  useEffect(() => { void load(); }, [projectId]);
  if (!projectId) return null;
  const ready = rows.filter((r) => r.hasCandidates).length;
  return (
    <div style={{ ...card, gap: 6 }} data-vs-preflight>
      <div style={row}>
        <strong style={{ fontSize: 12 }}>{translateUiText("生成预检")}</strong>
        <span style={muted}>{rows.length ? `${ready}/${rows.length} ${translateUiText("已就绪")}` : translateUiText("无生成步骤")}</span>
        <div style={{ flex: 1 }} />
        <button type="button" style={btn} disabled={state === "loading"} onClick={() => void load()}>{state === "loading" ? translateUiText("检查中…") : translateUiText("重新检查")}</button>
      </div>
      {rows.map((r) => (
        <div key={r.id} style={{ ...row, fontSize: 10.8 }} data-vs-preflight-row={r.id}>
          <code>{r.id}</code>
          <span style={{ color: r.hasCandidates ? "#16a34a" : "#dc2626" }}>{r.hasCandidates ? `${r.candidateCount} ${translateUiText("个候选")}` : translateUiText("缺候选")}</span>
          {r.stale && <span style={{ color: "#b45309" }}>{translateUiText("提示词已改")}</span>}
          {r.refsStale && <span style={{ color: "#b45309" }}>{translateUiText("上游已变")}</span>}
          {r.videoTask && <span style={muted}>task {r.videoTask.status}</span>}
        </div>
      ))}
      {warnings.length > 0 && (
        <ul style={{ margin: 0, paddingLeft: 16, fontSize: 10.5, color: "#b45309" }}>
          {warnings.map((w) => <li key={w}>{w}</li>)}
        </ul>
      )}
      {state === "error" && <div style={{ fontSize: 10.5, color: "#dc2626" }}>{translateUiText("预检失败（工程可能未保存）")}</div>}
    </div>
  );
}

interface DesktopWindow { id: string; title: string; desktop: string; x: number; y: number; width: number; height: number }
const API = "/api/extensions/aiti-video-studio";

const input: Record<string, string | number> = {
  padding: "4px 7px", borderRadius: 7, border: "1px solid var(--border)", background: "var(--bg)",
  color: "var(--text)", fontSize: 12, minWidth: 0, width: "100%", boxSizing: "border-box",
};
const card: Record<string, string | number> = { border: "1px solid var(--border)", borderRadius: 10, padding: 10, background: "var(--bg)", display: "flex", flexDirection: "column", gap: 8 };
const label: Record<string, string | number> = { display: "flex", flexDirection: "column", gap: 3, fontSize: 11, color: "var(--text-muted)", minWidth: 0 };
const row: Record<string, string | number> = { display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" };
const btn: Record<string, string | number> = {
  padding: "4px 9px", borderRadius: 7, border: "1px solid var(--border)", background: "var(--bg)",
  color: "var(--text)", cursor: "pointer", fontSize: 11.5, lineHeight: 1.35,
};
const soft: Record<string, string | number> = { ...btn, border: "1px solid transparent", background: "rgba(79,70,229,.10)", color: "var(--primary,#6366f1)" };
const muted: Record<string, string> = { color: "var(--text-muted)" };

function parseSceneText(text: string): Record<string, any> | null {
  try { const v = JSON.parse(text); return v && typeof v === "object" && !Array.isArray(v) ? v : null; } catch { return null; }
}
function field(text: string, path: string): any {
  const sc = parseSceneText(text);
  if (!sc) return undefined;
  let cur: any = sc;
  for (const part of path.split(".")) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[part];
  }
  return cur;
}
function has(text: string, path: string): boolean { return field(text, path) !== undefined; }

function cursorMode(text: string): string {
  const sc = parseSceneText(text);
  if (!sc) return "continuous";
  if (sc.cursor === false) return "none";
  return sc.cursor?.mode === "click" ? "click" : "continuous";
}

export function ExportPanel({ projectId, sceneText, applyPatch }: Props) {
  const baseLanguage = normalizeLanguage(field(sceneText, "baseLanguage"), "zh-CN");
  const activeLanguage = normalizeLanguage(field(sceneText, "language"), baseLanguage);
  const sceneSteps: Array<Record<string, any>> = Array.isArray(field(sceneText, "steps")) ? field(sceneText, "steps") : [];
  const languageExtra = new Set<string>([baseLanguage, activeLanguage]);
  for (const step of sceneSteps) for (const lang of Object.keys(step.narrationI18n || {})) languageExtra.add(lang);
  const languageOptions = languageChoices(languageExtra);
  const browserLocale = String(field(sceneText, "target.browserLanguage") || "");
  const missingTranslations = activeLanguage === baseLanguage ? 0
    : sceneSteps.filter((step) => String(step.narration || "").trim() && !String(step.narrationI18n?.[activeLanguage] || "").trim()).length;
  const surface = String(field(sceneText, "surface") || "browser");
  const ttsEngine = String(field(sceneText, "tts.engine") || "edge");
  const [windows, setWindows] = useState<DesktopWindow[]>([]);
  const [winMsg, setWinMsg] = useState("");
  const [monitors, setMonitors] = useState<Array<{ index: number; name: string; output: string; x: number; y: number; width: number; height: number; primary: boolean }>>([]);
  const [monitorMsg, setMonitorMsg] = useState("");
  const [previewUrl, setPreviewUrl] = useState("");
  const [previewMsg, setPreviewMsg] = useState("");
  const [genModels, setGenModels] = useState<Array<{ ref: string; kind: string; source?: string }>>([]);
  const [localTts, setLocalTts] = useState<{ reachable: boolean; health?: any; voices?: Array<{ name: string }>; error?: string } | null>(null);
  const [localTtsBusy, setLocalTtsBusy] = useState(false);
  const [picker, setPicker] = useState<{ url: string; width: number; height: number; monitor?: string } | null>(null);
  const [pickerErr, setPickerErr] = useState("");
  const [drag, setDrag] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  useEffect(() => {
    let alive = true;
    void fetch(apiUrl(`${API}/ai/models?kind=image`), { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => { if (alive && Array.isArray(d?.models)) setGenModels(d.models.map((m: any) => ({ ref: m.ref, kind: m.kind, source: m.source }))); })
      .catch(() => { /* panel still works without suggestions */ });
    return () => { alive = false; };
  }, []);
  const captureWindow = String(field(sceneText, "system.capture.window") || "");
  const captureMonitor = String(field(sceneText, "system.capture.monitor") || "");
  const captureRegion = {
    x: Number(field(sceneText, "system.capture.region.x")) || 0,
    y: Number(field(sceneText, "system.capture.region.y")) || 0,
    width: Number(field(sceneText, "system.capture.region.width")) || 1280,
    height: Number(field(sceneText, "system.capture.region.height")) || 720,
  };

  const loadWindows = async () => {
    setWinMsg("读取窗口…");
    try {
      const r = await fetch(apiUrl(`${API}/desktop/windows?display=host`));
      const d = await r.json().catch(() => null);
      if (!d?.ok) throw new Error(d?.error || `HTTP ${r.status}`);
      setWindows(d.windows || []);
      setWinMsg(`${(d.windows || []).length} 个窗口 · ${d.display || "host"}`);
    } catch (e) { setWindows([]); setWinMsg(String((e as Error).message || e)); }
  };

  const loadMonitors = async () => {
    setMonitorMsg("读取显示器…");
    try {
      const r = await fetch(apiUrl(`${API}/desktop/monitors?display=host`));
      const d = await r.json().catch(() => null);
      if (!d?.ok) throw new Error(d?.error || `HTTP ${r.status}`);
      setMonitors(d.monitors || []);
      setMonitorMsg(`${(d.monitors || []).length} 个显示器 · ${d.width}×${d.height}`);
    } catch (e) { setMonitors([]); setMonitorMsg(String((e as Error).message || e)); }
  };

  useEffect(() => {
    if (surface !== "desktop") return;
    if (!windows.length) void loadWindows();
    if (!monitors.length) void loadMonitors();
    // load once per panel open; refresh buttons are explicit, no polling
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [surface]);

  const previewCapture = () => {
    const params = new URLSearchParams({ display: "host", t: String(Date.now()) });
    if (captureWindow.trim()) params.set("window", captureWindow.trim());
    else {
      if (captureMonitor) params.set("monitor", captureMonitor);
      for (const k of ["x", "y", "width", "height"] as const) params.set(k, String(captureRegion[k]));
    }
    setPreviewUrl(apiUrl(`${API}/desktop/capture-preview?${params.toString()}`));
    setPreviewMsg(captureWindow.trim() ? `窗口：${captureWindow}` : `区域：${captureRegion.x},${captureRegion.y} ${captureRegion.width}×${captureRegion.height}`);
  };

  const openPicker = async () => {
    setPickerErr(""); setDrag(null);
    try {
      const mr = await fetch(apiUrl(`${API}/desktop/monitors?display=host`));
      const md = await mr.json().catch(() => null);
      if (!md?.ok) throw new Error(md?.error || `HTTP ${mr.status}`);
      const selected = md.monitors?.find((m: any) => m.name === captureMonitor);
      const width = selected ? Number(selected.width) : Number(md.width);
      const height = selected ? Number(selected.height) : Number(md.height);
      const suffix = selected ? `monitor=${encodeURIComponent(selected.name)}&` : "";
      setPicker({ url: apiUrl(`${API}/desktop/capture-preview?display=host&${suffix}full=1&t=${Date.now()}`), width, height, monitor: selected?.name });
    } catch (e) { setPickerErr(String((e as Error).message || e)); }
  };

  const pointerBox = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!picker) return { x: 0, y: 0 };
    const r = e.currentTarget.getBoundingClientRect();
    const x = Math.max(0, Math.min(picker.width, Math.round(((e.clientX - r.left) / Math.max(1, r.width)) * picker.width)));
    const y = Math.max(0, Math.min(picker.height, Math.round(((e.clientY - r.top) / Math.max(1, r.height)) * picker.height)));
    return { x, y };
  };

  const applyPicker = () => {
    if (!picker || !drag) return;
    const box = {
      x: Math.min(drag.x0, drag.x1), y: Math.min(drag.y0, drag.y1),
      width: Math.abs(drag.x1 - drag.x0), height: Math.abs(drag.y1 - drag.y0),
    };
    if (box.width < 16 || box.height < 16) { setPickerErr("选区太小（至少 16×16）"); return; }
    applyPatch((sc) => {
      sc.system = { ...(sc.system || {}) };
      const capture = { ...(sc.system.capture || {}) };
      capture.region = box;
      delete capture.window;
      delete capture.follow;
      if (picker.monitor) capture.monitor = picker.monitor; else delete capture.monitor;
      sc.system.capture = capture;
    });
    setPicker(null); setDrag(null); setPickerErr("");
    const params = new URLSearchParams({ display: "host", x: String(box.x), y: String(box.y), width: String(box.width), height: String(box.height), t: String(Date.now()) });
    if (picker.monitor) params.set("monitor", picker.monitor);
    setPreviewUrl(apiUrl(`${API}/desktop/capture-preview?${params.toString()}`));
    setPreviewMsg(`${picker.monitor ? `显示器 ${picker.monitor} · ` : ""}区域：${box.x},${box.y} ${box.width}×${box.height}`);
  };

  const probeLocalTts = async () => {
    setLocalTtsBusy(true);
    try {
      const baseUrl = String(field(sceneText, "tts.baseUrl") || "") || "http://127.0.0.1:8768/v1";
      const r = await fetch(apiUrl(`${API}/tts/local-status?baseUrl=${encodeURIComponent(baseUrl)}`));
      const d = await r.json().catch(() => null);
      setLocalTts(d || { reachable: false, error: `HTTP ${r.status}` });
    } catch (e) { setLocalTts({ reachable: false, error: String((e as Error).message || e) }); }
    finally { setLocalTtsBusy(false); }
  };

  const changeLanguage = (lang: string) => applyPatch((sc) => {
    sc.baseLanguage = sc.baseLanguage || "zh-CN";
    sc.language = lang;
    sc.tts = { ...(sc.tts || {}) };
    if (!sc.tts.voice || isKnownDefaultVoice(sc.tts.voice)) sc.tts.voice = defaultVoiceForLanguage(lang);
    sc.tts.lang = lang;
    sc.subtitle = { ...(sc.subtitle || {}), lang };
  });
  return (
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(255px,1fr))", gap: 10 }}>
      <div data-vs-export-head="1" style={{ ...card, gridColumn: "1 / -1", flexDirection: "row", alignItems: "center" }}>
        <strong style={{ fontSize: 12 }}>画面与导出</strong>
        <span style={{ ...muted, fontSize: 11 }}>改完点「场景」标签里的保存；只改导出参数可用「仅合成」</span>
        <div style={{ flex: 1 }} />
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <label style={{ ...label, flexDirection: "row", alignItems: "center", gap: 4 }}>CRF
            <input type="number" min={14} max={32} style={{ ...input, width: 58 }} value={field(sceneText, "output.crf") ?? 21}
              onChange={(e) => applyPatch((sc) => { sc.output = { ...(sc.output || {}), crf: Number(e.target.value) || 21 }; })} />
          </label>
          <label style={{ ...label, flexDirection: "row", alignItems: "center", gap: 4 }}>preset
            <select style={{ ...input, width: 86 }} value={field(sceneText, "output.preset") || "medium"}
              onChange={(e) => applyPatch((sc) => { sc.output = { ...(sc.output || {}), preset: e.target.value }; })}>
              {["ultrafast", "veryfast", "fast", "medium", "slow"].map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
          </label>
        </div>
        <button type="button" style={soft} onClick={() => applyPatch((sc) => {
          sc.capture = { mode: "jpeg-stitch", fps: 30, quality: 82 };
          sc.pacing = pacingForPreset("natural");
          sc.cursor = { mode: "continuous", color: "#3b82f6", radius: 20, pulse: true, clickRipple: true, opacity: 0.5 };
          sc.overlays = { theme: "auto", autoBackground: true, defaultPlacement: "bottom-center" };
          sc.output = {
            ...(sc.output || {}), gpu: true, chapters: true,
            transition: { type: "fade-through-black", durationMs: 800 },
            speedRamp: { gapSpeed: 1.5, minGapMs: 500 },
            audio: { loudnorm: true, musicVolume: 0.15 },
            frame: { padding: 40, borderRadius: 14, shadow: 0.4, background: { type: "auto" } },
            sharpen: { strength: 0.5 }, motionBlur: true, formats: ["9:16", "gif"],
          };
        })}>⚡ 应用推荐配置</button>
      </div>

      <div style={{ ...card, gridColumn: "1 / -1" }}>
        <div style={{ ...row }}>
          <strong style={{ fontSize: 12 }}>录制节奏</strong>
          <span style={{ ...muted, fontSize: 11 }}>整体放慢/加快：动作前后停留、每步最短时长、旁白停留倍率</span>
          <div style={{ flex: 1 }} />
          <select style={{ ...input, width: 168 }} value={pacingPresetOf(field(sceneText, "pacing"))} onChange={(e) => {
            const p = e.target.value;
            if (p === "custom") return;
            applyPatch((sc) => {
              sc.pacing = pacingForPreset(p as PacingPreset);
              sc.output = { ...(sc.output || {}) };
              if (p === "compact") sc.output.speedRamp = { gapSpeed: 2.5, minGapMs: 400 };
              else if (p === "relaxed") sc.output.speedRamp = { gapSpeed: 1.3, minGapMs: 500 };
              else sc.output.speedRamp = { gapSpeed: 1.5, minGapMs: 500 };
            });
          }}>
            {pacingPresetOf(field(sceneText, "pacing")) === "custom" && <option value="custom">节奏：自定义</option>}
            {(Object.keys(PACING_PRESETS) as PacingPreset[]).map((p) => <option key={p} value={p}>节奏：{PACING_PRESET_LABELS[p]}</option>)}
          </select>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(5,minmax(0,1fr))", gap: 6 }}>
          <label style={label}>每步前停留 ms
            <input type="number" min={0} max={10000} style={input} value={field(sceneText, "pacing.preStepMs") ?? DEFAULT_PACING.preStepMs}
              onChange={(e) => applyPatch((sc) => { sc.pacing = { ...(sc.pacing || {}), preStepMs: Number(e.target.value) || 0 }; })} />
          </label>
          <label style={label}>动作后稳定 ms
            <input type="number" min={0} max={5000} style={input} value={field(sceneText, "pacing.settleMs") ?? DEFAULT_PACING.settleMs}
              onChange={(e) => applyPatch((sc) => { sc.pacing = { ...(sc.pacing || {}), settleMs: Number(e.target.value) || 0 }; })} />
          </label>
          <label style={label}>每步最短 ms
            <input type="number" min={0} max={60000} style={input} value={field(sceneText, "pacing.minStepMs") ?? DEFAULT_PACING.minStepMs}
              onChange={(e) => applyPatch((sc) => { sc.pacing = { ...(sc.pacing || {}), minStepMs: Number(e.target.value) || 0 }; })} />
          </label>
          <label style={label}>旁白停留倍率
            <input type="number" step="0.05" min={0.5} max={3} style={input} value={field(sceneText, "pacing.holdScale") ?? DEFAULT_PACING.holdScale}
              onChange={(e) => applyPatch((sc) => { sc.pacing = { ...(sc.pacing || {}), holdScale: Number(e.target.value) || 1 }; })} />
          </label>
          <label style={label}>步后停留 ms
            <input type="number" min={0} max={10000} style={input} value={field(sceneText, "pacing.postStepMs") ?? DEFAULT_PACING.postStepMs}
              onChange={(e) => applyPatch((sc) => { sc.pacing = { ...(sc.pacing || {}), postStepMs: Number(e.target.value) || 0 }; })} />
          </label>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(3,minmax(0,1fr))", gap: 6 }}>
          <label style={label}>打字默认延迟 ms
            <input type="number" min={0} max={500} style={input} value={field(sceneText, "pacing.typingDelayMs") ?? DEFAULT_PACING.typingDelayMs}
              onChange={(e) => applyPatch((sc) => { sc.pacing = { ...(sc.pacing || {}), typingDelayMs: Number(e.target.value) || 0 }; })} />
          </label>
          <label style={label}>旁白语速
            <select style={input} value={field(sceneText, "tts.rate") || "+0%"}
              onChange={(e) => applyPatch((sc) => { sc.tts = { ...(sc.tts || {}), rate: e.target.value }; })}>
              <option value="-10%">慢 10%</option><option value="-5%">慢 5%</option><option value="+0%">正常</option><option value="+5%">快 5%</option><option value="+10%">快 10%</option>
            </select>
          </label>
          <label style={label}>空隙加速
            <select style={input} value={String(field(sceneText, "output.speedRamp.gapSpeed") || "1")}
              onChange={(e) => applyPatch((sc) => {
                sc.output = { ...(sc.output || {}) };
                if (e.target.value === "1") delete sc.output.speedRamp;
                else sc.output.speedRamp = { gapSpeed: Number(e.target.value), minGapMs: 500 };
              })}>
              <option value="1">关闭</option><option value="1.5">1.5×</option><option value="2">2×</option><option value="2.5">2.5×</option>
            </select>
          </label>
        </div>
      </div>

      <div style={card}>
        <strong style={{ fontSize: 12 }}>采集</strong>
        <label style={label}>模式
          <select style={input} value={field(sceneText, "capture.mode") || "jpeg-stitch"}
            onChange={(e) => applyPatch((sc) => { sc.capture = { ...(sc.capture || {}), mode: e.target.value }; })}>
            <option value="jpeg-stitch">逐帧 jpeg-stitch（清晰）</option>
            <option value="video">recordVideo（兜底）</option>
          </select>
        </label>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
          <label style={label}>FPS
            <input type="number" min={10} max={60} style={input} value={field(sceneText, "capture.fps") ?? 30}
              onChange={(e) => applyPatch((sc) => { sc.capture = { ...(sc.capture || {}), fps: Number(e.target.value) || 30 }; })} />
          </label>
          <label style={label}>画质
            <input type="number" min={40} max={100} style={input} value={field(sceneText, "capture.quality") ?? 82}
              onChange={(e) => applyPatch((sc) => { sc.capture = { ...(sc.capture || {}), quality: Number(e.target.value) || 82 }; })} />
          </label>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(3,minmax(0,1fr))", gap: 6 }}>
          <label style={label}>视口宽
            <input type="number" min={200} max={3840} style={input} value={field(sceneText, "target.viewport.width") ?? 1280}
              onChange={(e) => applyPatch((sc) => { sc.target = { ...(sc.target || {}), viewport: { ...(sc.target?.viewport || {}), width: Number(e.target.value) || 1280, height: sc.target?.viewport?.height || 720 } }; })} />
          </label>
          <label style={label}>视口高
            <input type="number" min={200} max={2160} style={input} value={field(sceneText, "target.viewport.height") ?? 720}
              onChange={(e) => applyPatch((sc) => { sc.target = { ...(sc.target || {}), viewport: { ...(sc.target?.viewport || {}), width: sc.target?.viewport?.width || 1280, height: Number(e.target.value) || 720 } }; })} />
          </label>
          <label style={label}>DSF
            <input type="number" min={1} max={4} style={input} value={field(sceneText, "target.viewport.deviceScaleFactor") ?? 1}
              onChange={(e) => applyPatch((sc) => { sc.target = { ...(sc.target || {}), viewport: { ...(sc.target?.viewport || {}), deviceScaleFactor: Number(e.target.value) || 1 } }; })} />
          </label>
        </div>
        <label style={label}>运行显示
          <select style={input} value={field(sceneText, "target.display") || "host"}
            onChange={(e) => applyPatch((sc) => { sc.target = { ...(sc.target || {}), display: e.target.value }; })}>
            <option value="host">本机桌面（headless/headed 照常）</option>
            <option value="vnc">虚拟 VNC（aiti-ui-env，强制 headed）</option>
          </select>
        </label>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
          <label style={label}>浏览器语言
            <select style={input} value={browserLocale} title="Playwright 浏览器语言（页面语言 + Accept-Language + 界面）；默认跟随视频语言，可单独覆盖（如英文界面 + 中文解说）"
              onChange={(e) => applyPatch((sc) => { sc.target = { ...(sc.target || {}), browserLanguage: e.target.value || undefined }; })}>
              <option value="">跟随视频语言</option>
              {languageOptions.map((l) => <option key={l.id} value={l.id}>{l.label} · {l.id}</option>)}
              {browserLocale && !languageOptions.some((l) => l.id.toLowerCase() === browserLocale.toLowerCase()) && (
                <option value={browserLocale}>{browserLocale}</option>
              )}
            </select>
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5, marginTop: 14 }}>
            <input type="checkbox" checked={field(sceneText, "target.headless") !== false}
              onChange={(e) => applyPatch((sc) => { sc.target = { ...(sc.target || {}), headless: e.target.checked }; })} />headless
          </label>
        </div>
        <div style={{ ...muted, fontSize: 10.5, lineHeight: 1.45 }}>逐帧模式在 1440p（dsf=2）会降到约 13fps；需要高帧率用 dsf=1。手动操作/教学请取消 headless。</div>
      </div>

      <div style={card}>
        <strong style={{ fontSize: 12 }}>光标 / 覆盖层</strong>
        <label style={label}>光标模式
          <select style={input} value={cursorMode(sceneText)}
            onChange={(e) => applyPatch((sc) => { sc.cursor = e.target.value === "none" ? false : { mode: e.target.value, color: "#3b82f6", radius: 20, pulse: true, clickRipple: true, opacity: 0.5 }; })}>
            <option value="continuous">跟随光环</option>
            <option value="click">点击定位</option>
            <option value="none">关闭</option>
          </select>
        </label>
        <label style={label}>默认主题
          <select style={input} value={field(sceneText, "overlays.theme") || "auto"}
            onChange={(e) => applyPatch((sc) => { sc.overlays = { ...(sc.overlays || {}), theme: e.target.value }; })}>
            <option value="auto">自动（按背景）</option><option value="dark">深色卡</option><option value="light">浅色卡</option>
          </select>
        </label>
        <label style={label}>默认落点
          <select style={input} value={field(sceneText, "overlays.defaultPlacement") || "bottom-center"}
            onChange={(e) => applyPatch((sc) => { sc.overlays = { ...(sc.overlays || {}), defaultPlacement: e.target.value }; })}>
            <option value="top-left">左上</option><option value="top-right">右上</option><option value="bottom-left">左下</option>
            <option value="bottom-right">右下</option><option value="bottom-center">底部居中</option><option value="center">居中</option>
          </select>
        </label>
      </div>

      <div style={card}>
        <strong style={{ fontSize: 12 }}>转场 / 字幕</strong>
        <label style={label}>转场
          <select style={input} value={field(sceneText, "output.transition.type") || "none"}
            onChange={(e) => applyPatch((sc) => {
              sc.output = { ...(sc.output || {}) };
              if (e.target.value === "none") delete sc.output.transition;
              else sc.output.transition = { type: e.target.value, durationMs: 800 };
            })}>
            {TRANSITIONS.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
          </select>
        </label>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
          <label style={label}>转场Duration ms
            <input type="number" min={200} max={5000} style={input} value={field(sceneText, "output.transition.durationMs") ?? 800}
              onChange={(e) => applyPatch((sc) => { sc.output = { ...(sc.output || {}) }; if (sc.output.transition) sc.output.transition = { ...sc.output.transition, durationMs: Number(e.target.value) || 800 }; })} />
          </label>
          <label style={label}>字幕语言
            <input style={input} placeholder="zh-CN" value={field(sceneText, "subtitle.lang") || ""}
              onChange={(e) => applyPatch((sc) => { sc.subtitle = { ...(sc.subtitle || {}), lang: e.target.value || undefined }; })} />
          </label>
        </div>
        <label style={label}>字幕模式
          <select style={input} value={field(sceneText, "subtitle.mode") || "post"}
            onChange={(e) => applyPatch((sc) => { sc.subtitle = { ...(sc.subtitle || {}), mode: e.target.value }; })}>
            <option value="post">post：合成时烧字幕</option>
            <option value="overlay">overlay：桌面字幕窗（录制入画）</option>
            <option value="off">off：不烧字幕</option>
          </select>
        </label>
        <label style={label}>字幕样式
          <select style={input} value={field(sceneText, "subtitle.style") || "bottom-bar"}
            onChange={(e) => applyPatch((sc) => { sc.subtitle = { ...(sc.subtitle || {}), style: e.target.value }; })}>
            {SUBTITLE_STYLES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
          </select>
        </label>
        <label style={label}>字号
          <input type="number" min={10} max={60} style={input} value={field(sceneText, "subtitle.fontSize") ?? 22}
            onChange={(e) => applyPatch((sc) => { sc.subtitle = { ...(sc.subtitle || {}), fontSize: Number(e.target.value) || 22 }; })} />
        </label>
      </div>

      <div style={card}>
        <strong style={{ fontSize: 12 }}>节奏 / 音频</strong>
        <label style={label}>空隙加速
          <select style={input} value={String(field(sceneText, "output.speedRamp.gapSpeed") || "1")}
            onChange={(e) => applyPatch((sc) => {
              sc.output = { ...(sc.output || {}) };
              if (e.target.value === "1") delete sc.output.speedRamp;
              else sc.output.speedRamp = { gapSpeed: Number(e.target.value), minGapMs: 500 };
            })}>
            <option value="1">关闭</option><option value="1.5">1.5×</option><option value="2">2×</option><option value="3">3×</option>
          </select>
        </label>
        <label style={label}>背景音乐（相对工程根）
          <input style={input} placeholder="assets/bgm.mp3" value={field(sceneText, "output.audio.music") || ""}
            onChange={(e) => applyPatch((sc) => {
              sc.output = { ...(sc.output || {}) };
              const music = e.target.value.trim();
              sc.output.audio = { loudnorm: true, ...(sc.output.audio || {}) };
              if (music) sc.output.audio.music = music; else delete sc.output.audio.music;
            })} />
        </label>
        <label style={label}>背景音乐音量
          <input type="number" step="0.05" min={0} max={1} style={input} value={field(sceneText, "output.audio.musicVolume") ?? 0.15}
            onChange={(e) => applyPatch((sc) => { sc.output = { ...(sc.output || {}) }; sc.output.audio = { loudnorm: true, ...(sc.output.audio || {}), musicVolume: Number(e.target.value) || 0.15 }; })} />
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5 }}>
          <input type="checkbox" checked={has(sceneText, "output.audio.duck")}
            onChange={(e) => applyPatch((sc) => {
              sc.output = { ...(sc.output || {}) };
              sc.output.audio = { loudnorm: true, ...(sc.output.audio || {}) };
              if (e.target.checked) {
                const prev = sc.output.audio.duck;
                sc.output.audio.duck = prev && typeof prev === "object" ? prev : { db: 8 };
              } else delete sc.output.audio.duck;
            })} />旁白时压低配乐（duck）
        </label>
        {has(sceneText, "output.audio.duck") && (
          <label style={label}>配乐避让深度（dB）
            <input type="number" step={1} min={1} max={30} style={input}
              value={Number(field(sceneText, "output.audio.duck.db") ?? 8)}
              onChange={(e) => applyPatch((sc) => {
                sc.output = { ...(sc.output || {}) };
                const prev = sc.output.audio?.duck;
                const db = Math.min(30, Math.max(1, Number(e.target.value) || 8));
                sc.output.audio = { loudnorm: true, ...(sc.output.audio || {}), duck: { ...(prev && typeof prev === "object" ? prev : {}), db } };
              })} />
          </label>
        )}
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5 }}>
          <input type="checkbox" checked={has(sceneText, "output.audio")}
            onChange={(e) => applyPatch((sc) => {
              sc.output = { ...(sc.output || {}) };
              if (e.target.checked) sc.output.audio = { ...(sc.output.audio || {}), loudnorm: true };
              else delete sc.output.audio;
            })} />响度归一 + 音频配置
        </label>
      </div>

      <div style={card}>
        <strong style={{ fontSize: 12 }}>画面装修</strong>
        {[["output.frame", "画框（内边距/圆角/阴影）"], ["output.sharpen", "锐化 CAS"], ["output.motionBlur", "运镜动态模糊"]].map(([path, text]) => (
          <label key={path} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5 }}>
            <input type="checkbox" checked={has(sceneText, path)}
              onChange={(e) => applyPatch((sc) => {
                sc.output = { ...(sc.output || {}) };
                const key = path.split(".")[1];
                if (!e.target.checked) { delete sc.output[key]; return; }
                sc.output[key] = key === "frame" ? { padding: 40, borderRadius: 14, shadow: 0.4, background: { type: "auto" } }
                  : key === "sharpen" ? { strength: 0.5 } : true;
              })} />{text}
          </label>
        ))}
        {has(sceneText, "output.frame") && (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3,minmax(0,1fr))", gap: 6 }}>
            <label style={label}>内边距
              <input type="number" min={0} max={160} style={input} value={field(sceneText, "output.frame.padding") ?? 40}
                onChange={(e) => applyPatch((sc) => { sc.output = { ...(sc.output || {}) }; sc.output.frame = { ...(sc.output.frame || {}), padding: Number(e.target.value) || 0 }; })} />
            </label>
            <label style={label}>圆角
              <input type="number" min={0} max={60} style={input} value={field(sceneText, "output.frame.borderRadius") ?? 14}
                onChange={(e) => applyPatch((sc) => { sc.output = { ...(sc.output || {}) }; sc.output.frame = { ...(sc.output.frame || {}), borderRadius: Number(e.target.value) || 0 }; })} />
            </label>
            <label style={label}>阴影
              <input type="number" step="0.05" min={0} max={1} style={input} value={field(sceneText, "output.frame.shadow") ?? 0.4}
                onChange={(e) => applyPatch((sc) => { sc.output = { ...(sc.output || {}) }; sc.output.frame = { ...(sc.output.frame || {}), shadow: Number(e.target.value) || 0 }; })} />
            </label>
            <label style={label}>背景类型
              <select style={input} value={field(sceneText, "output.frame.background.type") || "auto"}
                onChange={(e) => applyPatch((sc) => { sc.output = { ...(sc.output || {}) }; sc.output.frame = { ...(sc.output.frame || {}), background: { ...(sc.output.frame?.background || {}), type: e.target.value } }; })}>
                <option value="auto">auto</option><option value="solid">solid</option><option value="gradient">gradient</option>
              </select>
            </label>
            <div style={{ gridColumn: "2 / -1" }}>
              <label style={label}>背景值（solid 色 / gradient CSS）
                <input style={input} placeholder="#0b1020 / linear-gradient(135deg,#1a1a2e,#16213e)" value={field(sceneText, "output.frame.background.value") || ""}
                  onChange={(e) => applyPatch((sc) => { sc.output = { ...(sc.output || {}) }; sc.output.frame = { ...(sc.output.frame || {}), background: { ...(sc.output.frame?.background || {}), value: e.target.value || undefined } }; })} />
              </label>
            </div>
          </div>
        )}
        {has(sceneText, "output.sharpen") && (
          <label style={label}>锐化强度
            <input type="number" step="0.05" min={0} max={1} style={input} value={field(sceneText, "output.sharpen.strength") ?? 0.5}
              onChange={(e) => applyPatch((sc) => { sc.output = { ...(sc.output || {}) }; sc.output.sharpen = { strength: Number(e.target.value) || 0.5 }; })} />
          </label>
        )}
        {has(sceneText, "output.motionBlur") && (
          <label style={label}>动态模糊强度
            <input type="number" step="0.05" min={0} max={1} style={input} value={typeof field(sceneText, "output.motionBlur") === "object" ? (field(sceneText, "output.motionBlur.intensity") ?? 0.5) : 0.5}
              onChange={(e) => applyPatch((sc) => { sc.output = { ...(sc.output || {}) }; sc.output.motionBlur = { intensity: Number(e.target.value) || 0.5 }; })} />
          </label>
        )}
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5 }}>
          <input type="checkbox" checked={field(sceneText, "output.gpu") !== false}
            onChange={(e) => applyPatch((sc) => { sc.output = { ...(sc.output || {}), gpu: e.target.checked }; })} />硬件编码（自动探测）
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5 }}>
          <input type="checkbox" checked={field(sceneText, "output.chapters") !== false}
            onChange={(e) => applyPatch((sc) => { sc.output = { ...(sc.output || {}), chapters: e.target.checked }; })} />章节 + VTT + 报告
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5 }}>
          <input type="checkbox" checked={field(sceneText, "output.embedSubtitles") !== false}
            onChange={(e) => applyPatch((sc) => { sc.output = { ...(sc.output || {}), embedSubtitles: e.target.checked }; })} />字幕软轨（内嵌 mov_text，可切换 CC）
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5 }}>
          <input type="checkbox" checked={has(sceneText, "output.metadata")}
            onChange={(e) => applyPatch((sc) => {
              sc.output = { ...(sc.output || {}) };
              if (!e.target.checked) delete sc.output.metadata;
              else sc.output.metadata = { title: "" };
            })} />MP4 元数据（title/artist/…）
        </label>
        {has(sceneText, "output.metadata") && (
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
            {["title", "artist", "description", "comment", "copyright"].map((key) => (
              <label key={key} style={label}>{key}
                <input style={input} value={field(sceneText, `output.metadata.${key}`) || ""}
                  onChange={(e) => applyPatch((sc) => {
                    sc.output = { ...(sc.output || {}), metadata: { ...(sc.output.metadata || {}) } };
                    const v = e.target.value;
                    if (v) sc.output.metadata[key] = v; else delete sc.output.metadata[key];
                    if (!Object.keys(sc.output.metadata).length) delete sc.output.metadata;
                  })} />
              </label>
            ))}
          </div>
        )}
      </div>

          <div style={{ ...card, gap: 6 }}>
            <strong style={{ fontSize: 11.5 }}>Generation provider</strong>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
              <label style={label}>Provider
                <select style={input} value={String(field(sceneText, "generation.provider") || "mock")}
                  onChange={(e) => applyPatch((sc) => { sc.generation = { ...(sc.generation || {}), provider: e.target.value }; })}>
                  <option value="mock">mock</option>
                  <option value="openai">openai-compatible</option>
                  <option value="zhipu">zhipu bigmodel</option>
                  <option value="pollinations">pollinations (anonymous)</option>
                  <option value="cloudflare">cloudflare workers ai</option>
                </select>
              </label>
              <label style={label}>Model
                <input style={input} list="vs-gen-models" placeholder="zhipu/cogview-3-flash" value={String(field(sceneText, "generation.model") || "")}
                  onChange={(e) => applyPatch((sc) => { sc.generation = { ...(sc.generation || {}) }; if (e.target.value.trim()) sc.generation.model = e.target.value.trim(); else delete sc.generation.model; })} />
                <datalist id="vs-gen-models">
                  {genModels.map((m) => <option key={m.ref} value={m.ref}>{m.source === "core" ? "host" : "registry"} · {m.kind}</option>)}
                </datalist>
              </label>
            </div>
            <label style={label}>Base URL
              <input style={input} placeholder="https://api.openai.com/v1" value={String(field(sceneText, "generation.baseUrl") || "")}
                onChange={(e) => applyPatch((sc) => { sc.generation = { ...(sc.generation || {}) }; if (e.target.value.trim()) sc.generation.baseUrl = e.target.value.trim(); else delete sc.generation.baseUrl; })} />
            </label>
            <label style={label}>API key env
              <input style={input} placeholder="OPENAI_API_KEY" value={String(field(sceneText, "generation.apiKeyEnv") || "")}
                onChange={(e) => applyPatch((sc) => { sc.generation = { ...(sc.generation || {}) }; if (e.target.value.trim()) sc.generation.apiKeyEnv = e.target.value.trim(); else delete sc.generation.apiKeyEnv; })} />
            </label>
            <label style={label}>API key vault alias
              <input style={input} placeholder="zhipu-key (aiti-secret-vault)" value={String(field(sceneText, "generation.apiKeyVault") || "")}
                onChange={(e) => applyPatch((sc) => { sc.generation = { ...(sc.generation || {}) }; if (e.target.value.trim()) sc.generation.apiKeyVault = e.target.value.trim(); else delete sc.generation.apiKeyVault; })} />
            </label>
            <div style={{ ...muted, fontSize: 10.5 }}>
              {translateUiText("Model 填 registry 引用（如 zhipu/cogview-3-flash）时以 registry 为准，忽略下面的 baseUrl / key 字段")}
            </div>
            <label style={label}>Cloudflare account id
              <input style={input} placeholder="account id (provider=cloudflare)" value={String(field(sceneText, "generation.accountId") || "")}
                onChange={(e) => applyPatch((sc) => { sc.generation = { ...(sc.generation || {}) }; if (e.target.value.trim()) sc.generation.accountId = e.target.value.trim(); else delete sc.generation.accountId; })} />
            </label>
            <label style={label}>Fallback providers
              <input style={input} placeholder="pollinations, mock" value={(Array.isArray(field(sceneText, "generation.fallback")) ? field(sceneText, "generation.fallback") : []).join(", ")}
                onChange={(e) => applyPatch((sc) => { sc.generation = { ...(sc.generation || {}) }; const list = e.target.value.split(",").map((x) => x.trim()).filter(Boolean); if (list.length) sc.generation.fallback = list; else delete sc.generation.fallback; })} />
            </label>
          </div>
          <GenPreflight projectId={projectId} />
          <GenerationRegistryPanel />
      <div style={card}>
        <strong style={{ fontSize: 12 }}>人工确认交互</strong>
        <label style={label}>默认录制等待
          <select style={input} value={field(sceneText, "interaction.pauseCapture") === false ? "keep" : "cut"}
            onChange={(e) => applyPatch((sc) => {
              sc.interaction = { ...(sc.interaction || {}), pauseCapture: e.target.value === "cut" };
            })}>
            <option value="cut">剪掉等待（默认）</option>
            <option value="keep">保留等待（手动操作/教学）</option>
          </select>
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5 }}>
          <input type="checkbox" checked={field(sceneText, "interaction.showInPage") === true}
            onChange={(e) => applyPatch((sc) => { sc.interaction = { ...(sc.interaction || {}), showInPage: e.target.checked }; })} />
          在录制画面顶部显示操作提示（保留等待时默认开）
        </label>
        <div style={{ ...muted, fontSize: 10.5, lineHeight: 1.5 }}>
          单步可在检查器里覆盖；保留等待适合自动化难的操作或教学引导。手动操作时把 target.headless 设为 false。
        </div>
      </div>

      <div style={card}>
        <strong style={{ fontSize: 12 }}>录制 surface</strong>
        <label style={label}>目标
          <select style={input} value={String(field(sceneText, "surface") || "browser")}
            onChange={(e) => applyPatch((sc) => { sc.surface = e.target.value; })}>
            <option value="browser">browser：Playwright 页面</option>
            <option value="desktop">desktop：X11/VNC 桌面</option>
          </select>
        </label>
        <div style={{ ...muted, fontSize: 10.5, lineHeight: 1.45 }}>
          desktop 需要 Linux/X11、ffmpeg、xdotool、wmctrl；步骤用 os-* 动作（见方案 §31）。
        </div>
      </div>

      {String(field(sceneText, "surface") || "browser") === "desktop" && (
        <div style={card}>
          <strong style={{ fontSize: 12 }}>桌面捕获</strong>
          <label style={label}>显示器（多屏）
            <div style={{ display: "flex", gap: 5 }}>
              <select style={input} value={captureMonitor}
                onChange={(e) => {
                  const name = e.target.value;
                  const m = monitors.find((x) => x.name === name);
                  applyPatch((sc) => {
                    const capture = { ...(sc.system?.capture || {}) };
                    if (name) { capture.monitor = name; capture.region = { x: 0, y: 0, width: m?.width || 0, height: m?.height || 0 }; delete capture.window; }
                    else delete capture.monitor;
                    sc.system = { ...(sc.system || {}), capture };
                  });
                }}>
                <option value="">自动（整个桌面）</option>
                {monitors.map((m) => <option key={m.index} value={m.name}>{m.name}{m.primary ? " · primary" : ""} · {m.width}×{m.height} @ {m.x},{m.y}</option>)}
              </select>
              <button type="button" style={btn} onClick={() => void loadMonitors()} title="读取 xrandr 显示器列表">⟳</button>
            </div>
            {monitorMsg && <span style={{ ...muted, fontSize: 10 }}>{translateUiText(monitorMsg)}</span>}
          </label>
          <label style={label}>窗口（可选；优先于 region）
            <div style={{ display: "flex", gap: 5 }}>
              <select style={input} value={captureWindow}
                onChange={(e) => {
                  const title = e.target.value;
                  const w = windows.find((r) => r.title === title);
                  applyPatch((sc) => {
                    const capture = { ...(sc.system?.capture || {}) };
                    if (title) capture.window = title; else delete capture.window;
                    if (w) capture.region = { x: w.x, y: w.y, width: w.width, height: w.height };
                    sc.system = { ...(sc.system || {}), capture };
                  });
                }}>
                <option value="">（使用下方 region）</option>
                {windows.map((w) => <option key={w.id} value={w.title}>{w.title} · {w.width}×{w.height}</option>)}
              </select>
              <button type="button" style={btn} onClick={() => void loadWindows()} title="读取当前桌面的窗口列表">⟳</button>
            </div>
            <input style={{ ...input, marginTop: 4 }} value={captureWindow} placeholder="或输入标题/正则，如 ^Terminal$"
              onChange={(e) => applyPatch((sc) => { sc.system = { ...(sc.system || {}), capture: { ...(sc.system?.capture || {}), window: e.target.value || undefined } }; })} />
            {winMsg && <span style={{ ...muted, fontSize: 10 }}>{translateUiText(winMsg)}</span>}
          </label>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(4,minmax(0,1fr))", gap: 6 }}>
            {([["x", "x"], ["y", "y"], ["width", "w"], ["height", "h"]] as const).map(([k, labelText]) => (
              <label key={k} style={label}>{labelText}
                <input type="number" style={input} value={Number(field(sceneText, `system.capture.region.${k}`)) || 0}
                  onChange={(e) => applyPatch((sc) => {
                    const capture = { ...(sc.system?.capture || {}) };
                    capture.region = { ...(capture.region || { x: 0, y: 0, width: 1280, height: 720 }), [k]: Math.max(0, Number(e.target.value) || 0) };
                    sc.system = { ...(sc.system || {}), capture };
                  })} />
              </label>
            ))}
          </div>
          <label style={label}>输入驱动
            <select style={input} value={String(field(sceneText, "system.driver") || "native")}
              onChange={(e) => applyPatch((sc) => { sc.system = { ...(sc.system || {}), driver: e.target.value }; })}>
              <option value="native">native（xdotool / wmctrl）</option>
              <option value="mcp">mcp（computer-use MCP stdio）</option>
            </select>
          </label>
          {String(field(sceneText, "system.driver") || "native") === "mcp" && (
            <>
              <label style={label}>MCP command
                <input style={input} placeholder="npx" value={String(field(sceneText, "system.mcp.command") || "")}
                  onChange={(e) => applyPatch((sc) => { sc.system = { ...(sc.system || {}), mcp: { ...(sc.system?.mcp || {}), command: e.target.value || undefined } }; })} />
              </label>
              <label style={label}>MCP args（空格分隔）
                <input style={input} placeholder="--yes computer-use-mcp" value={(field(sceneText, "system.mcp.args") || []).join(" ")}
                  onChange={(e) => applyPatch((sc) => { sc.system = { ...(sc.system || {}), mcp: { ...(sc.system?.mcp || {}), args: e.target.value.trim() ? e.target.value.trim().split(/\s+/) : undefined } }; })} />
              </label>
            </>
          )}
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11 }}>
            <input type="checkbox" checked={field(sceneText, "system.capture.follow") === true}
              onChange={(e) => applyPatch((sc) => { sc.system = { ...(sc.system || {}), capture: { ...(sc.system?.capture || {}), follow: e.target.checked || undefined } }; })} />
            跟随窗口（每步重新读取位置；全屏录制后裁切）
          </label>
          <label style={label}>交互式覆盖窗口 HTML（桌面）
            <input style={input} placeholder="overlays/pet.html" value={String(field(sceneText, "system.overlayWindow.src") || "")}
              onChange={(e) => applyPatch((sc) => {
                sc.system = { ...(sc.system || {}) };
                const ow = { ...(sc.system.overlayWindow || {}), src: e.target.value.trim() };
                if (!ow.src) delete sc.system.overlayWindow; else sc.system.overlayWindow = ow;
              })} />
          </label>
          {field(sceneText, "system.overlayWindow.src") && (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(4,minmax(0,1fr))", gap: 6 }}>
              {(["x", "y", "width", "height"] as const).map((k) => (
                <label key={k} style={label}>{k}
                  <input type="number" min={0} style={input} value={Number(field(sceneText, `system.overlayWindow.${k}`) ?? (k === "width" ? 640 : k === "height" ? 360 : 0))}
                    onChange={(e) => applyPatch((sc) => { sc.system = { ...(sc.system || {}) }; sc.system.overlayWindow = { ...(sc.system.overlayWindow || {}), [k]: Math.max(0, Number(e.target.value) || 0) }; })} />
                </label>
              ))}
            </div>
          )}
          {field(sceneText, "system.overlayWindow.src") && (
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
              {(["enter", "exit"] as const).map((phase) => {
                const type = String(field(sceneText, `system.overlayWindow.${phase}.type`) || "");
                const ms = Number(field(sceneText, `system.overlayWindow.${phase}.durationMs`)) || 500;
                return (
                  <div key={phase} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <label style={label}>{phase === "enter" ? "Enter animation" : "Exit animation"}
                      <select style={input} value={type} onChange={(e) => applyPatch((sc) => {
                        sc.system = { ...(sc.system || {}) };
                        const ow = { ...(sc.system.overlayWindow || {}) };
                        if (!e.target.value) delete ow[phase]; else ow[phase] = { ...(ow[phase] || {}), type: e.target.value };
                        sc.system.overlayWindow = ow;
                      })}>
                        <option value="">None</option>
                        <option value="fade">Fade</option>
                        <option value="slide-left">Slide left</option>
                        <option value="slide-right">Slide right</option>
                        <option value="slide-up">Slide up</option>
                        <option value="slide-down">Slide down</option>
                      </select>
                    </label>
                    {type && <label style={label}>Duration ms
                      <input type="number" min={100} max={3000} style={input} value={ms}
                        onChange={(e) => applyPatch((sc) => { sc.system = { ...(sc.system || {}) }; const ow = { ...(sc.system.overlayWindow || {}) }; ow[phase] = { ...(ow[phase] || {}), durationMs: Math.max(100, Math.min(3000, Number(e.target.value) || 500)) }; sc.system.overlayWindow = ow; })} />
                    </label>}
                  </div>
                );
              })}
            </div>
          )}
          {field(sceneText, "system.overlayWindow.src") && (
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11 }}>
              <input type="checkbox" checked={field(sceneText, "system.overlayWindow.interactive") !== false}
                onChange={(e) => applyPatch((sc) => { sc.system = { ...(sc.system || {}) }; sc.system.overlayWindow = { ...(sc.system.overlayWindow || {}), interactive: e.target.checked }; })} />
              允许鼠标/键盘交互（取消则点击穿透）
            </label>
          )}
          <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
            <button type="button" style={btn} onClick={() => {
              const w = windows.find((r) => r.title === captureWindow);
              if (w) applyPatch((sc) => { sc.system = { ...(sc.system || {}), capture: { ...(sc.system?.capture || {}), region: { x: w.x, y: w.y, width: w.width, height: w.height } } }; });
              setWinMsg(w ? `已重读区域：${w.x},${w.y} ${w.width}×${w.height}` : "先选择或输入一个窗口");
            }}>重读窗口区域</button>
            <button type="button" style={btn} onClick={previewCapture}>预览采集画面</button>
            <button type="button" style={btn} onClick={() => void openPicker()} title="全屏预览后用鼠标拖拽框选区域">框选区域</button>
            <label style={{ ...label, flexDirection: "row", alignItems: "center", gap: 4 }}>fps
              <input type="number" min={5} max={60} style={{ ...input, width: 70 }} value={Number(field(sceneText, "system.capture.fps")) || 30}
                onChange={(e) => applyPatch((sc) => { sc.system = { ...(sc.system || {}), capture: { ...(sc.system?.capture || {}), fps: Math.max(5, Math.min(60, Number(e.target.value) || 30)) } }; })} />
            </label>
          </div>
          {previewUrl && (
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <img src={previewUrl} alt="" style={{ width: "100%", maxHeight: 220, objectFit: "contain", borderRadius: 6, border: "1px solid var(--border)", background: "#000" }}
                onLoad={() => setPreviewMsg((m) => m.startsWith("加载失败") ? m : `${m} · 已读取`)}
                onError={() => setPreviewMsg("加载失败：检查显示/窗口/区域")} />
              <span style={{ ...muted, fontSize: 10 }}>{translateUiText(previewMsg)}</span>
            </div>
          )}
          <label style={label}>字幕窗口后端
            <select style={input} value={String(field(sceneText, "system.caption.backend") || "auto")}
              onChange={(e) => applyPatch((sc) => { sc.system = { ...(sc.system || {}), caption: { ...(sc.system?.caption || {}), backend: e.target.value } }; })}>
              <option value="auto">auto（按桌面/合成器检测）</option>
              <option value="widget">widget（aiti-desktop-widget 无框窗）</option>
              <option value="gtk">gtk（无 Chrome 提示）</option>
              <option value="shared">shared（Playwright 字幕条）</option>
            </select>
          </label>
          <label style={label}>aiti-desktop-widget 命令（可选）
            <input style={input} placeholder="aiti-desktop-widget 或 /path/to/aiti-desktop-widget"
              value={String(field(sceneText, "system.caption.desktopWidgetBin") || "")}
              onChange={(e) => applyPatch((sc) => { sc.system = { ...(sc.system || {}), caption: { ...(sc.system?.caption || {}), desktopWidgetBin: e.target.value.trim() || undefined } }; })} />
          </label>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(4,minmax(0,1fr))", gap: 6 }}>
            <label style={label}>字幕字号
              <input type="number" min={10} max={120} style={input} value={Number(field(sceneText, "system.caption.style.fontSize") ?? 30)}
                onChange={(e) => applyPatch((sc) => { sc.system = { ...(sc.system || {}), caption: { ...(sc.system?.caption || {}), style: { ...(sc.system?.caption?.style || {}), fontSize: Math.max(10, Math.min(120, Number(e.target.value) || 30)) } } }; })} />
            </label>
            <label style={label}>文字颜色
              <input style={input} placeholder="#f5f7fa" value={String(field(sceneText, "system.caption.style.color") || "")}
                onChange={(e) => applyPatch((sc) => { sc.system = { ...(sc.system || {}), caption: { ...(sc.system?.caption || {}), style: { ...(sc.system?.caption?.style || {}), color: e.target.value.trim() || undefined } } }; })} />
            </label>
            <label style={label}>背景（transparent=纯文字）
              <input style={input} placeholder="rgba(12,14,18,.92)" value={String(field(sceneText, "system.caption.style.background") || "")}
                onChange={(e) => applyPatch((sc) => { sc.system = { ...(sc.system || {}), caption: { ...(sc.system?.caption || {}), style: { ...(sc.system?.caption?.style || {}), background: e.target.value.trim() || undefined } } }; })} />
            </label>
            <label style={label}>圆角
              <input type="number" min={0} max={80} style={input} value={Number(field(sceneText, "system.caption.style.radius") ?? 14)}
                onChange={(e) => applyPatch((sc) => { sc.system = { ...(sc.system || {}), caption: { ...(sc.system?.caption || {}), style: { ...(sc.system?.caption?.style || {}), radius: Math.max(0, Math.min(80, Number(e.target.value) || 0)) } } }; })} />
            </label>
          </div>
          <div style={{ ...muted, fontSize: 10.5, lineHeight: 1.45 }}>
            字幕样式只作用于 widget/shared 字幕条；背景填 <code>transparent</code> 为纯文字（保留文字阴影），也可填 <code>rgba(...)</code> 调透明度。gtk 后端不受影响。auto 优先 aiti-desktop-widget（URL 无框窗），再回退 GTK/共享字幕条。
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11 }}>
            <input type="checkbox" checked={field(sceneText, "system.audio.system") === true}
              onChange={(e) => applyPatch((sc) => { sc.system = { ...(sc.system || {}), audio: { ...(sc.system?.audio || {}), system: e.target.checked } }; })} />
            采集系统音频（PulseAudio monitor，默认关）
          </label>
          {field(sceneText, "system.audio.system") === true && (
            <>
              <label style={label}>系统音频音量
                <input type="number" step="0.05" min={0} max={1} style={input} value={Number(field(sceneText, "system.audio.volume") ?? 0.6)}
                  onChange={(e) => applyPatch((sc) => { sc.system = { ...(sc.system || {}), audio: { ...(sc.system?.audio || {}), volume: Math.max(0, Math.min(1, Number(e.target.value) || 0)) } }; })} />
              </label>
              <label style={label}>系统音频设备（非 Linux）
                <input style={input} placeholder="auto / DirectShow name / AVFoundation index" value={String(field(sceneText, "system.audio.device") || "")}
                  onChange={(e) => applyPatch((sc) => { sc.system = { ...(sc.system || {}), audio: { ...(sc.system?.audio || {}), device: e.target.value.trim() || undefined } }; })} />
              </label>
            </>
          )}
          <div style={{ ...muted, fontSize: 10.5, lineHeight: 1.45 }}>
            窗口模式在每次录制前重新读取客户区几何（手动重锁=移动窗口后重新运行/重读）；预览用同一 x11grab 输入，避免录错区域。开启「跟随窗口」后录制全屏并在每个步骤按窗口几何裁切（步骤内移动冻结，下一步跟上）。桌面 surface 需要 X11/VNC。
          </div>
        </div>
      )}

      {String(field(sceneText, "surface") || "browser") === "desktop" && (
        <div style={card}>
          <strong style={{ fontSize: 12 }}>可见浏览器（hybrid）</strong>
          <label style={label}>URL
            <input style={input} value={String(field(sceneText, "browser.url") || "")} placeholder="http://127.0.0.1:8899/"
              onChange={(e) => applyPatch((sc) => { sc.browser = { ...(sc.browser || {}), url: e.target.value || undefined }; })} />
          </label>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3,minmax(0,1fr))", gap: 6 }}>
            <label style={label}>宽
              <input type="number" min={200} max={3840} style={input} value={Number(field(sceneText, "browser.width")) || 1280}
                onChange={(e) => applyPatch((sc) => { sc.browser = { ...(sc.browser || {}), width: Math.max(200, Number(e.target.value) || 1280) }; })} />
            </label>
            <label style={label}>高
              <input type="number" min={200} max={2160} style={input} value={Number(field(sceneText, "browser.height")) || 720}
                onChange={(e) => applyPatch((sc) => { sc.browser = { ...(sc.browser || {}), height: Math.max(200, Number(e.target.value) || 720) }; })} />
            </label>
            <label style={label}>窗口标题（可选）
              <input style={input} value={String(field(sceneText, "browser.title") || "")} placeholder="Demo Studio Fixture"
                onChange={(e) => applyPatch((sc) => { sc.browser = { ...(sc.browser || {}), title: e.target.value || undefined }; })} />
            </label>
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11 }}>
            <input type="checkbox" checked={field(sceneText, "browser.appMode") === true}
              onChange={(e) => applyPatch((sc) => { sc.browser = { ...(sc.browser || {}), appMode: e.target.checked || undefined }; })} />
            无标签/地址栏（--app）
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11 }}>
            <input type="checkbox" checked={field(sceneText, "browser.kiosk") === true}
              onChange={(e) => applyPatch((sc) => { sc.browser = { ...(sc.browser || {}), kiosk: e.target.checked || undefined }; })} />
            全屏 kiosk
          </label>
          <label style={label}>持久 profile（可选；工程内相对目录）
            <input style={input} value={String(field(sceneText, "browser.profile") || "")} placeholder=".browser-profile"
              onChange={(e) => applyPatch((sc) => { sc.browser = { ...(sc.browser || {}), profile: e.target.value || undefined }; })} />
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11 }}>
            <input type="checkbox" checked={field(sceneText, "browser.captureSegments") === true}
              onChange={(e) => applyPatch((sc) => { sc.browser = { ...(sc.browser || {}), captureSegments: e.target.checked || undefined }; })} />
            浏览器步骤切换页面捕获
          </label>
          {field(sceneText, "browser.captureSegments") === true && (
            <div style={{ display: "grid", gridTemplateColumns: "1fr 90px", gap: 6 }}>
              <label style={label}>段切换
                <select style={input} value={String(field(sceneText, "browser.segmentTransition.type") || "none")}
                  onChange={(e) => applyPatch((sc) => { sc.browser = { ...(sc.browser || {}), segmentTransition: { ...(sc.browser?.segmentTransition || {}), type: e.target.value } }; })}>
                  <option value="none">硬切（默认）</option>
                  <option value="dip">黑场淡入淡出</option>
                  <option value="crossfade">交叉淡化（直接混合）</option>
                  <option value="wipe-left">左划（wipe-left）</option>
                  <option value="wipe-right">右划（wipe-right）</option>
                </select>
              </label>
              <label style={label}>Duration ms
                <input type="number" min={50} max={1000} style={input} disabled={String(field(sceneText, "browser.segmentTransition.type") || "none") === "none"}
                  value={Number(field(sceneText, "browser.segmentTransition.ms") ?? 200)}
                  onChange={(e) => applyPatch((sc) => { sc.browser = { ...(sc.browser || {}), segmentTransition: { ...(sc.browser?.segmentTransition || {}), ms: Math.max(50, Math.min(1000, Number(e.target.value) || 200)) } }; })} />
              </label>
            </div>
          )}
          <div style={{ ...muted, fontSize: 10.5, lineHeight: 1.45 }}>
            hybrid：桌面 x11grab 全录；开启切换后 browser-* 步骤改用页面 CDP 帧替换对应区间（清晰、不受遮挡），其余步骤仍录桌面。段切换可选硬切、黑场淡入淡出、交叉淡化或左右划；时长保持不变。
          </div>
        </div>
      )}

      <div style={card}>
        <strong style={{ fontSize: 12 }}>动态旁白</strong>
        <label style={label}>解析时机
          <select style={input} value={String(field(sceneText, "dynamic.resolveAt") || "runtime")}
            onChange={(e) => applyPatch((sc) => { sc.dynamic = { ...(sc.dynamic || {}), resolveAt: e.target.value }; })}>
            <option value="runtime">runtime：录制时解析（默认）</option>
            <option value="plan">plan：录制前 dry-run 预解析</option>
          </select>
        </label>
        <label style={label}>Live 抢占策略
          <select style={input} value={String(field(sceneText, "dynamic.narrationPolicy") || "preempt")}
            onChange={(e) => applyPatch((sc) => { sc.dynamic = { ...(sc.dynamic || {}), narrationPolicy: e.target.value }; })}>
            <option value="preempt">preempt：停当前旁白，等 TTS 后起播</option>
            <option value="continue">continue：不主动打断当前旁白</option>
          </select>
        </label>
        <div style={{ ...muted, fontSize: 10.5, lineHeight: 1.45 }}>
          仅 live 模式生效；record / live archive 的最终音频仍按时间轴混音。
        </div>
      </div>

      <div style={card}>
        <strong style={{ fontSize: 12 }}>隐私打码</strong>
        <div style={{ ...muted, fontSize: 10.5, lineHeight: 1.45 }}>
          录制前遮住匹配的页面元素。mosaic 对 img/video 做像素化（普通节点回退 CSS blur）；blur/cover 为纯 CSS。全局规则一直生效；填写「仅步骤」后只在这些 step name/id 期间启用。
        </div>
        {(Array.isArray(field(sceneText, "redact")) ? field(sceneText, "redact") : []).map((r: any, i: number) => (
          <div key={i} style={{ display: "grid", gridTemplateColumns: "minmax(0,1.5fr) 86px 64px 64px 24px", gap: 4, alignItems: "center" }}>
            <input style={input} placeholder="CSS selector, e.g. img.avatar" value={String(r?.selector || "")}
              onChange={(e) => applyPatch((sc) => { sc.redact = [...(sc.redact || [])]; sc.redact[i] = { ...sc.redact[i], selector: e.target.value }; })} />
            <select style={input} value={String(r?.mode || "mosaic")}
              onChange={(e) => applyPatch((sc) => { sc.redact = [...(sc.redact || [])]; sc.redact[i] = { ...sc.redact[i], mode: e.target.value }; })}>
              <option value="mosaic">mosaic</option><option value="blur">blur</option><option value="cover">cover</option>
            </select>
            <input type="number" min={4} max={64} style={input} title="mosaic 像素块大小" value={Number(r?.blocks) || 12}
              onChange={(e) => applyPatch((sc) => { sc.redact = [...(sc.redact || [])]; sc.redact[i] = { ...sc.redact[i], blocks: Number(e.target.value) || 12 }; })} />
            <input style={input} title="打码颜色" value={String(r?.color || "#111111")}
              onChange={(e) => applyPatch((sc) => { sc.redact = [...(sc.redact || [])]; sc.redact[i] = { ...sc.redact[i], color: e.target.value }; })} />
            <button type="button" style={{ ...btn, padding: "2px 5px", color: "#dc2626" }} title="删除打码规则"
              onClick={() => applyPatch((sc) => { sc.redact = (sc.redact || []).filter((_: any, j: number) => j !== i); if (!sc.redact.length) delete sc.redact; })}>✕</button>
            <div style={{ gridColumn: "1 / -1", display: "grid", gridTemplateColumns: "repeat(5,minmax(0,1fr)) auto", gap: 4, alignItems: "center" }}>
              {([['x','x'],['y','y'],['width','w'],['height','h']] as const).map(([k,label]) => (
                <input key={k} type="number" min={0} max={100} step={1} style={input}
                  title={`区域 ${label}（%）`} placeholder={label}
                  value={Math.round(Number(r?.region?.[k] ?? (k === "width" || k === "height" ? 1 : 0)) * 100)}
                  onChange={(e) => applyPatch((sc) => {
                    sc.redact = [...(sc.redact || [])];
                    const cur = sc.redact[i]?.region || { x: 0, y: 0, width: 1, height: 1 };
                    sc.redact[i] = { ...sc.redact[i], region: { ...cur, [k]: Math.max(0, Math.min(1, (Number(e.target.value) || 0) / 100)) } };
                  })} />
              ))}
              <input type="number" min={0} max={200} style={input} title="区域 padding（px）" placeholder="pad"
                value={Number(r?.region?.padding) || 0}
                onChange={(e) => applyPatch((sc) => {
                  sc.redact = [...(sc.redact || [])];
                  sc.redact[i] = { ...sc.redact[i], region: { ...(sc.redact[i]?.region || { x: 0, y: 0, width: 1, height: 1 }), padding: Math.max(0, Number(e.target.value) || 0) } };
                })} />
              <button type="button" style={btn} title="恢复全元素" onClick={() => applyPatch((sc) => { sc.redact = [...(sc.redact || [])]; delete sc.redact[i].region; })}>全元素</button>
            </div>
            <div style={{ gridColumn: "1 / -1", display: "flex", gap: 6, alignItems: "center" }}>
              <span style={{ ...muted, fontSize: 10.5, whiteSpace: "nowrap" }}>仅步骤</span>
              <input style={input} placeholder="步骤 name / id，逗号分隔；空 = 全局" value={(Array.isArray(r?.steps) ? r.steps : []).join(", ")}
                title="只在匹配这些步骤 name/id 时启用；留空则整个场景都启用"
                onChange={(e) => applyPatch((sc) => {
                  sc.redact = [...(sc.redact || [])];
                  const names = e.target.value.split(",").map((v) => v.trim()).filter(Boolean);
                  if (names.length) sc.redact[i] = { ...sc.redact[i], steps: names };
                  else { const next = { ...sc.redact[i] }; delete next.steps; sc.redact[i] = next; }
                })} />
            </div>
          </div>
        ))}
        <button type="button" style={btn} onClick={() => applyPatch((sc) => { sc.redact = [...(sc.redact || []), { selector: "", mode: "mosaic", blocks: 12, blur: 16, color: "#111111" }]; })}>＋ 添加打码规则</button>
        <div style={{ ...muted, fontSize: 10 }}>第三列是 mosaic 像素块大小，最后一列是打码颜色。下方 x/y/w/h 是相对元素内部的百分比区域；留空/恢复全元素则遮住整个元素。</div>
      </div>

      <div style={card}>
        <strong style={{ fontSize: 12 }}>附加格式</strong>
        <div style={{ ...row, gap: 10 }}>
          {["9:16", "1:1", "gif"].map((f) => (
            <label key={f} style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11.5 }}>
              <input type="checkbox" checked={(field(sceneText, "output.formats") || []).includes(f)}
                onChange={(e) => applyPatch((sc) => {
                  sc.output = { ...(sc.output || {}) };
                  const cur = new Set(Array.isArray(sc.output.formats) ? sc.output.formats : []);
                  if (e.target.checked) cur.add(f); else cur.delete(f);
                  if (cur.size) sc.output.formats = Array.from(cur); else delete sc.output.formats;
                })} />{f}
            </label>
          ))}
        </div>
        <div style={{ ...muted, fontSize: 10.5, lineHeight: 1.5 }}>9:16 / 1:1 为模糊填充 + 主画面居中（不带烧录字幕）；GIF 用于 README，文件较大。</div>
      </div>

      <div style={card}>
        <strong style={{ fontSize: 12 }}>旁白引擎</strong>
        <label style={label}>视频语言 / 字幕语言
          <select style={input} value={activeLanguage} onChange={(e) => changeLanguage(e.target.value)}>
            {languageOptions.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
          </select>
        </label>
        <div style={{ ...muted, fontSize: 10.5, lineHeight: 1.45 }}>
          源语言：{languageLabel(baseLanguage)}。{activeLanguage !== baseLanguage ? (missingTranslations ? `${missingTranslations} 段旁白缺少翻译，将回退源语言。` : "翻译齐全。") : "编辑的是源语言旁白。"}
        </div>
        <label style={label}>引擎
          <select style={input} value={ttsEngine}
            onChange={(e) => applyPatch((sc) => {
              const next = e.target.value;
              sc.tts = { ...(sc.tts || {}), engine: next };
              if (next === "local" && (!sc.tts.voice || isKnownDefaultVoice(sc.tts.voice))) sc.tts.voice = "hojo_zh_f_01";
            })}>
            {TTS_ENGINES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
          </select>
        </label>
        <label style={label}>音色
          <input style={input} list={ttsEngine === "local" ? "vs-local-voices" : undefined} placeholder={ttsEngine === "local" ? "hojo_zh_f_01" : defaultVoiceForLanguage(activeLanguage)} value={field(sceneText, "tts.voice") || ""}
            onChange={(e) => applyPatch((sc) => { sc.tts = { ...(sc.tts || {}), voice: e.target.value }; })} />
          {ttsEngine === "local" && localTts?.voices?.length ? (
            <datalist id="vs-local-voices">{localTts.voices.map((v) => <option key={v.name} value={v.name} />)}</datalist>
          ) : null}
        </label>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
          <label style={label}>baseUrl
            <input style={input} placeholder="http://127.0.0.1:8768/v1" value={field(sceneText, "tts.baseUrl") || ""}
              onChange={(e) => applyPatch((sc) => { sc.tts = { ...(sc.tts || {}), baseUrl: e.target.value || undefined }; })} />
          </label>
          <label style={label}>model
            <input style={input} placeholder="tts-1 / bulbul:v2" value={field(sceneText, "tts.model") || ""}
              onChange={(e) => applyPatch((sc) => { sc.tts = { ...(sc.tts || {}), model: e.target.value || undefined }; })} />
          </label>
          <label style={label}>语言 lang
            <input style={input} placeholder="zh-CN / hi-IN" value={field(sceneText, "tts.lang") || ""}
              onChange={(e) => applyPatch((sc) => { sc.tts = { ...(sc.tts || {}), lang: e.target.value || undefined }; })} />
          </label>
          <label style={label}>API key env
            <input style={input} placeholder="OPENAI_API_KEY" value={field(sceneText, "tts.apiKeyEnv") || ""}
              onChange={(e) => applyPatch((sc) => { sc.tts = { ...(sc.tts || {}), apiKeyEnv: e.target.value || undefined }; })} />
          </label>
          <label style={label}>API key vault alias
            <input style={input} placeholder="openai-key" value={field(sceneText, "tts.apiKeyVault") || ""}
              onChange={(e) => applyPatch((sc) => { sc.tts = { ...(sc.tts || {}), apiKeyVault: e.target.value || undefined }; })} />
          </label>
        </div>
        {ttsEngine === "local" && (
          <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
            <button type="button" style={btn} disabled={localTtsBusy} onClick={() => void probeLocalTts()}>
              {localTtsBusy ? "探测中…" : "探测本地 TTS 服务"}
            </button>
            {localTts && (localTts.reachable
              ? <span style={{ fontSize: 10.5, color: "#16a34a" }}>{translateUiText(`已连接 · ${localTts.voices?.length || 0} 个音色`)}</span>
              : <span style={{ fontSize: 10.5, color: "#dc2626" }}>{translateUiText(`${localTts.error || "不可达"}；请在 aiti-ai-speek 设置 → 本地 TTS 检查/启动服务`)}</span>)}
          </div>
        )}
        <div style={{ ...muted, fontSize: 10.5, lineHeight: 1.5 }}>
          vendor 引擎需要环境变量：OPENAI_API_KEY / ELEVENLABS_API_KEY / GEMINI_API_KEY / SARVAM_API_KEY；Kokoro 需在共享根安装 kokoro-js。
          {ttsEngine === "local" ? " 本地服务默认 http://127.0.0.1:8768/v1（speek Hojo/Qwen3），无需 API key。" : ""}
        </div>
      </div>

      {(picker || pickerErr) && (
        <div style={{ position: "fixed", inset: 0, zIndex: 6000, background: "rgba(0,0,0,.68)", display: "flex", alignItems: "center", justifyContent: "center", padding: 18 }}>
          <div style={{ width: "min(94vw, 1200px)", maxHeight: "92vh", overflow: "auto", background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 12, padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <strong style={{ fontSize: 12 }}>全屏框选采集区域</strong>
              {picker && <span style={{ ...muted, fontSize: 10.5 }}>{picker.width}×{picker.height} · 拖拽选择，松开应用</span>}
              <div style={{ flex: 1 }} />
              <button type="button" style={btn} onClick={() => { setPicker(null); setDrag(null); setPickerErr(""); }}>✕</button>
            </div>
            {pickerErr && <div style={{ fontSize: 11, color: "#dc2626" }}>{pickerErr}</div>}
            {picker && (
              <>
                <div style={{ position: "relative", lineHeight: 0, cursor: "crosshair", userSelect: "none", touchAction: "none", alignSelf: "center", display: "inline-block", maxWidth: "100%" }}
                  onPointerDown={(e) => { const p = pointerBox(e); e.currentTarget.setPointerCapture(e.pointerId); setDrag({ x0: p.x, y0: p.y, x1: p.x, y1: p.y }); }}
                  onPointerMove={(e) => { if (!drag) return; const p = pointerBox(e); setDrag((d) => d ? { ...d, x1: p.x, y1: p.y } : d); }}
                  onPointerUp={() => applyPicker()}
                >
                  <img src={picker.url} alt="" draggable={false} style={{ display: "block", width: "auto", height: "auto", maxWidth: "100%", maxHeight: "72vh", borderRadius: 6, border: "1px solid var(--border)", background: "#000" }} />
                  {drag && (
                    <div style={{
                      position: "absolute", pointerEvents: "none", border: "2px solid #6366f1", background: "rgba(99,102,241,.18)",
                      left: `${(Math.min(drag.x0, drag.x1) / picker.width) * 100}%`, top: `${(Math.min(drag.y0, drag.y1) / picker.height) * 100}%`,
                      width: `${(Math.abs(drag.x1 - drag.x0) / picker.width) * 100}%`, height: `${(Math.abs(drag.y1 - drag.y0) / picker.height) * 100}%`,
                    }} />
                  )}
                </div>
                <div style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 10.5, ...muted }}>
                  <span>{drag ? `选区 ${Math.abs(drag.x1 - drag.x0)}×${Math.abs(drag.y1 - drag.y0)} @ ${Math.min(drag.x0, drag.x1)},${Math.min(drag.y0, drag.y1)}` : "在预览图上拖拽框选"}</span>
                  <div style={{ flex: 1 }} />
                  <button type="button" style={btn} onClick={() => { setDrag(null); setPickerErr(""); }}>重选</button>
                  <button type="button" style={btn} onClick={() => { setPicker(null); setDrag(null); setPickerErr(""); }}>取消</button>
                  <button type="button" style={{ ...btn, borderColor: "rgba(99,102,241,.5)", color: "var(--primary,#6366f1)" }} onClick={applyPicker}>应用选区</button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
