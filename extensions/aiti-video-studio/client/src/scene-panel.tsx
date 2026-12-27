/**
 * scene-panel — structured scene authoring: step list + inspector + CodeMirror JSON.
 *
 * The three views stay in sync: selecting a step scrolls/highlights the JSON range,
 * structured edits rewrite the JSON buffer through the parent's applyScene (history),
 * and JSON edits flow back into the structured view via onChangeText.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { JsonEditor, formatJsonDoc, type JsonErrorMark } from "./json-editor";
import type { EditorView } from "@codemirror/view";
import { StepInspector } from "./step-inspector";
import { ChecksPolicyEditor, SetupEditor } from "./setup-editor";
import { ACTIONS, STEP_TEMPLATES, defaultsForAction, short, stepLabel } from "./scene-ops";
import { SceneAskBar } from "./scene-ask";

interface Props {
  projectId: string;
  narrow?: boolean;
  language: string;
  sceneText: string;
  scene: Record<string, any> | null;
  onChangeText: (text: string) => void;
  applyScene: (fn: (scene: Record<string, any>) => void, selectAfter?: number | null) => void;
  selected: number | null;
  onSelect: (index: number | null) => void;
  canUndo: boolean;
  canRedo: boolean;
  undo: () => void;
  redo: () => void;
  dirty: boolean;
  onSave: () => void;
  onDryrunTo: (index: number) => void;
  errors: JsonErrorMark[];
  msg: { kind: string; text: string } | null;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
  /** Editor-only fullscreen (scene.json fills the whole panel — small-screen editing). */
  editorFull?: boolean;
  onToggleEditorFull?: () => void;
  /** Import formats: bundle zip (default), Argo manifest, Excel/CSV step sheet. */
  onImportBundle?: () => void;
  onImportArgo?: () => void;
  onImportSheet?: () => void;
  /** Export formats: bundle zip (default), Argo manifest, xlsx/csv step sheet. */
  onExportBundle?: () => void;
  onExportArgo?: () => void;
  onExportSheet?: (format: "xlsx" | "csv") => void;
  /** "@ AI" ask bar preferences (feature values owned by app.tsx). */
  sceneAsk?: { projectName?: string; draftMode: boolean; pinnedEnabled: boolean; steer?: boolean };
}

const input: Record<string, string | number> = {
  padding: "4px 7px", borderRadius: 7, border: "1px solid var(--border)", background: "var(--bg)",
  color: "var(--text)", fontSize: 12, minWidth: 0, boxSizing: "border-box",
};
const btn: Record<string, string | number> = {
  padding: "4px 9px", borderRadius: 7, border: "1px solid var(--border)", background: "var(--bg)",
  color: "var(--text)", cursor: "pointer", fontSize: 11.5, lineHeight: 1.35,
};
const primary: Record<string, string | number> = { ...btn, border: "none", background: "var(--primary,#4f46e5)", color: "#fff" };
const chip = (color: string) => ({ padding: "1px 7px", borderRadius: "99px", fontSize: 10.5, background: `${color}22`, color, whiteSpace: "nowrap" as const });
const card: Record<string, string | number> = { border: "1px solid var(--border)", borderRadius: 10, background: "var(--bg)", minHeight: 0, display: "flex", flexDirection: "column" };

