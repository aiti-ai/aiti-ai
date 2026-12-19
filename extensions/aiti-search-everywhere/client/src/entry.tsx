/**
 * entry — registers the palette, the double-Shift gesture, the provider service,
 * the history entry in the composer affix and the
 * `ext.aiti-search-everywhere.open*` actions.
 *
 * The mod+p / mod+shift+h bindings live in the manifest and are dispatched by
 * the host registry (so aiti-hotkeys can rebind them); the double-Shift gesture
 * is detected here because the keybinding grammar has no modifier-only stroke.
 * Touch screens get a double-tap on the empty composer or the blank message
 * area instead (there is no keyboard for either gesture).
 */

import { __setCtx, defineAction, regSvc, t } from "./host-shim";
import { createProviderRegistry } from "./provider-api";
import { commandsProvider, docsProvider, filesProvider, promptsProvider, sessionsProvider } from "./providers";
import { createDoubleShiftDetector, createDoubleTapDetector } from "./search-logic";
import { Palette, createOpenState } from "./palette";

const AFFIX_BUTTON = {
  width: 20, height: 20, display: "flex", alignItems: "center", justifyContent: "center",
  // The affix row is a default-stretch flex row: without this the 20px button pins
  // to the row top and sits ~6px above the 32px voice/image buttons next to it.
  alignSelf: "center",
  padding: 0, background: "none", border: "none", borderRadius: 99,
  color: "var(--text-dim)", cursor: "pointer", touchAction: "manipulation", userSelect: "none",
} as const;

