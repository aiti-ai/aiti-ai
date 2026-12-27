/**
 * aiti-qoder-agent · merged browser entry.
 *
 * The extension has two browser surfaces, each historically a standalone
 * `export default register(ctx)` module:
 *   - qoder-context-window-client.mjs — sessionInfoPanel / modelSelectorFooter
 *     render items (per-model context window editor);
 *   - controlled-login-client.mjs — the controlled-login dialog + toolbar entry.
 *
 * The host's client contract takes ONE `client: "dist/<file>"` declaration per
 * extension and calls its default export with the client ctx, so this entry
 * fans the ctx out to both registers and composes their disposers.
 */
import registerContextWindow from "./qoder-context-window-client.mjs";
import registerControlledLogin from "./controlled-login-client.mjs";

export default function register(ctx) {
  const disposers = [];
  for (const register of [registerContextWindow, registerControlledLogin]) {
    const disposer = register(ctx);
    if (typeof disposer === "function") disposers.push(disposer);
  }
  return () => { for (const dispose of disposers) dispose(); };
}
