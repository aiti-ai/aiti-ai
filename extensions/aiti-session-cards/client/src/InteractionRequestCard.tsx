/**
 * InteractionRequestCard —— 交互元语请求卡（自 pi-web core 外迁，aiti-session-cards 接管；
 * 方案 docs/pi-web-agent-capability-ui-ext-plan.md §3.1。原组件 components/InteractionRequestCard.tsx）。
 *
 * 数据源：sessionRequestCard 插槽 extra（request = useAgentSession 派生单状态；respond = 统一作答分派）。
 * 形态按 kind 分：
 *   - interaction:plan_approval：方案审批（zcode ExitPlanMode 适配）——方案全文 markdown + 批准/反馈后拒绝/拒绝。
 *     「带反馈提交」在 zcode 语义里是 deny+reason=反馈 → agent 收到反馈继续修改方案。
 *   - interaction:ask_user：问题询问（zcode AskUserQuestion 适配）——选项按钮（单选/多选）+ 提交/跳过。
 *   - interaction:tool_auth：工具授权（CC 族 can_use_tool 兜底形态，如 EnterPlanMode）——input 摘要 + 拒绝/允许。
 *   - interaction:open_url：OAuth 登录链接（omp login 适配）——打开登录页/复制短链/关闭；单向无需作答。
 *   - interaction:generic：自由形态兜底——prompt + input 摘要 + 接受/拒绝。
 * 红线：正文为空的卡不许裸奔——plan 缺方案正文、tool_auth、generic 一律退到 input 摘要 + 默认作答按钮。
 *
 * 交互事件只有一轮生命周期：后端 resolve/清理/turn 收口广播 interaction_expired，宿主清 sessionRequest。
 */

import { useEffect, useMemo, useState } from "react";
import { MiniMarkdown } from "./minimarkdown";
import { SessionPermissionRow } from "./SessionPermissionRow";
import type { SessionRequestCardProps, SessionRequestQuestion } from "./types";

const SUMMARY_KEYS = ["reason", "command", "path", "file_path", "url", "pattern", "query", "description"];

/** The tallest a multiline field grows, in pixels; longer text scrolls inside it. */
const MAX_FIELD_HEIGHT = 200;

/**
 * Fit a multiline field to its content, up to the cap, then let it scroll.
 * The border counts in the box height (border-box) while scrollHeight leaves it out, so it is
 * added back: without it one line overflows by the border's 2px and shows a scrollbar.
 */
function fitField(field: HTMLTextAreaElement, maxHeight = MAX_FIELD_HEIGHT): void {
  field.style.height = "auto";
  const border = field.offsetHeight - field.clientHeight;
  const height = field.scrollHeight + border;
  field.style.height = `${Math.min(height, maxHeight)}px`;
  field.style.overflowY = height > maxHeight ? "auto" : "hidden";
}

/** Option button labels (kind -> label; name wins) -- the old PermissionCard branch folded into tool_auth. */
function permissionOptionLabel(o: { kind?: string; name?: string }): string {
  if (o.name) return o.name;
  const map: Record<string, string> = {
    allow_once: "本次允许", allow_always: "总是允许",
    reject_once: "本次拒绝", reject_always: "总是拒绝",
  };
  return map[String(o.kind ?? "")] ?? String(o.kind ?? "选择");
}

/** agent 工具授权负载 → 人话摘要：已知键逐行挑出，allowedPrompts 单列，其余退 JSON。 */
function askSummary(input: unknown): string {
  if (input == null) return "";
  if (typeof input === "string") return input;
  if (typeof input !== "object") return String(input);
  const obj = input as Record<string, unknown>;
  const lines: string[] = [];
  for (const key of SUMMARY_KEYS) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) lines.push(`${key}: ${value.trim()}`);
  }
  const prompts = obj.allowedPrompts;
  if (Array.isArray(prompts)) {
    for (const item of prompts) {
      const entry = item as { prompt?: unknown; tool?: unknown };
      if (typeof entry?.prompt !== "string") continue;
      lines.push(`允许命令: ${entry.prompt}${typeof entry.tool === "string" ? `（${entry.tool}）` : ""}`);
    }
  }
  return lines.length ? lines.join("\n") : JSON.stringify(input, null, 2);
}

