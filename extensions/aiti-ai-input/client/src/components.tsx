/**
 * AI input · 渲染组件（JSX 版，自手写 h() 版一比一迁移）。
 *
 * 四个 chatInputTop slot 组件：
 *   VoiceTagBar     语音/高速输入感知条（🎤 正在检查修复）
 *   MarksBar        已插 [名称] 占位符 chips（点击编辑 / ✕ 摘除）
 *   AutocompleteHost 行内自动补全宿主（挂全局监听 + 建议条容器 #aiti-sug-bar）
 *   SuggestHost      收藏联想宿主（键盘/输入监听；处理器由 initSuggest 注入）
 */
import { useState, useEffect, useRef } from "react";
import { apiUrl, extSvc, t } from "./host-shim";
import {
  AC, BARP, isChatInput, anchorMoved,
  acFeatures, acReschedule, acHandleKey, acClearGhost, acClearTimer, acAbort,
  acUpdateCoarse, barRemoveMark, setVoicePending, subscribeVoice, isVoicePending, setAcBar,
} from "./logic";
// L2 录音引擎懒加载（薄壳拆分 §5.2）：首次按住 🎤 才拉 voice-l2 chunk 并安装
import { createLazyModule } from "@aiti-ai/ext-shared/ext-lazy";

const voiceL2Ref = createLazyModule(() => import("./voice-l2").then((m) => ({ install: m.installVoiceL2 })));
/** 确保引擎已安装（幂等；安装完成 resolve）。press 手势先行置态，引擎就绪后再 start。 */
function ensureVoiceL2(): Promise<void> {
  return voiceL2Ref.load().then((m) => m.install()).catch(() => {});
}

// 语音感知条（chatInputTop）：识别到语音 → 提示正在检查/修复（无歧义自动消失，有歧义下方给替换建议）
export function VoiceTagBar() {
  const [v, setV] = useState(isVoicePending());
  useEffect(() => subscribeVoice(() => setV(isVoicePending())), []);
  if (!v || !AC.feats.voiceIndicator) return null;
  return (
    <div style={{
      display: "flex", alignItems: "center", gap: 6, width: "100%",
      padding: "5px 10px", fontSize: 11, borderRadius: 8, marginBottom: 4, lineHeight: 1.45,
      background: "color-mix(in srgb, var(--ok, #10b981) 8%, transparent)", border: "1px solid color-mix(in srgb, var(--ok, #10b981) 25%, transparent)", color: "var(--text)",
    }}>
      <span style={{ flexShrink: 0, display: "inline-flex" }}>
        <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path key="p1" d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z" />
          <path key="p2" d="M19 10v2a7 7 0 0 1-14 0v-2" />
          <path key="p3" d="M12 19v3" />
        </svg>
      </span>
      <span style={{ flex: 1, minWidth: 0 }}>
        识别到快速大量输入 · 正在帮你检查修复转写错误（有歧义下方会给出替换建议，无歧义自动忽略）
      </span>
      <button onClick={(e) => { e.stopPropagation(); setVoicePending(false); }}
        title="不再为此条语音/高速输入提示修复"
        style={{ flexShrink: 0, background: "none", border: "none", cursor: "pointer", color: "inherit", opacity: 0.7, padding: "2px 4px", fontSize: 12, lineHeight: 1, display: "inline-flex" }}>
        <svg width={11} height={11} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path key="p1" d="M18 6 6 18" />
          <path key="p2" d="m6 6 12 12" />
        </svg>
      </button>
    </div>
  );
}