export default function register(ctx: Record<string, any>) {
  __setCtx(ctx);

  const state = createOpenState();
  const registry = createProviderRegistry();
  const providerDisposers = [commandsProvider, sessionsProvider, promptsProvider, filesProvider, docsProvider]
    .map((provider) => registry.register(provider));

  const open = () => state.open();
  const openPromptHistory = () => state.open({ prefix: "p", scope: "current" });

  // Composer trailing affix: the history icon shows only on an empty input, so
  // the host's own × clear button (content only) and this entry never coexist.
  const PromptHistoryAffix = (props: { inputValue?: string }) => {
    if (props?.inputValue) return null;
    return (
      <button
        type="button"
        data-composer-affix="1"
        data-aiti-shortkey="ext.aiti-search-everywhere.openPromptHistory"
        aria-label={t("se.promptHistory.label")}
        title={t("se.promptHistory.label")}
        onMouseDown={(event: { preventDefault?: () => void }) => event.preventDefault?.()}
        onClick={openPromptHistory}
        style={AFFIX_BUTTON}
        onMouseEnter={(event: { currentTarget: HTMLElement }) => { event.currentTarget.style.color = "var(--text)"; }}
        onMouseLeave={(event: { currentTarget: HTMLElement }) => { event.currentTarget.style.color = "var(--text-dim)"; }}
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 12a9 9 0 1 0 3-6.7" />
          <path d="M3 4v5h5" />
          <path d="M12 7v5l3 2" />
        </svg>
      </button>
    );
  };
  ctx.registerItems?.("composerAffix", [{ id: "prompt-history", render: PromptHistoryAffix }]);

  const features = ctx.features as { get?: (id: string) => unknown } | undefined;
  const doubleShiftEnabled = features?.get?.("doubleShift.enabled") !== false;
  const doubleShift = createDoubleShiftDetector();
  const onShiftKey = (event: KeyboardEvent) => {
    if (doubleShift(event)) state.open();
  };
  if (doubleShiftEnabled && typeof window !== "undefined") {
    // Capture, read-only: the gesture never prevents the Shift press itself.
    // Both halves are needed: the detector fires on the second Shift release.
    window.addEventListener("keydown", onShiftKey, true);
    window.addEventListener("keyup", onShiftKey, true);
  }

  // Touch screens and mice: double-tap / double-click the empty composer or
  // the blank message area. Taps on messages, links, buttons and filled inputs
  // are ignored.
  const tapOpensSearch = (target: EventTarget | null): boolean => {
    if (!(target instanceof Element)) return false;
    const input = target.closest("[data-chat-input]");
    if (input) return input instanceof HTMLTextAreaElement && input.value.trim() === "";
    if (target.closest("a,button,input,textarea,select,[role='button'],[contenteditable='true']")) return false;
    return !!target.closest("[data-chat-scroll]") && !target.closest("[data-entry-id]");
  };
  const doubleTap = createDoubleTapDetector();
  let lastTapAllowed = false;
  // The tap that opens the palette is also the second tap of a browser double
  // tap, and its default action runs after the open: a word gets selected in
  // the fresh palette (the native selection popup then covers it), the
  // compatibility mouse events fire (their click could even run the row under
  // the finger) and the input loses the focus. Cancel that touchend while it
  // is still ahead; an engine that dispatches it before pointerup leaves
  // nothing to cancel, and the palette also drops any selection that lands.
  let openerTapPending = false;
  const onPointerDown = () => { openerTapPending = false; };
  const onTouchEnd = (event: TouchEvent) => {
    if (!openerTapPending) return;
    openerTapPending = false;
    event.preventDefault();
  };
  const onPointerUp = (event: PointerEvent) => {
    const allowed = tapOpensSearch(event.target);
    const doubled = doubleTap(event);
    if (doubled && allowed && lastTapAllowed && !state.isOpen()) {
      state.open();
      if (event.pointerType === "touch") openerTapPending = true;
    }
    lastTapAllowed = allowed;
  };
  if (typeof window !== "undefined") {
    window.addEventListener("pointerdown", onPointerDown, true);
    // Non-passive on purpose: the opening tap's touchend is canceled.
    window.addEventListener("touchend", onTouchEnd, { capture: true, passive: false });
    window.addEventListener("pointerup", onPointerUp, true);
  }

  const serviceDisposer = regSvc("aiti-search-everywhere.providers", registry);

  defineAction({
    id: "ext.aiti-search-everywhere.open",
    title: "Search Everywhere",
    category: ["ui"],
    run: () => {
      open();
      return true;
    },
  });
  defineAction({
    id: "ext.aiti-search-everywhere.openPromptHistory",
    title: t("se.promptHistory.title"),
    category: ["ui"],
    run: () => {
      openPromptHistory();
      return true;
    },
  });

  ctx.registerItems?.("dialogs", [{
    id: "search-everywhere",
    render: () => <Palette registry={registry} state={state} />,
    meta: { open },
  }]);

  // Command-catalog entries (no render point): the App Center card and input
  // suggestions consume them, which is the only way in on touch devices without
  // a keyboard for mod+p, mod+shift+h or the double-Shift gesture.
  ctx.registerItems?.("commands", [
    {
      id: "open",
      meta: {
        label: t("se.open.label"),
        title: t("se.open.title"),
        icon: "icons/search.svg",
        category: "ui",
        keywords: ["search", "find", "palette", "quick open", "搜索", "全局搜索"],
        onClick: open,
      },
    },
    {
      id: "openPromptHistory",
      meta: {
        label: t("se.promptHistory.label"),
        title: t("se.promptHistory.title"),
        icon: "icons/search.svg",
        category: "ui",
        keywords: ["prompt", "history", "message", "提示词", "历史"],
        onClick: openPromptHistory,
      },
    },
  ]);

  return () => {
    if (doubleShiftEnabled && typeof window !== "undefined") {
      window.removeEventListener("keydown", onShiftKey, true);
      window.removeEventListener("keyup", onShiftKey, true);
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("touchend", onTouchEnd, true);
      window.removeEventListener("pointerup", onPointerUp, true);
    }
    for (const dispose of providerDisposers) dispose();
    serviceDisposer?.();
  };
}
