/**
 * QueueRow —— 队列行增强组件（从 core ChatInput 移植，消费 actions 原语）。
 *
 * 迁移来源：components/ChatInput.tsx 增强版 QueuedMessageRow（↑/↓/拖拽/steer-send/
 * 转 followUp/取回/删除）。差异：不接收 onXXX props，统一经 props.actions 原语调用；
 * isCoarsePointer 由核心传入（扩展无该 hook）。
 */
import { useEffect, useRef, useState } from "react";
import { ensureMaterialized, t } from "./host-shim";
import { steerSendThenRemove } from "./steer-send";
import type { QueueLiveView, QueuePanelActions, QueueImage } from "./types";

export interface QueueRowProps {
  kind: "steer" | "follow-up";
  text: string;
  /** 队列条目携带的图片（base64）：行内缩略图预览 + 插队直发带图。 */
  images?: QueueImage[];
  /** 附件标记（live 视图投影，脱 base64）：文本前图标用。 */
  hasImages?: boolean;
  /** 前向兼容：队列链路尚不支持文件附件，恒 false；未来 files 入队后自动生效。 */
  hasFiles?: boolean;
  index: number;
  total: number;
  actions: QueuePanelActions;
  /** Reads the current live queue: the steer-send removal relocates its entry by
   *  text, and the queue can move while the send is awaited (a render-time view
   *  would be stale). */
  getLive: () => QueueLiveView;
  /** 拖拽/触摸拖拽（与 core 同语义）。 */
  onDragStart?: (index: number) => void;
  onDragOver?: (index: number) => void;
  onDrop?: (targetIndex: number) => void;
  onTouchMoveTo?: (targetIndex: number) => void;
  dragging?: boolean;
  isCoarsePointer?: boolean;
  /** steer 只读（外部 agent 后端）：隐藏全部行级操作与拖拽，仅展示（提示见徽标 title）。 */
  steerReadonly?: boolean;
  /** Draw a separator above this row (list look, so the rows do not read as one continuous text field). */
  divider?: boolean;
}

const iconBtn: Record<string, string | number> = {
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  width: 20,
  height: 20,
  padding: 0,
  border: "none",
  borderRadius: 5,
  background: "transparent",
  color: "var(--text-dim)",
  cursor: "pointer",
  flexShrink: 0,
};

/** Pick an entry's images out of an export live list (flat mirror order → per-kind index). */
export function entryImagesFromExport(live: Array<{ kind: string; images?: QueueImage[] }>, kind: "steer" | "followUp", index: number): QueueImage[] {
  const sameKind = (live ?? []).filter((e) => e.kind === kind);
  const entry = sameKind[index];
  return (entry?.images ?? []).filter((im) => Boolean(im && typeof im.data === "string" && im.data.length > 0));
}

/** File extension for a downloaded image, from its MIME type (png default). */
function extFromMime(mime: string): string {
  const m = /image\/(png|jpeg|webp|gif|bmp|svg\+xml)/.exec(mime || "");
  if (!m) return "png";
  if (m[1] === "jpeg") return "jpg";
  return m[1] === "svg+xml" ? "svg" : m[1];
}

/**
 * Open in the editor extension's unified viewer (zoom/pan/rotate/download — the
 * same full preview chat messages use). aiti-editor is a lazy extension
 * (clientImmediately:false — its client bundle only loads when something pulls
 * it), so pull it explicitly first: ctx.ensureMaterialized is the official
 * cross-extension interaction-time bootstrap API (how session-manager pulls
 * aiti-folder/app-center). Idempotent, resolves false when truly absent → the
 * caller falls back to its own inline overlay.
 */
async function openFullImagePreview(dataUrl: string, alt: string): Promise<boolean> {
  await ensureMaterialized("aiti-editor");
  const ed = (globalThis as { __aitiEditor?: { openImagePreview?: (src: string, options?: { alt?: string }) => boolean } }).__aitiEditor;
  if (ed && typeof ed.openImagePreview === "function") {
    return ed.openImagePreview(dataUrl, { alt }) !== false;
  }
  return false;
}