// 自动补全宿主组件（chatInputTop 第二个 item，无 UI）：挂全局监听 + 读 extra props。
// textareaRef/setInputValue 已服务化（宿主 extra 不再喂回调，slot extra 回调解耦方案
// 批次 B 2026-09-16）：经 "pi-web.composer" 服务兜底合并进 AC.extra（props 显式键优先）。
function composerSvcFallback(): Record<string, unknown> {
  try {
    const svc = extSvc<{ get?: (name: string) => unknown }>("pi-web.composer");
    if (!svc?.get) return {};
    const out: Record<string, unknown> = {};
    for (const k of ["textareaRef", "setInputValue", "focusComposer"]) {
      const v = svc.get(k);
      if (v !== undefined && v !== null) out[k] = v;
    }
    return out;
  } catch { return {}; }
}
export function AutocompleteHost(props: Record<string, unknown>) {
  AC.extra = { ...composerSvcFallback(), ...props }; // 每渲染更新（含 cwd/isStreaming/menuOpen/model + 服务兜底回调）
  useEffect(() => {
    // The bar follows the surface that owns the focused textarea (multi-surface
    // composers: the draft pad renders its own [data-ac-bar]).
    const acBarFor = (target: Element | null): HTMLElement | null => {
      try {
        const surface = target && target.closest ? target.closest("[data-composer-surface]") : null;
        const local = surface ? surface.querySelector("[data-ac-bar]") : null;
        if (local) return local as HTMLElement;
      } catch (e) {}
      return document.getElementById("aiti-sug-bar");
    };
    setAcBar(acBarFor(document.activeElement));
    const onFocusIn = (e: Event) => { if (isChatInput(e.target)) setAcBar(acBarFor(e.target as Element)); };
    document.addEventListener("focusin", onFocusIn, true);
    acUpdateCoarse();
    const onViewChange = () => { acUpdateCoarse(); };
    document.addEventListener("resize", onViewChange);
    document.addEventListener("orientationchange", onViewChange);
    const onInput = (e: Event) => {
      if (!isChatInput(e.target)) return; // 仅目标输入框
      acFeatures(false).then(() => { if (AC.feats.autoComplete) acReschedule(); });
    };
    const onKeyDown = (e: KeyboardEvent) => acHandleKey(e);
    const onComposition = (e: Event) => {
      if (e.type === "compositionstart") AC.composing = true;
      else if (e.type === "compositionend") { AC.composing = false; AC.lastCompEnd = performance.now(); }
    };
    // fixed overlay 锚定 textarea：聊天区流式滚动不改输入框的屏幕位置 → 灰字不失效；
    // 锚点真移动（软键盘弹起/布局变化）才清（否则 AI 一有新输出灰字就被误杀）
    const onScroll = () => { if (anchorMoved(AC.anchor)) acClearGhost(); };
    const onBlur = (e: Event) => { if (isChatInput(e.target)) { acClearTimer(); acClearGhost(); } };
    document.addEventListener("input", onInput, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("compositionstart", onComposition, true);
    document.addEventListener("compositionend", onComposition, true);
    document.addEventListener("scroll", onScroll, true);
    document.addEventListener("blur", onBlur, true);
    return () => {
      document.removeEventListener("input", onInput, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("compositionstart", onComposition, true);
      document.removeEventListener("compositionend", onComposition, true);
      document.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("blur", onBlur, true);
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("resize", onViewChange);
      document.removeEventListener("orientationchange", onViewChange);
      acClearTimer();
      acAbort();
      acClearGhost();
      if (AC.overlay) { AC.overlay.remove(); AC.overlay = null; }
      if (AC.mirror) { AC.mirror.remove(); AC.mirror = null; }
      setAcBar(null);
      AC.extra = null;
    };
  }, []);
  return (
    <div id="aiti-sug-bar" data-ac-bar="1" style={{
      display: "none", width: "100%", boxSizing: "border-box",
      margin: "0 0 6px", padding: 0,
      flexWrap: "wrap", gap: 6, alignItems: "center",
    }} />
  );
}

// 待选区（已插占位符 chips）：显示 [名称]、✕ 摘除、点击打开编辑/查看（收藏可存回 provider）
export function MarksBar() {
  const [marks, setMarks] = useState<Array<Record<string, any>>>([]);
  const [edit, setEdit] = useState<Record<string, any> | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const notif = () => setMarks(BARP.marks.filter((m: any) => {
    const ta = document.querySelector("textarea[data-chat-input]") as HTMLTextAreaElement | null;
    return ta ? ta.value.includes(m.mark) : false;
  }));
  useEffect(() => {
    const onInput = () => notif();
    document.addEventListener("input", onInput, true);
    // 程序化写值（发送清空/草稿还原/composer 契约写值）刻意不经 input 事件——
    // 宿主 writeTextareaValue 统一广播 pi-web:composer-value-written 扩展点，订阅即可，零轮询
    const onProgrammatic = () => notif();
    window.addEventListener("pi-web:composer-value-written", onProgrammatic);
    notif();
    return () => {
      document.removeEventListener("input", onInput, true);
      window.removeEventListener("pi-web:composer-value-written", onProgrammatic);
    };
  }, []);
  if (edit) {
    return (
      <div style={{
        position: "fixed", left: 0, top: 0, right: 0, bottom: 0, zIndex: 2147483001,
        background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center",
      }} onClick={() => { if (!saving) setEdit(null); }}>
        <div style={{
          width: "min(86vw, 480px)", boxSizing: "border-box", padding: 14, borderRadius: 12,
          background: "var(--bg-panel, #f5f5f5)", border: "1px solid var(--border, #e0e0e0)",
          color: "var(--text, #1a1a1a)", fontSize: 13,
        }} onClick={(e) => e.stopPropagation()}>
          <div style={{ fontWeight: 600, marginBottom: 8 }}>{(edit.type === "cmd" ? "命令：" : "收藏：") + edit.name}</div>
          {edit.type === "prompt"
            ? <textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={6}
                style={{ width: "100%", boxSizing: "border-box", background: "var(--bg,#fff)", color: "var(--text,#1a1a1a)", border: "1px solid var(--border)", borderRadius: 8, padding: 8, fontSize: 13, lineHeight: 1.5 }} />
            : <div style={{ whiteSpace: "pre-wrap", opacity: .85, lineHeight: 1.5 }}>{edit.text}</div>}
          <div style={{ display: "flex", gap: 8, marginTop: 12, justifyContent: "flex-end" }}>
            <button onClick={() => setEdit(null)} style={{ padding: "6px 12px", border: "1px solid var(--border)", borderRadius: 8, background: "var(--bg,#fff)", cursor: "pointer" }}>取消</button>
            {edit.type === "prompt" ? (
              <button onClick={async () => {
                setSaving(true);
                try {
                  const r = await fetch(AC.apiUrl("/api/extensions/aiti-prompts/prompts/" + edit.id), {
                    method: "PUT", headers: { "content-type": "application/json" },
                    body: JSON.stringify({ text: draft }),
                  });
                  if (r.ok) {
                    const m = BARP.marks;
                    const idx = m.findIndex((x: any) => x.mark === edit.mark);
                    if (idx >= 0) { m[idx].text = draft; BARP.markMap[edit.mark] = draft; }
                    setEdit(null); setSaving(false);
                  }
                } catch {}
                setSaving(false);
              }} style={{ padding: "6px 12px", border: "none", borderRadius: 8, background: "var(--accent,#2563eb)", color: "#fff", cursor: "pointer" }}>{saving ? "保存中…" : "保存"}</button>
            ) : null}
          </div>
        </div>
      </div>
    );
  }
  if (!marks.length) return null;
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, width: "100%", marginBottom: 4 }}>
      {marks.map((m) => (
        <span key={m.mark} style={{
          display: "inline-flex", alignItems: "center", gap: 4,
          background: "var(--bg,#fff)", border: "1px solid var(--accent,#2563eb)", color: "var(--text,#1a1a1a)",
          borderRadius: 999, padding: "3px 8px 3px 10px", fontSize: 12, lineHeight: 1.4, whiteSpace: "nowrap",
        }}>
          <span style={{ fontSize: 10, color: "var(--accent,#2563eb)", marginRight: 2 }}>{m.type === "cmd" ? "命令" : "收藏"}</span>
          <button onClick={(e) => { e.stopPropagation(); setEdit(m); setDraft(m.text); setSaving(false); }}
            style={{ border: "none", background: "none", color: "var(--text,#1a1a1a)", cursor: "pointer", fontSize: 12, padding: 0, maxWidth: 140, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {m.name}
          </button>
          {/* 摘除后 chip 重渲染移出 DOM，合成 click 会穿透到下方元素 —— 同 acBarRow 拦冒泡 */}
          <button onClick={(e) => { e.stopPropagation(); barRemoveMark(m); notif(); }}
            style={{ border: "none", background: "none", color: "var(--text-dim,#9ca3af)", cursor: "pointer", fontSize: 12, padding: "0 2px", lineHeight: 1 }}>✕</button>
        </span>
      ))}
    </div>
  );
}

// 收藏联想宿主：sug 处理器由 initSuggest(ctx.apiUrl) 创建、entry 装配时传入
export function SuggestHost({ sug, menuOpen = false, commandsCount = 0 }: { sug: { onInput: (e: Event) => void; onComposerPointerDown?: (ta: HTMLTextAreaElement) => void; onPaste?: (e: ClipboardEvent) => void; onKeyDown: (e: KeyboardEvent) => void; sugClose: () => void; onHostValueWritten?: () => Promise<void>; onCommandsArrived?: () => void; SUG: { timer: any; ta: HTMLTextAreaElement | null; items: any[]; anchor: { ta: HTMLTextAreaElement; left: number; top: number; scrollTop: number } | null } }; menuOpen?: boolean; commandsCount?: number }) {
  // The host menu (slash picker / command argument palette) owns the composer: drop the candidates.
  useEffect(() => {
    if (menuOpen) sug.sugClose();
  }, [menuOpen, sug]);
  // The host command list arrives asynchronously (typing "/" on a fresh page starts a session
  // + get_commands round-trip) and the palette may already have rendered from the stale empty
  // list. When the loaded count changes while the palette is open, reschedule once so the
  // commands show up without waiting for the next keystroke (event-driven, no polling).
  const prevCommandsCount = useRef(-1);
  useEffect(() => {
    if (commandsCount === prevCommandsCount.current) return;
    const firstRender = prevCommandsCount.current === -1;
    prevCommandsCount.current = commandsCount;
    if (!firstRender && commandsCount > 0) sug.onCommandsArrived?.();
  }, [commandsCount, sug]);
  useEffect(() => {
    const onInput = (e: Event) => sug.onInput(e);
    const onKeyDown = (e: KeyboardEvent) => sug.onKeyDown(e);
    // 真实输入法 compositionend 后无 input:N 事件 → 组合上屏靠它补一次联想排程
    // （compositionend 的 isComposing 为 undefined，能通过 sugOnInput 的检查正常排程）
    const onComposition = (e: Event) => { if (e.type === "compositionend") sug.onInput(e); };
    // User-initiated focus only: a pointer press on the composer. Programmatic
    // focus (page open / new session autofocus) must NOT pop the prompt list.
    const onPointerDown = (e: Event) => {
      const pe = e as PointerEvent;
      if (typeof pe.button === "number" && pe.button !== 0) return; // primary button / touch only
      if (isChatInput(e.target)) sug.onComposerPointerDown?.(e.target as HTMLTextAreaElement);
    };
    const onBlur = (e: Event) => { if (isChatInput(e.target)) setTimeout(sug.sugClose, 150); };
    const onPaste = (e: Event) => { if (isChatInput(e.target)) sug.onPaste?.(e as ClipboardEvent); };
    // 候选面板/建议条 fixed 锚定 textarea：聊天区流式滚动不改输入框的屏幕位置 →
    // 候选词不消失（AI 一有新输出、聊天区一滚就 sugClose = 正在浏览的候选被误杀）；
    // 锚点真移动（软键盘弹起/布局变化）才关闭
    const onScroll = () => {
      if (sug.SUG.ta && sug.SUG.items.length && !anchorMoved(sug.SUG.anchor)) return;
      sug.sugClose();
    };
    document.addEventListener("input", onInput, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("compositionend", onComposition, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("paste", onPaste, true);
    document.addEventListener("blur", onBlur, true);
    document.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("input", onInput, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("compositionend", onComposition, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("paste", onPaste, true);
      document.removeEventListener("blur", onBlur, true);
      document.removeEventListener("scroll", onScroll, true);
      if (sug.SUG.timer) clearTimeout(sug.SUG.timer);
      sug.sugClose();
    };
  }, []);
  return null;
}

// ---------------------------------------------------------------- 会话统计下拉 · 其他辅助 AI 用量统计行
// （原宿主 components/AiUsageRows.tsx 整块迁入：宿主只放开 sessionStats 插槽，本扩展自渲染）

interface AuxAiUsageData {
  totals?: { in: number; out: number; cacheRead: number; cacheWrite: number; calls: number };
  byCaller?: Record<string, number>;
  /** ?session= 查询时附带：进程存活期内全部会话累计（区分口径，防误读为当前会话） */
  global?: { in: number; out: number; cacheRead: number; cacheWrite: number; calls: number };
}

/**
 * 其他辅助 AI 用量统计（core invokeAI 集中记账；按场景分：续写 / 语音修正）。
 *
 * 口径：传 sessionId 时明细/合计 = 本会话；另附一行「全部会话累计」（进程级，重启清零）。
 * 不传 sessionId 时退化为全局累计。
 *
 * 刷新时机：仅在面板打开（插槽挂载）时拉取一次，零轮询——统计是回看性数据，
 * 重新打开面板即得最新值。
 */
export function AuxAiUsageRows({ locale, sessionId }: { locale?: string; sessionId?: string | null } & Record<string, unknown>) {
  const loc = typeof locale === "string" ? locale : "en";
  const [aiUsage, setAiUsage] = useState<AuxAiUsageData | null>(null);
  useEffect(() => {
    let alive = true;
    const url = apiUrl(sessionId
      ? `/api/chat/ai-usage?session=${encodeURIComponent(String(sessionId))}`
      : "/api/chat/ai-usage");
    const load = () => fetch(url, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (alive && d) setAiUsage({ totals: d.totals, byCaller: d.byCaller, global: d.global }); })
      .catch(() => {});
    load(); // 打开面板拉一次，零轮询
  }, [sessionId]);

  const bc = aiUsage?.byCaller || {};
  const rows: string[][] = [];
  const sceneLabel = (k: string) => k.includes("/voice-fix") ? t("aux.voiceFix") : k.includes("/complete") ? t("aux.complete") : k;
  for (const [k, v] of Object.entries(bc)) {
    if (!k.startsWith("aiti-ai-input")) continue; // 只展示本扩展（补全/语音）场景
    rows.push([sceneLabel(k), `${v.toLocaleString(loc)} in`]);
  }
  if (aiUsage?.totals?.calls) {
    const tot = aiUsage.totals;
    rows.push([sessionId ? t("aux.sessionTotal") : t("aux.aiTotal"), `${tot.in.toLocaleString(loc)} in / ${tot.out.toLocaleString(loc)} out · ${t("aux.calls", { n: tot.calls })}`]);
  } else if (sessionId) {
    rows.push([t("aux.sessionTotal"), t("aux.sessionEmpty")]);
  }
  if (rows.length === 0) return null;
  const g = aiUsage?.global;
  const fmtCalls = (n: number) => t("aux.calls", { n: n.toLocaleString(loc) });

  return (
    <div style={{ minWidth: 0 }}>
      <div style={{ fontSize: 11, fontWeight: 700, color: "var(--text)", marginBottom: 6 }}>{t("aux.title")}</div>
      <div style={{ display: "grid", gridTemplateColumns: "max-content max-content", columnGap: 14, rowGap: 4, justifyContent: "start" }}>
        {rows.map(([label, value]) => (
          <div key={label} style={{ display: "contents" }}>
            <div style={{ color: "var(--text-dim)", whiteSpace: "nowrap" }}>{label}</div>
            <div style={{ color: "var(--text-muted)", minWidth: 0, overflowWrap: "normal", textAlign: "right", whiteSpace: "nowrap" }}>{value}</div>
          </div>
        ))}
        {g && g.calls > 0 && (
          <div style={{ display: "contents" }}>
            <div style={{ color: "var(--text-dim)", whiteSpace: "nowrap" }}>{t("aux.allSessions")}</div>
            <div style={{ color: "var(--text-dim)", minWidth: 0, textAlign: "right", whiteSpace: "nowrap", fontSize: 10.5 }}>{g.in.toLocaleString(loc)} in · {fmtCalls(g.calls)}{t("aux.globalHint")}</div>
          </div>
        )}
      </div>
    </div>
  );
}


// ── composerAffix 行内 🎤（小屏右端条件组 + 大屏输入框尾部 affix 组共用，docs/pi-web-mobile-input-wechat-plan.md §3.2）──
// 位置：输入框内右缘 affix 位（core 仅在「空输入」渲染本插槽；有内容时该位是 core 自有
// ×清空——互斥由「空/有内容」派生天然保证）。按住说话：native listeners（passive:false
// 从源头抑制长按选词/滚动）+ window.__aitiVoiceInputL2 引擎（与旧桌面浮层按钮同一引擎：
// WS 流式出字 / 2-pass 精修 / 上滑取消全在引擎层，此处只做触发与视觉）。
// 桌面鼠标通道：mousedown 在钮上起录，mousemove/mouseup 挂 window 捕获——拖出钮外/松在钮外都能收尾，上滑取消同语义。
// 录音中：行内按钮变红脉动作位置锚提示 + body 级原生 DOM 长条 pill（计时/上滑取消，
// 220px，不迁 React——与桌面浮层同款视觉，wave/pulse keyframes 由 entry 注入的样式提供）。
// feature 门控：voice.enabled 关 → null（S29）；AC.onFeatureChange 触发重渲染即时卸载。

export function VoiceAffixButton() {
  const [featOn, setFeatOn] = useState(AC.feats.voiceEnabled === true);
  // 视觉态只镜像 voice-l2 的状态广播（aiti-voice-state）——触发组件不再自持录音状态机。
  const [rec, setRec] = useState<{ mode: "hold" | "toggle"; canceled: boolean } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!AC.onFeatureChange) return;
    (AC.onFeatureChange as unknown as (fn: () => void) => void)(() => setFeatOn(AC.feats.voiceEnabled === true));
  }, []);

  // ── 状态订阅：voice-l2 是唯一事实源（start 成功 / stop / cancel / fallback 都会广播）──
  useEffect(() => {
    const onState = (e: Event) => {
      const d = (e as CustomEvent).detail || {} as { recording?: boolean; mode?: "hold" | "toggle"; canceled?: boolean };
      setRec(d.recording ? { mode: (d.mode as "hold" | "toggle") || "toggle", canceled: !!d.canceled } : null);
    };
    window.addEventListener("aiti-voice-state", onState as EventListener);
    return () => window.removeEventListener("aiti-voice-state", onState as EventListener);
  }, []);

  const l2 = () => (window as any).__aitiVoiceInputL2 as
    { start?: (o?: { mode?: "hold" | "toggle" }) => void; stop?: () => void; cancel?: () => void;
      recording?: () => boolean; setMode?: (m: "hold" | "toggle") => void;
      setCancelHint?: (c: boolean) => void; setHint?: (t: string) => void } | undefined;

  // ── 统一手势语义（全设备一致）：短按（<300ms）= 开关式（开始/再点结束）；长按 = 按住说话、松手结束 ──
  // 按下瞬间即开始录音（零丢失）；模式在松手时按时长判定。按住态=本次 down 触发的录音（手/键还在）。
  const heldRef = useRef(false);       // 本次 down 触发的录音且指针仍在按住
  const downAtRef = useRef(0);
  const abortBeforeStartRef = useRef(false);  // 引擎懒装完成前已松手（长按极短/快速点击序列）→ 装好后不启动


  // down（mousedown / touchstart 共用）：开关式中 → 结束；否则开始录音（按住态）
  const onDown = () => {
    const e = l2();
    if (e?.recording?.()) { e.stop(); return; }   // 开关式中再按 → 结束
    abortBeforeStartRef.current = false;
    downAtRef.current = Date.now();
    heldRef.current = true;
    // 引擎懒装 + 启动（幂等；已装则立即 start）。装好后的模式按当时按住态决定：
    void ensureVoiceL2().then(() => {
      const e2 = l2();
      if (!e2?.start) { try { (window as any).__aitiVoiceInputOpenPanel?.(); } catch {} return; }
      if (abortBeforeStartRef.current) { heldRef.current = false; return; }   // 手已松（长按判定已走完）
      if (!e2.recording?.()) e2.start({ mode: heldRef.current ? "hold" : "toggle" });
    });
    // 引擎已装时立即 start（零延迟；未装则上面的 then 负责）
    try {
      const ee = l2();
      if (ee?.start && !ee.recording?.()) ee.start({ mode: heldRef.current ? "hold" : "toggle" });
    } catch { /* not installed yet */ }
  };

  // up（mouseup / touchend 共用）：按住态 → 按时长判定（短按转开关式 / 长按松手结束）
  const onUp = () => {
    if (!heldRef.current) return;
    heldRef.current = false;
    const dt = Date.now() - downAtRef.current;
    const e = l2();
    if (dt < 300) {
      // 短按 → 开关式续录（引擎起没起都成立：未起则装好后以 toggle 模式启动）
      e?.setMode?.("toggle");
      try { e?.setHint?.("点 🎤 或任意处结束 · Esc 取消"); } catch {}
      return;
    }
    e?.stop?.();   // 长按松手结束（含松手兜底上屏）
  };

  const triggerCancel = () => { try { l2()?.cancel?.(); } catch {} };

  useEffect(() => {
    if (!featOn) return;
    const el = btnRef.current;
    if (!el) return;

    // 孤儿面板防御：上一轮异常退出残留的候选窗先清掉
    try { document.getElementById("aiti-voice-candidates")?.remove(); } catch {}

    let touchStartY = 0;
    const onTouchStart = (e: Event) => {
      const ce = e as Event & { cancelable: boolean };
      if (ce.cancelable) { try { ce.preventDefault(); } catch {} }
      try { ce.stopPropagation(); } catch {}
      const t = (e as TouchEvent).touches?.[0];
      touchStartY = t ? t.clientY : 0;
      onDown();
    };
    const onTouchMove = (e: Event) => {
      const ce = e as Event & { cancelable: boolean };
      if (ce.cancelable) { try { ce.preventDefault(); } catch {} }
      const t = (e as TouchEvent).touches?.[0];
      const y = t ? t.clientY : 0;
      if (heldRef.current && touchStartY && touchStartY - y > 50) {
        heldRef.current = false;
        try { l2()?.cancel?.(); } catch {}   // 上滑取消：引擎同步收尾并广播状态
        return;
      }
    };
    const onTouchEnd = (e: Event) => { try { e.stopPropagation(); } catch {} onUp(); };
    const onMouseDown = (e: Event) => {
      const ce = e as Event & { cancelable: boolean };
      if (ce.cancelable) { try { ce.preventDefault(); } catch {} }
      try { ce.stopPropagation(); } catch {}
      onDown();
    };
    // 鼠标长按：按住态松开（窗口级捕获——按住时指针可移出按钮）
    const onWinMouseUp = () => onUp();
    const onKeyDown = (e: KeyboardEvent) => {
      // toggle 录音中 Esc 取消（点按模式专用；触摸 hold 松手即结束）
      const e2 = l2();
      if (e.key === "Escape" && e2?.recording?.()) { try { e2.cancel?.(); } catch {} }
    };
    // toggle 模式：点任意处结束（🎤/面板内豁免；本次点击被吞——防 Send 空发）
    const onWinClickCapture = (e: MouseEvent) => {
      const e2 = l2();
      if (!e2?.recording?.()) return;
      const target = e.target as Element | null;
      if (target && typeof target.closest === "function" && target.closest("#aiti-voice-candidates, #aiti-voice-affix, #aiti-voice-inline, [data-composer-affix]")) return;
      try { e.stopPropagation(); e.preventDefault(); } catch {}
      e2.stop();
    };
    // 右键 🎤 = 打开语音配置面板（消除语义混淆：左键录音，右键设置）
    const onCtx = (e: Event) => {
      try { e.preventDefault(); e.stopPropagation(); } catch {}
      try { (window as any).__aitiVoiceInputOpenPanel?.(); } catch {}
    };
    const onHostCancel = () => { try { if (l2()?.recording?.()) l2()?.cancel?.(); } catch {} };

    el.addEventListener("touchstart", onTouchStart, { passive: false } as AddEventListenerOptions);
    el.addEventListener("touchmove", onTouchMove, { passive: false } as AddEventListenerOptions);
    el.addEventListener("touchend", onTouchEnd);
    el.addEventListener("touchcancel", onTouchEnd);
    el.addEventListener("mousedown", onMouseDown);
    el.addEventListener("contextmenu", onCtx, { passive: false } as AddEventListenerOptions);
    window.addEventListener("mouseup", onWinMouseUp, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("click", onWinClickCapture, true);
    window.addEventListener("pi-web:composer-affix-cancel", onHostCancel);
    return () => {
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
      el.removeEventListener("mousedown", onMouseDown);
      el.removeEventListener("contextmenu", onCtx);
      window.removeEventListener("mouseup", onWinMouseUp, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("click", onWinClickCapture, true);
      window.removeEventListener("pi-web:composer-affix-cancel", onHostCancel);
    };
  }, [featOn]);

  // 按钮视觉：红脉动 = 录音中（voice-l2 状态广播驱动）；取消瞬间黄色
  const recording = !!rec && !rec.canceled;
  const coarse = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
  const idleHint = coarse ? t("asr.holdToTalk") : t("asr.clickToTalk") + (coarse ? "" : " · 右键设置");
  const hint = rec ? (rec.canceled ? "已取消" : rec.mode === "toggle" ? "点击任意处结束 · Esc 取消" : "松手结束 · 上滑取消") : idleHint;

  if (!featOn) return null;
  return (
    <button
      ref={btnRef}
      type="button"
      id="aiti-voice-affix"
      data-composer-affix="1"
      aria-label={hint}
      title={hint}
      style={{
        width: 32, height: 32, display: "flex", alignItems: "center", justifyContent: "center", padding: 0,
        background: "none", border: "none", borderRadius: 9,
        color: rec ? (rec.canceled ? "var(--warn, #f59e0b)" : "var(--danger, #ef4444)") : "var(--text-muted)",
        cursor: "pointer", touchAction: "none", userSelect: "none", WebkitUserSelect: "none", WebkitTouchCallout: "none",
        animation: recording ? "aiti-voice-pulse 1.2s infinite" : undefined,
        transition: "color 0.12s",
      } as React.CSSProperties}
    >
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z" />
        <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
        <line x1="12" y1="19" x2="12" y2="22" />
      </svg>
    </button>
  );
}

