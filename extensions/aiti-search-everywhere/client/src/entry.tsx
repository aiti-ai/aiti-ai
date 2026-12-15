/**
 * entry — registers the palette, the double-Shift gesture, the provider service
 * and the `ext.aiti-search-everywhere.open` action.
 *
 * The mod+p binding lives in the manifest and is dispatched by the host
 * registry (so aiti-hotkeys can rebind it); the double-Shift gesture is
 * detected here because the keybinding grammar has no modifier-only stroke.
 */

import { __setCtx, defineAction, regSvc, t } from "./host-shim";
import { createProviderRegistry } from "./provider-api";
import { commandsProvider, docsProvider, filesProvider, sessionsProvider } from "./providers";
import { createDoubleShiftDetector } from "./search-logic";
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
    for (const dispose of providerDisposers) dispose();
    serviceDisposer?.();
  };
}