/** Main action + dropdown arrow for picking another format. */
function SplitMenu(props: { label: string; title: string; onDefault: () => void; items: Array<{ label: string; title?: string; onClick: () => void }> }) {
  const [open, setOpen] = useState(false);
  const [align, setAlign] = useState<"left" | "right">("left");
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  // The nearest ancestor with overflow hidden/auto/scroll clips absolutely-positioned
  // dropdowns (the panel root is overflow:hidden). The trigger can sit at either end of
  // a wrapped toolbar row, so measure after open and anchor the menu on whichever side
  // actually fits inside the clipping box — a fixed side clips on narrow panels.
  useLayoutEffect(() => {
    if (!open) return;
    const wrap = wrapRef.current;
    const menu = menuRef.current;
    if (!wrap || !menu) return;
    let clip: Element | null = null;
    for (let p = wrap.parentElement; p; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (/(hidden|auto|scroll)/.test(s.overflowX) || /(hidden|auto|scroll)/.test(s.overflowY)) { clip = p; break; }
    }
    const cr = (clip || document.documentElement).getBoundingClientRect();
    const wr = wrap.getBoundingClientRect();
    const mr = menu.getBoundingClientRect();
    setAlign(wr.left + mr.width <= cr.right - 8 ? "left" : "right");
  }, [open]);
  return (
    <div ref={wrapRef} style={{ position: "relative", display: "inline-flex" }}>
      <button type="button" style={{ ...btn, borderTopRightRadius: 0, borderBottomRightRadius: 0 }} title={props.title} onClick={props.onDefault}>{props.label}</button>
      <button type="button" style={{ ...btn, borderTopLeftRadius: 0, borderBottomLeftRadius: 0, padding: "4px 6px" }} title="更多格式" onClick={() => setOpen((v) => !v)}>▾</button>
      {open && (
        <div ref={menuRef} style={{ position: "absolute", [align]: 0, top: "100%", marginTop: 3, zIndex: 30, background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 9, boxShadow: "0 10px 30px rgba(0,0,0,.2)", padding: 4, minWidth: 240, fontSize: 11.5 } as Record<string, string | number>}
          onMouseLeave={() => setOpen(false)}>
          {props.items.map((it) => (
            <button key={it.label} type="button" title={it.title} onClick={() => { setOpen(false); it.onClick(); }}
              style={{ display: "block", width: "100%", textAlign: "left", padding: "5px 7px", borderRadius: 6, border: "none", background: "none", color: "var(--text)", cursor: "pointer", fontSize: 11.5 }}>{it.label}</button>
          ))}
        </div>
      )}
    </div>
  );
}