/** 队列行附件图标（lucide image / paperclip）：消息文本前标记该条带图片/文件。 */
export function AttachIcons({ hasImages, hasFiles, onImageClick }: { hasImages?: boolean; hasFiles?: boolean; onImageClick?: () => void }) {
  if (!hasImages && !hasFiles) return null;
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 2, flexShrink: 0, color: "var(--text-dim)" }}>
      {hasImages && (
        <span title={t("chat.queueHasImages")} style={{ display: "inline-flex", alignItems: "center" }}>
          {onImageClick ? (
            <button
              type="button"
              title={t("chat.queueViewAttachments")}
              aria-label={t("chat.queueViewAttachments")}
              onClick={(e) => { e.stopPropagation(); onImageClick(); }}
              style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", padding: 0, border: "none", background: "transparent", color: "inherit", cursor: "pointer" }}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                <circle cx="8.5" cy="8.5" r="1.5" />
                <polyline points="21 15 16 10 5 21" />
              </svg>
            </button>
          ) : (
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
              <circle cx="8.5" cy="8.5" r="1.5" />
              <polyline points="21 15 16 10 5 21" />
            </svg>
          )}
        </span>
      )}
      {hasFiles && (
        <span title={t("chat.queueHasFiles")} style={{ display: "inline-flex", alignItems: "center" }}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
          </svg>
        </span>
      )}
    </span>
  );
}