/** extension_ui.* projections stuff the internal method name into toolName — a raw key must not
 *  reach end users: map it to a friendly label and hide unknown methods; real tool names
 *  (Bash/Read, etc.) pass through unchanged. Labels are Chinese, matching the card's fixed copy. */
const EXT_UI_LABELS: Record<string, string> = {
  select: "界面选项", confirm: "界面确认", input: "界面输入", editor: "界面编辑", open_url: "界面链接",
};

function extUiTag(toolName?: string): string | null {
  const m = toolName?.match(/^extension_ui\.([a-z_]+)$/);
  if (!m) return toolName ?? null;
  return EXT_UI_LABELS[m[1]] ?? null;
}

export default function InteractionRequestCard({ request, respond }: SessionRequestCardProps) {
  const [busy, setBusy] = useState(false);
  const [planFeedback, setPlanFeedback] = useState<string | null>(null);
  /** ask_user 附加说明（可选）——随回答经 respond message → zcode annotations.notes 回给 agent。 */
  const [note, setNote] = useState("");
  /** Per-question answer: the picked label (single / multi-select set) or the typed free-text value, keyed by question. */
  const freeTextInput = request.input as { method?: unknown; prefill?: unknown; placeholder?: unknown } | null;
  /** A single "editor" question seeds from its prefill (e.g. a value shown for copying). */
  const freeTextSeed = (): Record<string, string | string[]> => {
    const first = request.questions?.[0];
    return freeTextInput?.method === "editor" && typeof freeTextInput.prefill === "string" && first
      ? { [first.question]: freeTextInput.prefill }
      : {};
  };
  const [picks, setPicks] = useState<Record<string, string | string[]>>(freeTextSeed);
  // New request (same component instance) → reseed picks, so a stale answer never leaks
  // into the next question.
  useEffect(() => {
    setPicks(freeTextSeed());
    // Re-seed only on identity change of the request, not on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request.requestId]);
  /** open_url 复制成功的瞬时反馈。 */
  const [copied, setCopied] = useState(false);

  const isPlan = request.kind === "interaction:plan_approval";
  const isAsk = request.kind === "interaction:ask_user";
  // "permission" is the legacy kind still sent by permission_request backends until S6;
  // one route renders it as tool_auth so the option table keeps working in the window.
  const isToolAuth = request.kind === "interaction:tool_auth" || request.kind === "permission";
  const isGeneric = request.kind === "interaction:generic";
  const isOpenUrl = request.kind === "interaction:open_url";
  /** Body-less shapes (tool_auth/generic, and plan without a body) → input summary keeps the card alive.
   *  Unknown kinds (new backend adapter kinds this card doesn't know yet) fall to summary + default
   *  actions too — never a buttonless dead-end card. */
  const isUnknownKind = !isPlan && !isAsk && !isToolAuth && !isGeneric && !isOpenUrl;
  const summaryText = askSummary(request.input);
  /** The option table (ACP optionId/kind): protocol semantics such as "always allow" must travel as optionId. */
  const permissionOptions = request.options?.length ? request.options : null;
  const allowOptionId = permissionOptions?.find((o) => String(o.kind ?? "").startsWith("allow"))?.optionId;
  const showSummary = !!summaryText && (isToolAuth || isGeneric || isUnknownKind || (isPlan && !request.plan));
  /** 打开登录页用完整 URL；复制优先本机短链（长 OAuth URL 手抄易截断）。 */
  const openUrlTarget = request.url ?? request.launchUrl;
  const copyUrlTarget = request.launchUrl ?? request.url;
  const questions = useMemo(
    // options is required by the slot contract; a backend that omits it degrades to
    // "no choices" instead of throwing on options.map (the input/editor projections did).
    () => (request.questions ?? []).map((q) => ({ ...q, options: Array.isArray(q.options) ? q.options : [] })),
    [request.questions],
  );
  /** Free-text questions (no options) need a typed answer; the value rides answers[question]. */
  const hasFreeText = questions.some((q) => q.options.length === 0);
  const freeTextMultiline = freeTextInput?.method === "editor";
  /** ask_user completeness: a multi-select needs >=1 pick, a single-select exactly one, a free-text question non-blank text. */
  const allAnswered = questions.length === 0 || questions.every((q) => {
    const v = picks[q.question];
    if (q.options.length === 0) return typeof v === "string" && v.trim().length > 0;
    return Array.isArray(v) ? v.length > 0 : typeof v === "string";
  });

  const respondWith = async (action: "accept" | "decline", extra?: { answers?: Record<string, string | string[]>; message?: string; optionId?: string }) => {
    if (busy) return;
    setBusy(true);
    try {
      await respond({ action, ...extra });
    } finally {
      setBusy(false);
    }
  };

  const pickOption = (q: SessionRequestQuestion, label: string) => {
    setPicks((prev) => {
      if (q.multiSelect) {
        const cur = Array.isArray(prev[q.question]) ? (prev[q.question] as string[]) : [];
        return { ...prev, [q.question]: cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label] };
      }
      return { ...prev, [q.question]: prev[q.question] === label ? label : label };
    });
  };

  const buttonBase = "cursor-pointer rounded-lg border px-3 py-1.5 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50";

/**
 * Button color variants as inline styles. Arbitrary-value Tailwind classes containing a space
 * (bg-[var(--ok, #22c55e)]) can never match a generated rule — candidates are split on
 * whitespace — so the confirm button rendered transparent-bg + white text = INVISIBLE on the
 * light theme ("no confirm button, only reject" incident, 2026-12-01). Layout utilities stay
 * in buttonBase (their literals exist in the host source, so the rules are generated).
 */
const buttonColors = {
  primary: { background: "var(--ok, #22c55e)", borderColor: "transparent", color: "#fff" },
  danger: { background: "transparent", borderColor: "#ef444466", color: "var(--danger, #ef4444)" },
  warn: { background: "transparent", borderColor: "#f59e0b66", color: "var(--warn, #f59e0b)" },
  neutral: { background: "transparent", borderColor: "var(--border)", color: "var(--text-muted)" },
} as const;

  return (
    <div
      data-testid="interaction-request-card"
      // aiti-float 浮窗契约：装了 aiti-float 即可拖拽/置前/位置持久化（未装时下面样式兜底居中）。
      // 居中必须用 left/right+margin（无 transform）——float 接管 left/top 但不清 transform，
      // translateX(-50%) 会把接管后的面板持续偏移半个宽度。
      // autoh：问题数不定高度随内容；pos=asis：首次浮窗化保持当前渲染位（不跳屏幕中心）。
      data-ext-float="1"
      data-ext-float-key="piweb-interaction-card"
      data-ext-float-autoh="1"
      data-ext-float-pos="asis"
      data-ext-float-full="small"
      style={{
        position: "fixed",
        bottom: 140,
        left: 0,
        right: 0,
        margin: "0 auto",
        zIndex: 260,
        width: isPlan ? "min(680px, 94vw)" : "min(560px, 92vw)",
        maxHeight: "86vh",
        overflowY: "auto",
        background: "var(--bg-panel)",
        border: `1px solid ${isPlan ? "#8b5cf688" : "#3b82f688"}`,
        borderRadius: 12,
        boxShadow: "0 8px 32px rgba(0,0,0,0.35)",
        padding: "12px 14px",
        fontFamily: "var(--font-mono)",
      }}
    >
      {/* 标题行 */}
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
        <span style={{ fontSize: 14 }}>{isPlan ? "📋" : isAsk ? "❓" : (isToolAuth || isOpenUrl) ? "🔐" : "💬"}</span>
        <strong style={{ fontSize: 13, color: "var(--text)" }}>
          {isPlan ? "方案审批" : isAsk ? "需要你的输入" : isToolAuth ? "工具授权" : isOpenUrl ? "登录授权" : "交互请求"}
        </strong>
        {extUiTag(request.toolName) && (
          <span style={{ marginLeft: "auto", fontSize: 11, color: "var(--accent)" }}>{extUiTag(request.toolName)}</span>
        )}
      </div>

      {request.prompt && (
        <div style={{ fontSize: 11, color: "var(--text-muted)", marginBottom: 8, whiteSpace: "pre-wrap" }}>{request.prompt}</div>
      )}

      {/* plan_approval：方案全文 markdown（扩展自带 MiniMarkdown——React 转义，零 HTML 直插） */}
      {isPlan && request.plan && (
        <div style={{
          maxHeight: "44vh", overflowY: "auto", background: "var(--bg)", borderRadius: 8,
          padding: "10px 12px", marginBottom: 8, border: "1px solid var(--border)",
        }}>
          <MiniMarkdown text={request.plan} />
        </div>
      )}

      {/* plan 反馈输入（反馈后拒绝 = agent 收到反馈继续修改方案） */}
      {isPlan && planFeedback !== null && (
        <textarea
          autoFocus
          value={planFeedback}
          onChange={(e) => setPlanFeedback(e.target.value)}
          placeholder="告诉 agent 方案哪里需要修改（将作为拒绝理由回给 agent）…"
          rows={3}
          style={{
            width: "100%", marginBottom: 8, borderRadius: 8, border: "1px solid var(--border)",
            background: "var(--bg)", color: "var(--text)", fontSize: 12, padding: "8px 10px", resize: "vertical",
          }}
        />
      )}

      {/* ask_user：问题 + 选项（可滚容器——float 接管后根节点 overflow:hidden，长问卷在此滚动）。
       * 视觉对齐 aiti-user-* 问答面板契约：问题区左强调条 + 高对比、选项全宽 + 数字徽标、主操作绿。 */}
      {isAsk && (
        <div style={{ maxHeight: "44vh", overflowY: "auto" }}>
          {questions.map((q, qi) => (
            <div key={`${qi}-${q.question.slice(0, 24)}`} style={{ marginBottom: 10 }}>
              <div style={{
                fontSize: 13, fontWeight: 600, color: "var(--text)", marginBottom: 6, lineHeight: 1.6,
                whiteSpace: "pre-wrap", wordBreak: "break-word",
                background: "color-mix(in srgb, var(--accent) 8%, transparent)",
                borderLeft: "3px solid var(--accent)", borderRadius: 6, padding: "8px 10px",
              }}>
                {q.header && <span style={{ color: "var(--text-muted)", marginRight: 6 }}>[{q.header}]</span>}
                {q.question}
                {q.multiSelect && <span style={{ fontSize: 10, color: "var(--text-dim)", marginLeft: 6 }}>（多选）</span>}
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                {q.options.length === 0 ? (
                  // Free-text answer: a text field instead of option buttons. Enter submits a
                  // single-line answer (IME-safe); the textarea keeps Ctrl/Cmd+Enter free.
                  freeTextMultiline ? (
                    <textarea
                      value={String(picks[q.question] ?? "")}
                      onChange={(e) => setPicks((prev) => ({ ...prev, [q.question]: e.target.value }))}
                      rows={6}
                      autoFocus
                      style={{
                        width: "100%", padding: "8px 10px", borderRadius: 7, border: "1px solid var(--border)",
                        background: "var(--bg)", color: "var(--text)", outline: "none", fontSize: 12,
                        lineHeight: 1.55, resize: "vertical", fontFamily: "var(--font-mono)",
                      }}
                    />
                  ) : (
                    <input
                      value={String(picks[q.question] ?? "")}
                      placeholder={typeof freeTextInput?.placeholder === "string" ? freeTextInput.placeholder : undefined}
                      onChange={(e) => setPicks((prev) => ({ ...prev, [q.question]: e.target.value }))}
                      onKeyDown={(e) => {
                        if (e.key !== "Enter" || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                        const typed = e.currentTarget.value;
                        if (!typed.trim()) return;
                        void respondWith("accept", { answers: { ...picks, [q.question]: typed } });
                      }}
                      autoFocus
                      style={{
                        width: "100%", padding: "8px 10px", borderRadius: 7, border: "1px solid var(--border)",
                        background: "var(--bg)", color: "var(--text)", outline: "none", fontSize: 13,
                      }}
                    />
                  )
                ) : q.options.map((opt, oi) => {
                  const cur = picks[q.question];
                  const selected = Array.isArray(cur) ? cur.includes(opt.label) : cur === opt.label;
                  return (
                    <button
                      key={opt.label}
                      type="button"
                      onClick={() => pickOption(q, opt.label)}
                      style={{
                        display: "flex", alignItems: "center", gap: 8, textAlign: "left", width: "100%",
                        cursor: "pointer", borderRadius: 8, padding: "6px 10px",
                        border: `1px solid ${selected ? "var(--accent)" : "var(--border)"}`,
                        background: selected ? "color-mix(in srgb, var(--accent) 12%, transparent)" : "var(--bg)",
                        color: "var(--text)",
                      }}
                    >
                      <span style={{
                        flex: "0 0 auto", minWidth: 18, height: 18, padding: "0 4px", borderRadius: 5,
                        display: "inline-flex", alignItems: "center", justifyContent: "center",
                        fontSize: 11, fontWeight: 700, boxSizing: "border-box",
                        background: selected ? "var(--accent)" : "color-mix(in srgb, var(--accent) 18%, transparent)",
                        color: selected ? "#fff" : "var(--text-muted)",
                      }}>
                        {oi + 1}
                      </span>
                      <span style={{ fontSize: 12, fontWeight: 600, marginRight: 8 }}>
                        {selected ? "◉" : q.multiSelect ? "○" : "◯"} {opt.label}
                      </span>
                      {opt.description && (
                        <span style={{ fontSize: 11, color: "var(--text-muted)" }}>{opt.description}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ask_user 附加说明（可选）：补充上下文/自定义回答，经 message → annotations.notes 回给 agent.
          A free-text question already owns the answer field, so the note is hidden there. */}
      {isAsk && !hasFreeText && (
        <textarea
          value={note}
          onChange={(e) => { setNote(e.target.value); fitField(e.currentTarget); }}
          placeholder="附加说明（可选）：补充上下文、修正选项含义，或写出选项之外的回答…"
          rows={2}
          style={{
            width: "100%", marginBottom: 8, borderRadius: 8, border: "1px solid var(--border)",
            background: "var(--bg)", color: "var(--text)", fontSize: 12, padding: "7px 10px",
            resize: "none", overflowY: "hidden",
          }}
        />
      )}

      {/* open_url：登录授权链接（单向卡——打开/复制链接，无需作答） */}
      {isOpenUrl && (openUrlTarget ?? copyUrlTarget) && (
        <div style={{ marginBottom: 8 }}>
          <div style={{
            background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 8,
            padding: "8px 10px", fontSize: 11, color: "var(--text-muted)",
            wordBreak: "break-all", maxHeight: 80, overflowY: "auto",
          }}>
            {openUrlTarget ?? copyUrlTarget}
          </div>
          <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 4 }}>
            点击「打开登录页」在浏览器完成授权，agent 检测到授权后会自动继续；弹窗被拦截时复制链接手动打开。
          </div>
        </div>
      )}

      {/* open_url 无 url/launchUrl 时的原始负载兜底 */}
      {isOpenUrl && !(openUrlTarget ?? copyUrlTarget) && request.input != null && (
        <pre style={{
          maxHeight: 160, overflowY: "auto", fontSize: 11, background: "var(--bg)", borderRadius: 6,
          padding: "6px 8px", margin: "0 0 8px", whiteSpace: "pre-wrap", wordBreak: "break-all", color: "var(--text-muted)",
        }}>
          {typeof request.input === "string" ? request.input : JSON.stringify(request.input, null, 2)}
        </pre>
      )}

      {/* 无专属正文形态（tool_auth / generic / plan 缺正文）：input 摘要 */}
      {showSummary && (
        <pre style={{
          maxHeight: 160, overflowY: "auto", fontSize: 11, background: "var(--bg)", borderRadius: 6,
          padding: "6px 8px", margin: "0 0 8px", whiteSpace: "pre-wrap", wordBreak: "break-all", color: "var(--text-muted)",
        }}>
          {summaryText}
        </pre>
      )}

      {/* 动作区 */}
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", alignItems: "center" }}>
        {isPlan && (
          planFeedback === null ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => setPlanFeedback("")}
              className={buttonBase} style={buttonColors.warn}
            >
              反馈修改意见
            </button>
          ) : (
            <button
              type="button"
              disabled={busy || !planFeedback.trim()}
              title={!planFeedback.trim() ? "请填写反馈内容" : "作为拒绝理由回给 agent 继续修改方案"}
              onClick={() => void respondWith("accept", { message: planFeedback.trim() })}
              className={buttonBase} style={buttonColors.warn}
            >
              提交反馈
            </button>
          )
        )}
        {isAsk && (
          <button
            type="button"
            disabled={busy}
            title="拒绝回答（agent 会收到拒绝）"
            onClick={() => void respondWith("decline")}
            className={buttonBase} style={buttonColors.danger}
          >
            跳过
          </button>
        )}
        {isAsk && (
          <button
            type="button"
            disabled={busy || !allAnswered}
            title={!allAnswered ? "请先完成所有问题的选择" : undefined}
            onClick={() => void respondWith("accept", { answers: picks, message: note.trim() || undefined })}
            className={buttonBase} style={buttonColors.primary}
          >
            提交回答
          </button>
        )}
        {isToolAuth && !permissionOptions && (
          <>
            <button
              type="button"
              disabled={busy}
              title="拒绝本次工具调用（agent 收到拒绝理由后继续）"
              onClick={() => void respondWith("decline")}
              className={buttonBase} style={buttonColors.danger}
            >
              拒绝
            </button>
            <button
              type="button"
              disabled={busy}
              title="允许 agent 执行该工具并继续"
              onClick={() => void respondWith("accept")}
              className={buttonBase} style={buttonColors.primary}
            >
              允许
            </button>
          </>
        )}
        {isToolAuth && permissionOptions?.map((o) => {
          const deny = String(o.kind ?? "").startsWith("reject");
          return (
            <button
              key={String(o.optionId ?? o.kind ?? o.name)}
              type="button"
              disabled={busy}
              onClick={() => void respondWith(deny ? "decline" : "accept", { optionId: o.optionId })}
              className={buttonBase} style={deny ? buttonColors.danger : buttonColors.primary}
            >
              {permissionOptionLabel(o)}
            </button>
          );
        })}
        {isPlan && planFeedback === null && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void respondWith("decline")}
            className={buttonBase} style={buttonColors.danger}
          >
            拒绝
          </button>
        )}
        {isPlan && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void respondWith("accept")}
            className={buttonBase} style={buttonColors.primary}
          >
            批准方案
          </button>
        )}
        {isOpenUrl && (
          <>
            <button
              type="button"
              disabled={busy || !copyUrlTarget}
              title="复制授权链接（优先本机短链，避免长 URL 截断）"
              onClick={() => {
                if (!copyUrlTarget) return;
                void navigator.clipboard?.writeText(copyUrlTarget).catch(() => {});
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1500);
              }}
              className={buttonBase} style={buttonColors.neutral}
            >
              {copied ? "已复制 ✓" : "复制链接"}
            </button>
            <button
              type="button"
              disabled={busy}
              title="仅清掉本卡；agent 检测到授权完成会自动继续"
              onClick={() => void respondWith("accept")}
              className={buttonBase} style={buttonColors.neutral}
            >
              关闭
            </button>
            <button
              type="button"
              disabled={busy || !openUrlTarget}
              title={openUrlTarget ?? undefined}
              onClick={() => openUrlTarget && window.open(openUrlTarget, "_blank", "noopener,noreferrer")}
              className={buttonBase} style={buttonColors.primary}
            >
              打开登录页
            </button>
          </>
        )}
        {isGeneric && (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={() => void respondWith("decline")}
              className={buttonBase} style={buttonColors.danger}
            >
              拒绝
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void respondWith("accept")}
              className={buttonBase} style={buttonColors.primary}
            >
              接受
            </button>
          </>
        )}
        {isUnknownKind && (
          // Unknown-kind fallback actions: same deny/accept pair as generic (fail-open, never a dead card)
          <>
            <button
              type="button"
              disabled={busy}
              onClick={() => void respondWith("decline")}
              className={buttonBase} style={buttonColors.danger}
            >
              拒绝
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void respondWith("accept")}
              className={buttonBase} style={buttonColors.primary}
            >
              接受
            </button>
          </>
        )}
      </div>
      {isToolAuth && request.input != null && (
        <details style={{ margin: "0 0 8px" }}>
          <summary style={{ fontSize: 11, color: "var(--text-muted)", cursor: "pointer", userSelect: "none" }}>详情（完整入参）</summary>
          <pre style={{
            maxHeight: 160, overflowY: "auto", fontSize: 11, background: "var(--bg)", borderRadius: 6,
            padding: "6px 8px", margin: "6px 0 0", whiteSpace: "pre-wrap", wordBreak: "break-all", color: "var(--text-muted)",
          }}>
            {typeof request.input === "string" ? request.input : JSON.stringify(request.input, null, 2)}
          </pre>
        </details>
      )}
      {/* Only tool authorization carries a permission decision; plan/ask/open_url are not
          "allow-ish" interactions and must not offer a mode shortcut that answers them. */}
      {isToolAuth && (
        <SessionPermissionRow request={request} respond={respond} busy={busy} optionId={allowOptionId} />
      )}
    </div>
  );
}