export function ScenePanel(props: Props) {
  const { projectId, narrow = false, language, sceneText, scene, onChangeText, applyScene, selected, onSelect, canUndo, canRedo, undo, redo, dirty, onSave, onDryrunTo, errors, msg, fullscreen, onToggleFullscreen, editorFull = false, onToggleEditorFull, onImportBundle, onImportArgo, onImportSheet, onExportBundle, onExportArgo, onExportSheet, sceneAsk } = props;
  const steps: any[] = Array.isArray(scene?.steps) ? scene.steps : [];
  const [limit, setLimit] = useState(150);
  const [filter, setFilter] = useState("");
  const viewRef = useRef<EditorView | null>(null);
  // layer-3 @: non-empty editor selection (display line numbers + excerpt)
  const [selInfo, setSelInfo] = useState<{ lineStart: number; lineEnd: number; text: string } | null>(null);
  // selection belongs to the project that was open — drop it on project switch
  // (a stale chip would quote the NEW project's lines with the OLD selection)
  useEffect(() => { setSelInfo(null); }, [projectId]);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const rows = steps.map((s, i) => ({ s, i }));
    if (!q) return rows;
    return rows.filter(({ s, i }) => {
      const hay = `${i} ${s.action || ""} ${s.module || ""} ${s.src || ""} ${s.selector || ""} ${s.url || ""} ${s.narration || ""} ${Object.values(s.narrationI18n || {}).join(" ")} ${s.overlay?.type || ""} ${s.overlay?.block || ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [steps, filter]);

  const show = filtered.slice(0, limit);
  const narrated = steps.filter((s) => s.narration).length;
  const overlayCount = steps.filter((s) => s.overlay).length;
  const fxCount = steps.reduce((n, s) => n + (Array.isArray(s.fx) ? s.fx.length : 0), 0);
  const camCount = steps.filter((s) => s.camera).length;
  const stepErrors = useMemo(() => {
    const out: Record<number, string[]> = {};
    for (const e of errors) {
      if (e.stepIndex === undefined || e.stepIndex === null) continue;
      (out[e.stepIndex] ||= []).push(e.message);
    }
    return out;
  }, [errors]);

  const insert = (action: string, at: number | null) => {
    const pos = at === null ? steps.length - 1 : at;
    const step = defaultsForAction(action);
    applyScene((sc) => {
      if (!Array.isArray(sc.steps)) sc.steps = [];
      sc.steps.splice(pos + 1, 0, step);
    }, pos + 1);
  };

  const insertTemplate = (id: string, at: number | null) => {
    const tpl = STEP_TEMPLATES.find((t) => t.id === id);
    if (!tpl) return;
    const pos = at === null ? steps.length - 1 : at;
    const cloned = JSON.parse(JSON.stringify(tpl.steps));
    applyScene((sc) => {
      if (!Array.isArray(sc.steps)) sc.steps = [];
      sc.steps.splice(pos + 1, 0, ...cloned);
    }, pos + 1);
    setFilter("");
  };

  const remove = (i: number) => {
    applyScene((sc) => { sc.steps.splice(i, 1); }, Math.max(0, Math.min(i, steps.length - 2)));
  };
  const duplicate = (i: number) => {
    const copy = JSON.parse(JSON.stringify(steps[i]));
    applyScene((sc) => { sc.steps.splice(i + 1, 0, copy); }, i + 1);
  };
  const move = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    if (j < 0 || j >= steps.length) return;
    applyScene((sc) => {
      const tmp = sc.steps[i];
      sc.steps[i] = sc.steps[j];
      sc.steps[j] = tmp;
    }, j);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, height: narrow ? "auto" : "100%", minHeight: 0, overflow: narrow ? "visible" : "hidden" }}>
      {/* toolbar */}
      <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
        <span style={chip("#6366f1")}>{steps.length} 步</span>
        <span style={chip("#16a34a")}>{narrated} 旁白</span>
        <span style={chip("#0891b2")}>{overlayCount} 覆盖层</span>
        <span style={chip("#d97706")}>{fxCount} 特效</span>
        <span style={chip("#0d9488")}>{camCount} 运镜</span>
        {dirty && <span style={chip("#dc2626")}>未保存</span>}
        <div style={{ flex: 1 }} />
        <button type="button" style={btn} disabled={!canUndo} title="撤销 Ctrl/Cmd+Z" onClick={undo}>↶</button>
        <button type="button" style={btn} disabled={!canRedo} title="重做 Ctrl/Cmd+Shift+Z" onClick={redo}>↷</button>
        <button type="button" style={btn} title="格式化 JSON" onClick={() => { if (viewRef.current) formatJsonDoc(viewRef.current); }}>≡ 格式化</button>
        {!narrow && <button type="button" style={btn} title="全屏编辑" onClick={onToggleFullscreen}>{fullscreen ? "⛶ 退出全屏" : "⛶ 全屏"}</button>}
        {onImportBundle && (
          <SplitMenu
            label="导入"
            title="导入：默认工程包 zip（含 scene/scripts/assets/blocks）；▾ 选择更多格式"
            onDefault={onImportBundle}
            items={[
              { label: "工程包 zip（推荐，含资源）", title: "导入工程 zip，创建并切换到新工程", onClick: onImportBundle },
              ...(onImportArgo ? [{ label: "Argo scenes.json（合并到当前场景）", title: "按 scene/id/旁白合并覆盖层与旁白", onClick: onImportArgo }] : []),
              ...(onImportSheet ? [{ label: "Excel / CSV 步骤表（AI 识别）", title: "上传步骤描述表，AI 转换为真实场景步骤", onClick: onImportSheet }] : []),
            ]} />
        )}
        {onExportBundle && (
          <SplitMenu
            label="导出"
            title="导出：默认工程包 zip（含资源）；▾ 选择更多格式"
            onDefault={onExportBundle}
            items={[
              { label: "工程包 zip（推荐，含资源）", title: "scene + scripts + assets + blocks 打包下载", onClick: onExportBundle },
              ...(onExportArgo ? [{ label: "Argo scenes.json", title: "旁白 + overlay，Argo 兼容清单", onClick: onExportArgo }] : []),
              ...(onExportSheet ? [
                { label: "Excel 步骤表（.xlsx）", title: "每步一行的步骤描述表，可在 Excel 中编辑", onClick: () => onExportSheet("xlsx") },
                { label: "CSV 步骤表（.csv）", title: "同步骤表的 CSV 版本", onClick: () => onExportSheet("csv") },
              ] : []),
            ]} />
        )}
        <button type="button" style={primary} title="保存 scene.json（Ctrl/Cmd+S）" onClick={onSave}>💾 保存</button>
      </div>

      {errors.length > 0 && (
        <div style={{ border: "1px solid #dc2626", background: "rgba(220,38,38,.06)", borderRadius: 8, padding: "5px 8px", fontSize: 11, color: "#b91c1c", display: "flex", gap: 10, flexWrap: "wrap" }}>
          {errors.slice(0, 4).map((e, i) => (
            <button key={i} type="button" style={{ ...btn, padding: "1px 6px", fontSize: 10.5, color: "#b91c1c", borderColor: "rgba(220,38,38,.4)" }}
              onClick={() => { if (e.stepIndex !== undefined && e.stepIndex !== null) onSelect(e.stepIndex); }}>
              {e.stepIndex !== undefined && e.stepIndex !== null ? `#${e.stepIndex} ` : ""}{short(e.message, 70)}
            </button>
          ))}
          {errors.length > 4 && <span>+{errors.length - 4}</span>}
        </div>
      )}

      {scene && (
        <details style={{ border: "1px solid var(--border)", borderRadius: 10, background: "var(--bg)" }}>
          <summary style={{ cursor: "pointer", padding: "6px 10px", fontSize: 11.5, userSelect: "none" }} title="环境准备：开录前起服务（npx/docker/node/command）→ 预检 → 清理">
            ⚙ 环境准备 setup{scene.setup ? <span> · 已配置</span> : null}
          </summary>
          <SetupEditor scene={scene} applyScene={applyScene} />
        </details>
      )}
      {scene && (
        <details style={{ border: "1px solid var(--border)", borderRadius: 10, background: "var(--bg)" }}>
          <summary style={{ cursor: "pointer", padding: "6px 10px", fontSize: 11.5, userSelect: "none" }} title="录制校验策略：隐式闸门、缺失校验是否报错、失败是否接 AI、暂停/空闲判定">
            🛡 校验闸门 checks{scene.checks ? <span> · 已配置</span> : null}
          </summary>
          <div style={{ padding: 8 }}>
            <ChecksPolicyEditor scene={scene} applyScene={applyScene} />
          </div>
        </details>
      )}

      <div style={{ display: "grid", gridTemplateColumns: narrow ? "minmax(0,1fr)" : fullscreen ? "230px minmax(0,1.05fr) minmax(0,1.2fr)" : "215px minmax(0,1.08fr) minmax(0,1.12fr)", gap: 8, flex: narrow ? "none" : 1, minHeight: narrow ? 0 : 460 }}>
        {/* step list */}
        <div style={{ ...card, maxHeight: narrow ? 300 : undefined }}>
          <div style={{ padding: "6px 7px", borderBottom: "1px solid var(--border)", display: "flex", gap: 4 }}>
            <input style={{ ...input, flex: 1 }} placeholder="搜索步骤…" value={filter} onChange={(e) => setFilter(e.target.value)} />
          </div>
          <div style={{ flex: 1, overflowY: "auto", padding: 5, minHeight: 0 }}>
            {show.length === 0 && <div style={{ fontSize: 11, color: "var(--text-muted)", padding: 8 }}>没有步骤。用下面的「＋ 插入」开始。</div>}
            {show.map(({ s, i }: any) => {
              const active = selected === i;
              const bad = stepErrors[i];
              const label = stepLabel(s);
              return (
                <button key={i} type="button" data-vs-step-index={i} data-vs-step-action={String(s.action || "")} onClick={() => onSelect(active ? null : i)}
                  style={{
                    display: "block", width: "100%", textAlign: "left", padding: "5px 6px", marginBottom: 2, borderRadius: 7, cursor: "pointer",
                    border: active ? "1px solid rgba(99,102,241,.55)" : "1px solid transparent",
                    background: active ? "rgba(99,102,241,.10)" : "none", color: "var(--text)", fontSize: 11,
                  }}>
                  <div style={{ display: "flex", gap: 5, alignItems: "baseline" }}>
                    <span style={{ width: 20, color: "var(--text-muted)", fontFamily: "ui-monospace,monospace" }}>{String(i).padStart(2, "0")}</span>
                    <span style={{ fontFamily: "ui-monospace,monospace", minWidth: 64, color: bad ? "#dc2626" : undefined }}>{s.action}</span>
                    <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text-muted)" }}>{short(s.narration || label || "", 28)}</span>
                  </div>
                  <div style={{ display: "flex", gap: 3, marginTop: 2, flexWrap: "wrap" }}>
                    {s.overlay && <span style={chip("#0891b2")}>{s.overlay.block || s.overlay.type}</span>}
                    {Array.isArray(s.fx) && s.fx.length > 0 && <span style={chip("#d97706")}>fx×{s.fx.length}</span>}
                    {s.camera && <span style={chip("#0d9488")}>◎</span>}
                    {s.playbackSpeed && s.playbackSpeed !== 1 && <span style={chip("#7c3aed")}>{s.playbackSpeed}×</span>}
                    {s.action === "user-confirm" && <span style={chip("#0891b2")}>⏸ 人工</span>}
                    {s.when && <span style={chip("#64748b")}>when</span>}
                    {bad && <span style={chip("#dc2626")}>{bad.length} err</span>}
                  </div>
                </button>
              );
            })}
            {filtered.length > limit && (
              <button type="button" style={{ ...btn, width: "100%", marginTop: 4 }} onClick={() => setLimit((n) => n + 150)}>显示更多（{filtered.length - limit}）</button>
            )}
          </div>
          <div style={{ borderTop: "1px solid var(--border)", padding: 6, display: "flex", flexDirection: "column", gap: 4 }}>
            <select style={input} value="" onChange={(e) => { if (e.target.value) insert(e.target.value, selected); }}>
              <option value="">＋ 插入动作…</option>
              {ACTIONS.map((a) => <option key={a.action} value={a.action}>{a.label}</option>)}
            </select>
            <select style={input} value="" onChange={(e) => { if (e.target.value) insertTemplate(e.target.value, selected); }}>
              <option value="">＋ 演示组件…</option>
              {STEP_TEMPLATES.map((t) => <option key={t.id} value={t.id}>{t.name} — {t.desc}</option>)}
            </select>
            <div style={{ fontSize: 10, color: "var(--text-muted)" }}>插入位置：{selected === null ? "末尾" : `#${selected} 之后`}</div>
          </div>
        </div>

        {/* inspector */}
        <div style={{ ...card, overflowY: narrow ? "visible" : "auto", padding: 8 }}>
          <StepInspector
            projectId={projectId}
            compact={narrow}
            language={language}
            scene={scene || { steps: [] }}
            index={selected}
            onChange={(mutator) => applyScene(mutator)}
            onSelect={onSelect}
            onInsertAfter={(action) => insert(action, selected)}
            onTemplateAfter={(id) => insertTemplate(id, selected)}
            onDelete={() => selected !== null && remove(selected)}
            onDuplicate={() => selected !== null && duplicate(selected)}
            onMove={(dir) => selected !== null && move(selected, dir)}
            onDryrunTo={onDryrunTo}
            askNode={sceneAsk ? (
              <SceneAskBar projectId={projectId} projectName={sceneAsk.projectName} selectedStep={selected}
                draftMode={sceneAsk.draftMode} pinnedEnabled={sceneAsk.pinnedEnabled} steer={sceneAsk.steer} />
            ) : null}
          />
        </div>

        {/* JSON editor — editorFull floats it over the whole panel (fixed inset 0;
            inside the panel's transform context this covers the panel viewport). */}
        <div style={{ ...(editorFull ? { ...card, position: "fixed", inset: 0, zIndex: 60, height: "auto", display: "flex", flexDirection: "column", background: "var(--bg)", padding: 8 } : card), height: editorFull ? undefined : (narrow ? 480 : undefined) }}>
          <div style={{ padding: "5px 8px", borderBottom: "1px solid var(--border)", display: "flex", alignItems: "center", gap: 6, rowGap: 5, fontSize: 11, flexWrap: "wrap" }}>
            <strong style={{ whiteSpace: "nowrap" }}>scene.json</strong>
            {!narrow && <span style={{ color: "var(--text-muted)", whiteSpace: "nowrap" }}>{sceneText.length}B</span>}
            {/* Right-side group wraps as a unit below the file name on narrow screens
                instead of shrinking buttons into vertical text or clipping at the edge. */}
            <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", justifyContent: "flex-end", flexShrink: 0, maxWidth: "100%" }}>
              {selInfo && sceneAsk && (
                <span style={{ ...chip("#6366f1"), border: "1px solid rgba(99,102,241,.4)" }} title="编辑器当前选区；@ AI 将引用这些行（带原文摘录）">
                  @ L{selInfo.lineStart}{selInfo.lineEnd !== selInfo.lineStart ? `-L${selInfo.lineEnd}` : ""}
                </span>
              )}
              {sceneAsk && (
                <SceneAskBar projectId={projectId} projectName={sceneAsk.projectName}
                  selection={selInfo ? { lineStart: selInfo.lineStart, lineEnd: selInfo.lineEnd, excerpt: selInfo.text } : null}
                  selectionDirty={dirty}
                  draftMode={sceneAsk.draftMode} pinnedEnabled={sceneAsk.pinnedEnabled} steer={sceneAsk.steer} />
              )}
              {selected !== null && <span style={{ ...chip("#6366f1"), flexShrink: 0 }}>{narrow ? null : "高亮 #"}{selected}</span>}
              {onToggleEditorFull && (
                <button type="button" style={{ ...btn, flexShrink: 0, whiteSpace: "nowrap", ...(narrow ? {} : { padding: "1px 6px", fontSize: 10.5 }) }} title={editorFull ? "退出编辑器全屏（Esc）" : "编辑器全屏：占满整个面板，小屏编辑更舒适"} onClick={onToggleEditorFull}>{editorFull ? "✕ 退出全屏" : "⤢ 全屏"}</button>
              )}
              <button type="button" style={{ ...btn, flexShrink: 0, whiteSpace: "nowrap", ...(narrow ? {} : { padding: "1px 6px", fontSize: 10.5 }) }} onClick={() => {
                try {
                  const blob = new Blob([sceneText], { type: "application/json" });
                  const a = document.createElement("a");
                  a.href = URL.createObjectURL(blob);
                  a.download = `${scene?.name || "scene"}.json`;
                  a.click();
                  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
                } catch { /* download blocked */ }
              }}>下载</button>
            </div>
          </div>
          <div style={{ flex: 1, minHeight: 0, padding: 4 }}>
            <JsonEditor
              value={sceneText}
              onChange={onChangeText}
              selectedStep={selected}
              errors={errors}
              onSave={onSave}
              onRun={() => { if (selected !== null) onDryrunTo(selected); }}
              onView={(v) => { viewRef.current = v; }}
              onSelection={setSelInfo}
              style={{ height: "100%" }}
            />
          </div>
        </div>
      </div>

      {msg && <div style={{ fontSize: 11, color: msg.kind === "error" ? "#dc2626" : "#16a34a" }}>{msg.text}</div>}
    </div>
  );
}
