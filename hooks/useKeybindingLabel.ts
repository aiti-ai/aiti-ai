"use client";

import { useSyncExternalStore } from "react";
import { keybindingLabel, subscribeKeybindings } from "@/lib/ext/keybindings-runtime";

/**
 * The display label of a command's live shortcut ("⇧⌘M" / "Ctrl+Shift+M"), kept
 * current across rebinds, disables and extension reloads.
 *
 * The DOM attribute (`data-aiti-shortkey`, lib/ext/shortcut-hints.ts) is the
 * usual route for tooltips; this hook is for values that must be strings in JS
 * — `aria-keyshortcuts`, or a translated sentence with the key inside it.
 *
 * The snapshot is a string, so it is stable for `useSyncExternalStore`; the
 * server snapshot is undefined (the server has no registry), which keeps the
 * first client render identical to the server's and lets the value arrive right
 * after mount instead of causing a hydration mismatch.
 */
export function useKeybindingLabel(command: string | undefined | null): string | undefined {
  return useSyncExternalStore(
    subscribeKeybindings,
    () => (command ? keybindingLabel(command) : undefined),
    () => undefined,
  );
}