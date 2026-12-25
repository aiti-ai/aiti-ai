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
import { DraftPadDialogs, DraftPadRightFace, DraftPadSidebarFace, PAD_KEY, openPadFor } from "./panel";
import { isMinimized, setMinimized, subscribeUi } from "./ui-store";
import { hostDraft } from "./host-draft";
import { isDraftModeEnabled } from "./draft-mode";
import { isSmallScreen, shouldOpenPadOnNew } from "./pad-follow";
import type { SessionDraftService } from "./types";

function OpenButton() {
  return (
    <button
      type="button"
      title={t("pad.title")}
      aria-label={t("pad.title")}
      onClick={() => {
        const cwd = extSvc<{ getCwd?: () => string | null }>("pi-web.newSession")?.getCwd?.() ?? null;
        openPadFor(cwd);
      }}
      onMouseEnter={(e: any) => { e.currentTarget.style.background = "var(--bg-hover, #262626)"; e.currentTarget.style.color = "var(--text, #ddd)"; }}
      onMouseLeave={(e: any) => { e.currentTarget.style.background = "none"; e.currentTarget.style.color = "var(--text-muted, #777)"; }}
      style={{
        display: "flex", alignItems: "center", justifyContent: "center",
        width: 24, height: 28, padding: 0, flexShrink: 0, background: "none", border: "none",
        color: "var(--text-muted, #777)", cursor: "pointer", borderRadius: 9,
        transition: "background 0.12s, color 0.12s",
      }}
    >
      {/* Same 15px stroke-icon family as the other composer-row buttons: the old
          unicode ✎ rendered in a symbol font (thin serif on Windows) and broke the
          row's visual rhythm. */}
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 20h9" />
        <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z" />
      </svg>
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
    open: () => { openPadFor(); },
    // Implicit New-session path only: small screens always go to the normal
    // new-session page (the pad is full-screen there and would swallow the
    // button); explicit pad opens stay available.
    openFor: (cwd) => shouldOpenPadOnNew({ draftMode: isDraftModeEnabled(), smallScreen: isSmallScreen() }) && openPadFor(cwd),
    getState: () => ({ snapshot: hostDraft()?.get() ?? null, minimized: isMinimized() }),
    subscribe: (cb) => {
      const offHost = hostDraft()?.subscribe(cb);
      const offUi = subscribeUi(cb);
      return () => { offHost?.(); offUi(); };
    },
  };
  regSvc("aiti-session-draft.pad", service);
}
