/**
 * entry — registers the palette, the double-Shift gesture, the provider service
 * and the `ext.aiti-search-everywhere.open` action.
 *
 * The mod+p binding lives in the manifest and is dispatched by the host
 * registry (so aiti-hotkeys can rebind it); the double-Shift gesture is
 * detected here because the keybinding grammar has no modifier-only stroke.
 * Touch screens get a double-tap on the empty composer or the blank message
 * area instead (there is no keyboard for either gesture).
 */

import { __setCtx, defineAction, regSvc, t } from "./host-shim";
import { createProviderRegistry } from "./provider-api";
import { commandsProvider, docsProvider, filesProvider, sessionsProvider } from "./providers";
import { createDoubleShiftDetector, createDoubleTapDetector } from "./search-logic";
import { Palette, createOpenState } from "./palette";

export default function register(ctx: Record<string, any>) {
  __setCtx(ctx);

  const state = createOpenState();
  const registry = createProviderRegistry();
  const providerDisposers = [commandsProvider, sessionsProvider, filesProvider, docsProvider]
    .map((provider) => registry.register(provider));

  const features = ctx.features as { get?: (id: string) => unknown } | undefined;
  const doubleShiftEnabled = features?.get?.("doubleShift.enabled") !== false;
  const doubleShift = createDoubleShiftDetector();
  const onKeyDown = (event: KeyboardEvent) => {
    if (doubleShift(event)) state.set(true);
  };
  if (doubleShiftEnabled && typeof window !== "undefined") {
    // Capture, read-only: the gesture never prevents the Shift press itself.
    window.addEventListener("keydown", onKeyDown, true);
  }

  // Touch screens and mice: double-tap / double-click the empty composer or
  // the blank message area. Taps on messages, links, buttons and filled inputs
  // are ignored; the listener is read-only (no preventDefault), so scrolling
  // and text selection are unaffected.
  const tapOpensSearch = (target: EventTarget | null): boolean => {
    if (!(target instanceof Element)) return false;
    const input = target.closest("[data-chat-input]");
    if (input) return input instanceof HTMLTextAreaElement && input.value.trim() === "";
    if (target.closest("a,button,input,textarea,select,[role='button'],[contenteditable='true']")) return false;
    return !!target.closest("[data-chat-scroll]") && !target.closest("[data-entry-id]");
  };
  const doubleTap = createDoubleTapDetector();
  let lastTapAllowed = false;
  const onPointerUp = (event: PointerEvent) => {
    const allowed = tapOpensSearch(event.target);
    const doubled = doubleTap(event);
    if (doubled && allowed && lastTapAllowed && !state.isOpen()) state.set(true);
    lastTapAllowed = allowed;
  };
  if (typeof window !== "undefined") window.addEventListener("pointerup", onPointerUp, true);

  const serviceDisposer = regSvc("aiti-search-everywhere.providers", registry);

  defineAction({
    id: "ext.aiti-search-everywhere.open",
    title: "Search Everywhere",
    category: ["ui"],
    run: () => {
      state.set(true);
      return true;
    },
  });

  ctx.registerItems?.("dialogs", [{
    id: "search-everywhere",
    render: () => <Palette registry={registry} state={state} />,
    meta: { open: () => state.set(true) },
  }]);

  // Command-catalog entry (no render point): the App Center card and the input
  // suggestions consume it, which is the only way in on touch devices without
  // a keyboard for mod+p or the double-Shift gesture.
  ctx.registerItems?.("commands", [{
    id: "open",
    meta: {
      label: t("se.open.label"),
      title: t("se.open.title"),
      icon: "icons/search.svg",
      category: "ui",
      keywords: ["search", "find", "palette", "quick open", "搜索", "全局搜索"],
      onClick: () => state.set(true),
    },
  }]);

  return () => {
    if (doubleShiftEnabled && typeof window !== "undefined") {
      window.removeEventListener("keydown", onKeyDown, true);
    }
    if (typeof window !== "undefined") window.removeEventListener("pointerup", onPointerUp, true);
    for (const dispose of providerDisposers) dispose();
    serviceDisposer?.();
  };
}
