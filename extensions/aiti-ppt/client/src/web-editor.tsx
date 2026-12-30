/**
 * web-editor.tsx - the host-side modal around the self-hosted GrapesJS page.
 *
 * The iframe talks to PptPanel through postMessage; this component only renders
 * the host chrome (page navigation, page operations, save status, conflict bar,
 * confirm bars and the lock overlay).
 */
export type WebEditConflict = {
  conflictId?: string;
  baseHash?: string;
  currentHash?: string;
  files?: { base?: string; local?: string; remote?: string; meta?: string };
  dir?: string;
  patchTool?: string;
};

export type WebEditConfirm = null | "delete" | "discard-close";

export type WebHistUi = {
  open: boolean;
  loading: boolean;
  error: string;
  entries: Array<any>;
  confirmId: string;
  busy: boolean;
  msg: string;
};

export type WebEditUi = {
  open: boolean;
  index: number;
  slideCount: number;
  hidden: boolean;
  statusKind: "loading" | "ready" | "saving" | "saved" | "syncing" | "conflict" | "ai" | "error";
  statusText: string;
  conflict: WebEditConflict | null;
  locked: boolean;
  confirm: WebEditConfirm;
};

export function WebEditorModal(props: {
  ui: WebEditUi | null;
  iframeSrc: string;
  iframeRef: { current: HTMLIFrameElement | null };
  onClose: () => void;
  onSaveNow: () => void;
  onPrevPage: () => void;
  onNextPage: () => void;
  onNewPage: () => void;
  onDuplicatePage: () => void;
  onDeletePage: () => void;
  onToggleHidden: () => void;
  onConfirmDelete: () => void;
  onConfirmDiscardClose: () => void;
  onCancelConfirm: () => void;
  onConflictAi: () => void;
  onConflictReload: () => void;
  onConflictOverwrite: () => void;
  history: WebHistUi;
  footer?: any;
  aiNotice?: string;
  onOpenHistory: () => void;
  onCloseHistory: () => void;
  onRefreshHistory: () => void;
  onAskRestore: (id: string) => void;
  onConfirmRestore: () => void;
  onCancelRestore: () => void;
}) {
  const ui = props.ui;
  if (!ui || !ui.open) return null;
  const conflict = ui.conflict;
  const conflictPath = conflict && conflict.files
    ? (conflict.files.local || conflict.dir || "")
    : "";
  const locked = ui.locked;
  const actionDisabled = locked || ui.statusKind === "loading" || ui.statusKind === "ai";
  return (
    <div className="ppt-wemask" onClick={() => props.onClose()}>
      <div
        className="ppt-webox"
        role="dialog"
        aria-modal="true"
        aria-label="网页编辑"
        data-modal-dialog="1"
        tabIndex={-1}
        onClick={(e: any) => e.stopPropagation()}
        onKeyDown={(e: any) => {
          if (e.key !== "Escape" || e.defaultPrevented) return;
          const target = e.target as HTMLElement | null;
          if (target && typeof target.closest === "function" && target.closest(".ppt-ac")) return;
          e.stopPropagation();
          props.onClose();
        }}
      >
        <div className="ppt-wehead">
          <b>网页编辑</b>
          <div className="ppt-wegroups">
            <button type="button" className="ppt-btn" title="上一页" disabled={ui.index <= 0 || actionDisabled} onClick={props.onPrevPage}>‹</button>
            <span className="ppt-muted ppt-wecount">第 {ui.index + 1} / {ui.slideCount} 页</span>
            <button type="button" className="ppt-btn" title="下一页" disabled={ui.index >= ui.slideCount - 1 || actionDisabled} onClick={props.onNextPage}>›</button>
            {ui.hidden ? <span className="ppt-hidden-tag" title="放映/导出时跳过；可点「取消隐藏」恢复">已隐藏</span> : null}
          </div>
          <div className="ppt-wegroups">
            <button type="button" className="ppt-btn" title="在当前页后新建一页" disabled={actionDisabled} onClick={props.onNewPage}>＋ 新建页</button>
            <button type="button" className="ppt-btn" title="复制当前页并插到后面" disabled={actionDisabled} onClick={props.onDuplicatePage}>⧉ 复制页</button>
            <button type="button" className="ppt-btn" title="隐藏/取消隐藏当前页" disabled={actionDisabled} onClick={props.onToggleHidden}>{ui.hidden ? "取消隐藏" : "隐藏页"}</button>
            <button type="button" className="ppt-btn" title="删除当前页" disabled={actionDisabled || ui.slideCount <= 1} onClick={props.onDeletePage}>🗑 删除页</button>
          </div>
          <span className="ppt-weheadspace" />
          <button type="button" className="ppt-btn" title="查看 / 恢复当前页历史版本" disabled={actionDisabled} onClick={props.onOpenHistory}>历史版本</button>
          <span className={"ppt-westatus " + ui.statusKind}>{ui.statusText}</span>
          <button type="button" className="ppt-btn primary" disabled={actionDisabled} onClick={props.onSaveNow}>保存当前页</button>
          <button type="button" className="ppt-x" aria-label="关闭" title="关闭" onClick={props.onClose}>✕</button>
        </div>

        {ui.confirm === "delete" ? (
          <div className="ppt-weconfirm">
            <span>删除第 {ui.index + 1} 页？</span>
            <span className="ppt-weheadspace" />
            <button type="button" className="ppt-btn danger" onClick={props.onConfirmDelete}>删除</button>
            <button type="button" className="ppt-btn" onClick={props.onCancelConfirm}>取消</button>
          </div>
        ) : null}
        {ui.confirm === "discard-close" ? (
          <div className="ppt-weconfirm">
            <span>有未保存的改动或未解决的冲突，放弃并关闭？</span>
            <span className="ppt-weheadspace" />
            <button type="button" className="ppt-btn danger" onClick={props.onConfirmDiscardClose}>放弃并关闭</button>
            <button type="button" className="ppt-btn" onClick={props.onCancelConfirm}>继续编辑</button>
          </div>
        ) : null}

        {conflict ? (
          <div className="ppt-weconflict">
            <span className="ppt-weconflict-title">保存冲突：本页已被外部修改</span>
            <span className="ppt-muted">已保留三方历史版本（base / local / remote）</span>
            <span className="ppt-weconflict-files" title={conflictPath || "edit-history"}>
              {conflict.dir ? conflict.dir : "stateDir/edit-history"}
            </span>
            <span className="ppt-weheadspace" />
            <button type="button" className="ppt-btn" onClick={props.onConflictReload} disabled={ui.statusKind === "ai"}>载入磁盘版本</button>
            <button type="button" className="ppt-btn" onClick={props.onConflictOverwrite} disabled={ui.statusKind === "ai"}>用我的版本覆盖</button>
            <button type="button" className="ppt-btn primary" onClick={props.onConflictAi} disabled={ui.statusKind === "ai"}>交给 AI 合并</button>
          </div>
        ) : null}

        <div className="ppt-webody">
          <iframe ref={props.iframeRef} src={props.iframeSrc} className="ppt-weframe" title="网页编辑"></iframe>
          {locked ? (
            <div className="ppt-welock">
              <div className="ppt-welockbox">
                {ui.statusKind === "ai" ? "已交给 AI 合并，等待文件更新…" : "请先处理保存冲突（载入磁盘版本 / 用我的版本覆盖 / 交给 AI 合并）"}
              </div>
            </div>
          ) : null}
        </div>
        {props.footer ? <div className="ppt-weai">{props.footer}</div> : null}
        {props.aiNotice ? <div className="ppt-weai-notice" role="status">{props.aiNotice}</div> : null}
        {props.history && props.history.open ? (
          <div className="ppt-hismask" onClick={() => props.onCloseHistory()}>
            <div
              className="ppt-hisbox"
              role="dialog"
              aria-modal="true"
              aria-label="历史版本"
              data-modal-dialog="1"
              tabIndex={-1}
              onClick={(e: any) => e.stopPropagation()}
              onKeyDown={(e: any) => { if (e.key === "Escape") { e.stopPropagation(); props.onCloseHistory(); } }}
            >
              <div className="ppt-hishead">
                <b>历史版本</b>
                <span className="ppt-muted">第 {ui.index + 1} 页 · {props.history.entries.length} 条</span>
                <button type="button" className="ppt-btn" disabled={props.history.loading || props.history.busy} onClick={props.onRefreshHistory}>刷新</button>
                <button type="button" className="ppt-x" aria-label="关闭历史版本" title="关闭" onClick={props.onCloseHistory}>✕</button>
              </div>
              {props.history.confirmId ? (
                <div className="ppt-weconfirm">
                  <span>恢复到该版本？当前内容会先记入历史。</span>
                  <span className="ppt-weheadspace" />
                  <button type="button" className="ppt-btn danger" disabled={props.history.busy} onClick={props.onConfirmRestore}>{props.history.busy ? "恢复中…" : "确认恢复"}</button>
                  <button type="button" className="ppt-btn" disabled={props.history.busy} onClick={props.onCancelRestore}>取消</button>
                </div>
              ) : null}
              {props.history.msg ? <div className="ppt-hismsg">{props.history.msg}</div> : null}
              <div className="ppt-hislist">
                {props.history.loading ? <div className="ppt-muted" style={{ padding: 12 }}>加载中…</div> : null}
                {props.history.error ? <div className="ppt-msg err" style={{ padding: 12 }}>{props.history.error}</div> : null}
                {!props.history.loading && !props.history.error && !props.history.entries.length ? <div className="ppt-muted" style={{ padding: 12 }}>暂无历史版本</div> : null}
                {props.history.entries.map((e: any) => {
                  const kindLabel: Record<string, string> = { base: "基线", save: "保存", conflict: "冲突快照", merged: "合并", restore: "恢复" };
                  const date = new Date(Number(e.at) || 0);
                  const pad = (n: number) => (n < 10 ? "0" + n : "" + n);
                  const ts = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
                  return (
                    <div key={e.id} className={"ppt-hisitem" + (props.history.confirmId === e.id ? " on" : "")}>
                      <div className="ppt-hisrow">
                        <span className={"ppt-hiskind " + String(e.kind || "")}>{kindLabel[e.kind] || e.kind}</span>
                        <span className="ppt-histime">{ts}</span>
                        <span className="ppt-hishash">{String(e.hash || e.localHash || "").slice(0, 10)}</span>
                      </div>
                      <div className="ppt-hispreview">{e.preview || "（无文本预览）"}</div>
                      <div className="ppt-hisrow">
                        <span className="ppt-muted">{e.size ? Math.max(1, Math.round(Number(e.size) / 1024)) + " KB" : ""}</span>
                        <span className="ppt-weheadspace" />
                        <button type="button" className="ppt-btn" disabled={props.history.busy} onClick={() => props.onAskRestore(e.id)}>恢复此版本</button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
