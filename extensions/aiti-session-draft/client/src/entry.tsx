/**
 * aiti-session-draft client entry.
 *
 * Register:
 *   - dialogs: the always-mounted pad (float + corner bar, auto-show on a new draft)
 *   - rightFileDock / sidebarExplorerDock: the ⇱ docked faces
 *   - composerTools: a manual open button
 *   - client service `aiti-session-draft`: { add, open, getState, subscribe } for
 *     aiti-msg-smart's "new session" action.
 */
import { __setCtx, extSvc, regSvc, t } from "./host-shim";
import { declareDockZones, openFloat, sidebarZoneOf } from "@aiti-ai/ext-shared/ext-float-dock";
import { DraftPadDialogs, DraftPadRightFace, DraftPadSidebarFace, PAD_KEY } from "./panel";
import { isMinimized, setMinimized, subscribeUi } from "./ui-store";
import { hostDraft } from "./host-draft";
import type { SessionDraftService } from "./types";

function OpenButton() {
  return (
    <button
      type="button"
      title={t("pad.title")}
      aria-label={t("pad.title")}
      onClick={() => {
        const cwd = extSvc<{ getCwd?: () => string | null }>("pi-web.newSession")?.getCwd?.() ?? null;
        if (cwd) hostDraft()?.openAt(cwd, { create: true });
        setMinimized(false);
        openFloat(PAD_KEY);
      }}
      style={{
        display: "flex", alignItems: "center", justifyContent: "center",
        minWidth: 26, height: 26, padding: "0 6px", background: "none", border: "none",
        color: "var(--text-muted, #777)", cursor: "pointer", fontSize: 13, borderRadius: 5,
      }}
    >
      ✎
    </button>
  );
}

export default function register(ctx: Record<string, any>): void {
  __setCtx(ctx);
  declareDockZones(PAD_KEY, [sidebarZoneOf(PAD_KEY), "right-panel"]);
  ctx.registerItems?.("dialogs", [{ id: "draft-pad", render: DraftPadDialogs }]);
  ctx.registerItems?.("rightFileDock", [{
    id: "draft-pad",
    render: DraftPadRightFace,
    meta: { title: "i18n:pad.title" },
  }]);
  ctx.registerItems?.("sidebarExplorerDock", [{
    id: "draft-pad",
    render: DraftPadSidebarFace,
    meta: { title: "i18n:pad.title", priority: 2, align: "bottom" },
  }]);
  ctx.registerItems?.("composerTools", [{
    id: "draft-pad-open",
    render: OpenButton,
    meta: { label: "i18n:pad.title" },
  }]);

  const service: SessionDraftService = {
    add: (payload) => hostDraft()?.add(payload) ?? false,
    open: () => { setMinimized(false); openFloat(PAD_KEY); },
    getState: () => ({ snapshot: hostDraft()?.get() ?? null, minimized: isMinimized() }),
    subscribe: (cb) => {
      const offHost = hostDraft()?.subscribe(cb);
      const offUi = subscribeUi(cb);
      return () => { offHost?.(); offUi(); };
    },
  };
  regSvc("aiti-session-draft.pad", service);
}