export function QueueRow({ kind, text, images, hasImages, hasFiles, index, total, actions, getLive, onDragStart, onDragOver, onDrop, onTouchMoveTo, dragging, isCoarsePointer, steerReadonly, divider }: QueueRowProps) {
  // Non-passive touchstart blocker: React registers its root touchstart/touchmove
  // listeners as passive, so e.preventDefault() inside onTouchStart/onTouchMove is
  // a no-op (console warning + default still runs). Some mobile browsers (Huawei
  // etc.) ignore user-select:none on long-press and pop the system text-selection
  // menu, which cancels the touch sequence and makes drag-to-reorder impossible.
  // A native non-passive listener is required to actually kill that default.
  const rowRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = rowRef.current;
    if (!el) return;
    const block = (e: TouchEvent) => {
      if (e.target instanceof Element && e.target.closest("button, a")) return;
      e.preventDefault();
    };
    el.addEventListener("touchstart", block, { passive: false });
    return () => el.removeEventListener("touchstart", block);
  }, []);
  // 外部 agent 后端的 steer 条目：已注入后端 CLI 进程，撤回/移动/转换均不被协议支持
  // （backend-queue 对 steer 管理操作一律报错）——隐藏全部操作仅展示。
  const ro = kind === "steer" && Boolean(steerReadonly);
  // 「插队此条目」的入口只在 core 下发 steerSend 时存在（存在即本会话有 steer 注入面）：
  // steer:false 的后端点了只会把条目 remove 掉而消息发不出去——静默吞输入，必须收起。
  const canSteerOut = Boolean(actions.steerSend);
  // Attachment viewer: click the row's image marker → list this entry's images with
  // preview + download. Images travel only in the export view (live projection
  // strips base64), so the fetch goes through actions.exportAll.
  const [viewer, setViewer] = useState<{ images: QueueImage[] } | null>(null);
  const canViewAttachments = Boolean(hasImages) || (images?.length ?? 0) > 0;
  const openAttachments = async () => {
    let imgs = (images ?? []).filter((im) => Boolean(im && im.data));
    if (!imgs.length) {
      const data = await actions.exportAll();
      if (data?.live) imgs = entryImagesFromExport(data.live, kind === "steer" ? "steer" : "followUp", index);
    }
    if (!imgs.length) return;
    // Single image (the common case): straight into the message-style full viewer
    // (zoom/pan/download). The alt doubles as the viewer's download filename.
    // Multiple images need a picker first — the viewer is single-image.
    if (imgs.length === 1) {
      const name = `queued-image-1.${extFromMime(imgs[0].mimeType)}`;
      if (await openFullImagePreview(`data:${imgs[0].mimeType};base64,${imgs[0].data}`, name)) return;
    }
    setViewer({ images: imgs });
  };
  // 注意：扩展 host-shim 的 t() 走 ctx 委托（扩展 i18n 表）。
  // 行内取回（append 合并）→ actions.recallOne（core 置 edit-intent + 写值）
  const doRecall = () => { void actions.recallOne(kind === "follow-up" ? "followUp" : "steer", index); };
  const doRemove = (permanent: boolean) => { void actions.remove(kind === "follow-up" ? "followUp" : "steer", index, permanent ? { permanent: true } : undefined); };
  // Send first, remove only once the backend accepted the steer — and remove the
  // entry by text (the live queue may have moved meanwhile). See steer-send.ts.
  const doSteerSend = () => {
    void steerSendThenRemove({ actions, kind: "followUp", index, text, images, getLive, remove: actions.remove });
  };
  const doConvert = () => { void actions.convert(kind === "steer" ? "steer" : "followUp", index, kind === "steer" ? "followUp" : "steer"); };
  const doMove = (dir: -1 | 1) => { void actions.move(kind === "steer" ? "steer" : "followUp", index, index + dir); };

  const canUp = index > 0;
  const canDown = index < total - 1;
  const coarse = Boolean(isCoarsePointer);
  // Touch drag state (mobile).
  const touchDragRef = useRef<{ y: number; moved: boolean } | null>(null);
  const touchOverElRef = useRef<HTMLElement | null>(null);
  const clearTouchOver = () => {
    if (touchOverElRef.current) {
      touchOverElRef.current.style.background = "";
      touchOverElRef.current.style.borderRadius = "";
      touchOverElRef.current = null;
    }
  };
  const handleTouchStart = (e: React.TouchEvent) => {
    if (e.target instanceof Element && e.target.closest("button, a")) return;
    // Default is prevented by the native non-passive listener above (React's
    // synthetic onTouchStart is passive). The row body has no click affordance
    // (all buttons take the early return above), so suppressing it is safe.
    e.stopPropagation();
    touchDragRef.current = { y: e.touches[0].clientY, moved: false };
  };
  const handleTouchMove = (e: React.TouchEvent) => {
    const d = touchDragRef.current;
    if (!d) return;
    const t = e.touches[0];
    const dy = t.clientY - d.y;
    if (!d.moved) {
      if (Math.abs(dy) < 8) return;
      d.moved = true;
      const el = e.currentTarget as HTMLElement;
      el.style.opacity = "0.45";
      el.style.background = "color-mix(in srgb, var(--accent) 8%, transparent)";
      el.style.borderRadius = "6px";
    }
    e.stopPropagation();
    // Scrolling stays suppressed by touch-action:none + the native non-passive
    // touchstart preventDefault (scroll never starts from a row).
    const el = document.elementFromPoint(t.clientX, t.clientY);
    const row = el?.closest?.("[data-queue-row]");
    if (row && row !== e.currentTarget) {
      const target = row as HTMLElement;
      if (touchOverElRef.current !== target) {
        clearTouchOver();
        touchOverElRef.current = target;
        target.style.background = "color-mix(in srgb, var(--accent) 14%, transparent)";
        target.style.borderRadius = "6px";
      }
    } else if (touchOverElRef.current) {
      clearTouchOver();
    }
  };
  const handleTouchEnd = (e: React.TouchEvent) => {
    const d = touchDragRef.current;
    touchDragRef.current = null;
    const rowEl = e.currentTarget as HTMLElement;
    rowEl.style.opacity = "";
    rowEl.style.background = "";
    rowEl.style.borderRadius = "";
    clearTouchOver();
    if (!d?.moved) return;
    e.stopPropagation();
    const el = document.elementFromPoint(e.changedTouches[0].clientX, e.changedTouches[0].clientY);
    const row = el?.closest?.("[data-queue-row]") as HTMLElement | null;
    if (!row || row === e.currentTarget) return;
    const to = Number(row.dataset.queueIndex);
    if (!Number.isNaN(to) && to !== index && onTouchMoveTo) onTouchMoveTo(to);
  };

  return (
    <>
    <div
      ref={rowRef}
      title={text}
      data-queue-row="1"
      data-queue-kind={kind}
      data-queue-index={index}
      draggable={Boolean(onDragStart) && !coarse && !ro}
      onDragStart={(e) => {
        onDragStart?.(index);
        e.dataTransfer.effectAllowed = "move";
        try { e.dataTransfer.setData("text/plain", String(index)); } catch { /* ignore */ }
      }}
      onDragOver={(e) => {
        if (!onDragOver) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        onDragOver(index);
      }}
      onDrop={(e) => {
        if (!onDrop) return;
        e.preventDefault();
        onDrop(index);
      }}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchEnd}
      onContextMenu={(e) => e.preventDefault()}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: "3px 10px",
        fontSize: 12,
        color: "var(--text-muted)",
        minWidth: 0,
        touchAction: "none",
        userSelect: "none",
        WebkitUserSelect: "none",
        WebkitTouchCallout: "none",
        cursor: onDragStart && !coarse ? "grab" : "default",
        ...(divider ? { borderTop: "1px solid var(--border)" } : {}),
        ...(dragging
          ? { opacity: 0.45, background: "color-mix(in srgb, var(--accent) 8%, transparent)", borderRadius: 6 }
          : {}),
      }}
    >
      <span
        title={ro ? t("chat.queueSteerReadonly") : undefined}
        style={{
          flexShrink: 0,
          fontSize: 10,
          fontFamily: "var(--font-mono)",
          padding: "1px 7px",
          borderRadius: 999,
          border: `1px solid ${kind === "steer" ? "color-mix(in srgb, var(--accent) 45%, transparent)" : "var(--border)"}`,
          color: kind === "steer" ? "var(--accent)" : "var(--text-dim)",
          cursor: ro ? "help" : undefined,
        }}
      >
        {kind === "steer" ? t("chat.steer") : t("chat.followUp")}
      </span>
      <AttachIcons hasImages={hasImages || (images && images.length > 0)} hasFiles={hasFiles} onImageClick={canViewAttachments ? () => { void openAttachments(); } : undefined} />
      <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1 }}>{text}</span>
      {images && images.length > 0 && (
        <span style={{ display: "inline-flex", alignItems: "center", gap: 3, flexShrink: 0 }}>
          {images.slice(0, 4).map((im, i) => (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              key={i}
              src={`data:${im.mimeType};base64,${im.data}`}
              alt=""
              title={images.length > 4 ? `${images.length} 张图片` : "队列图片"}
              style={{ width: 22, height: 22, objectFit: "cover", borderRadius: 4, border: "1px solid var(--border)", display: "block" }}
            />
          ))}
          {images.length > 4 && (
            <span style={{ fontSize: 10, color: "var(--text-dim)", flexShrink: 0 }}>+{images.length - 4}</span>
          )}
        </span>
      )}
      {/* Reorder arrows on pointer-fine screens only: the rows are too cramped on a
          phone for two more tap targets, and touch drag (long-press + move) stays
          available there as the reorder gesture. */}
      {total > 1 && !ro && !coarse && (
        <span style={{ display: "inline-flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
          <button
            title={t("chat.queueMoveUp")}
            aria-label="queueMoveUp"
            disabled={!canUp}
            onClick={() => doMove(-1)}
            style={{ ...iconBtn, cursor: canUp ? "pointer" : "default", opacity: canUp ? 1 : 0.3 }}
          >
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="18 15 12 9 6 15" />
            </svg>
          </button>
          <button
            title={t("chat.queueMoveDown")}
            aria-label="queueMoveDown"
            disabled={!canDown}
            onClick={() => doMove(1)}
            style={{ ...iconBtn, cursor: canDown ? "pointer" : "default", opacity: canDown ? 1 : 0.3 }}
          >
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="6 9 12 15 18 9" />
            </svg>
          </button>
        </span>
      )}
      {kind === "follow-up" && canSteerOut && (
        <button
          title={t("chat.queueSteerSend")}
          aria-label="queueSteerSend"
          onClick={doSteerSend}
          style={{ ...iconBtn, color: "rgba(180,130,0,1)" }}
          onMouseEnter={(e) => {
            e.currentTarget.style.background = "rgba(234,179,8,0.12)";
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.background = "transparent";
          }}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M5 12h14" /><polyline points="12 5 19 12 12 19" />
          </svg>
        </button>
      )}
      {kind === "steer" && !ro && (
        <button
          title={t("chat.queueToFollowUp")}
          aria-label="queueToFollowUp"
          onClick={doConvert}
          style={{ ...iconBtn, color: "rgba(129,140,248,1)" }}
          onMouseEnter={(e) => {
            e.currentTarget.style.background = "rgba(129,140,248,0.14)";
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.background = "transparent";
          }}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="8 3 4 7 8 11" />
            <polyline points="16 13 20 17 16 21" />
            <line x1="4" y1="7" x2="20" y2="7" />
            <line x1="20" y1="17" x2="4" y2="17" />
          </svg>
        </button>
      )}
      {!ro && (
        <button
          title={t("chat.queueRecallOne")}
        aria-label="queueRecallOne"
        onClick={doRecall}
        style={iconBtn}
        onMouseEnter={(e) => {
          e.currentTarget.style.background = "var(--bg-hover)";
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.background = "transparent";
        }}
      >
        {/* 铅笔（square-pen）= 移回输入框编辑 */}
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
          <path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z" />
        </svg>
      </button>
      )}
      {!ro && (
        <button
          title={t("chat.queueRemove")}
          aria-label="queueRemoveOne"
        onClick={() => doRemove(false)}
        style={{ ...iconBtn, color: "var(--text-dim)" }}
        onMouseEnter={(e) => {
          e.currentTarget.style.color = "var(--danger, #ef4444)";
          e.currentTarget.style.background = "color-mix(in srgb, var(--danger, #ef4444) 12%, transparent)";
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.color = "var(--text-dim)";
          e.currentTarget.style.background = "transparent";
        }}
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="3 6 5 6 21 6" />
          <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
          <line x1="10" y1="11" x2="10" y2="17" />
          <line x1="14" y1="11" x2="14" y2="17" />
        </svg>
      </button>
      )}
    </div>
    {viewer && (
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("chat.queueAttachmentsTitle")}
        onClick={() => setViewer(null)}
        style={{ position: "fixed", inset: 0, zIndex: 10000, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}
      >
        <div
          onClick={(e) => e.stopPropagation()}
          style={{ background: "var(--bg-panel)", border: "1px solid var(--border)", borderRadius: 10, maxWidth: "min(560px, 92vw)", maxHeight: "82vh", overflowY: "auto", padding: "12px 14px", boxShadow: "0 12px 40px rgba(0,0,0,0.35)" }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 10 }}>
            <span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--text)" }}>{t("chat.queueAttachmentsTitle")}</span>
            <button
              type="button"
              aria-label="close"
              onClick={() => setViewer(null)}
              style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 22, height: 22, padding: 0, border: "none", borderRadius: 5, background: "transparent", color: "var(--text-dim)", cursor: "pointer" }}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
            </button>
          </div>
          {viewer.images.length > 1 ? (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
              {viewer.images.map((im, i) => {
                const dataUrl = `data:${im.mimeType};base64,${im.data}`;
                return (
                  <div key={i} style={{ width: 96, display: "flex", flexDirection: "column", gap: 3 }}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={dataUrl}
                      alt=""
                      style={{ width: 96, height: 96, objectFit: "cover", display: "block", borderRadius: 6, border: "1px solid var(--border)", cursor: "zoom-in" }}
                      onClick={() => { const name = `queued-image-${i + 1}.${extFromMime(im.mimeType)}`; void openFullImagePreview(dataUrl, name); }}
                    />
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 4 }}>
                      <span style={{ fontSize: 10.5, color: "var(--text-muted)" }}>{t("chat.queueAttachmentImage", { n: String(i + 1) })}</span>
                      <a
                        href={dataUrl}
                        download={`queued-image-${i + 1}.${extFromMime(im.mimeType)}`}
                        title={t("chat.queueAttachmentDownload")}
                        style={{ fontSize: 10.5, color: "var(--accent)", textDecoration: "none" }}
                      >{t("chat.queueAttachmentDownload")}</a>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : viewer.images.length === 1 && (() => {
            const im = viewer.images[0];
            const dataUrl = `data:${im.mimeType};base64,${im.data}`;
            return (
              <div>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={dataUrl}
                  alt=""
                  style={{ maxWidth: "100%", maxHeight: 300, display: "block", borderRadius: 6, border: "1px solid var(--border)", cursor: "zoom-in" }}
                  onClick={() => { const name = `queued-image-1.${extFromMime(im.mimeType)}`; void openFullImagePreview(dataUrl, name); }}
                />
                <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 4 }}>
                  <span style={{ fontSize: 11, color: "var(--text-muted)" }}>{t("chat.queueAttachmentImage", { n: "1" })} · {im.mimeType}</span>
                  <a
                    href={dataUrl}
                    download={`queued-image-1.${extFromMime(im.mimeType)}`}
                    style={{ fontSize: 11, color: "var(--accent)" }}
                  >{t("chat.queueAttachmentDownload")}</a>
                </div>
              </div>
            );
          })()}
        </div>
      </div>
    )}
    </>
  );
}

// t 来自 host-shim（module 顶部注入由 entry 设置 ctx；这里用运行时 ctx.t 兜底）
