/**
 * aiti-git-history · client entry (JSX + TS, vite lib build → dist/aiti-git-history-client.mjs).
 *
 * register(ctx):
 *  - pages slot: the full-page browser (lazy — materialized on first open)
 *  - toolbar slot: "History" button opening the page
 *  - registerExtService("aiti-git-history.open", fn): consumed by aiti-folder's git menus
 *    ({ cwd, ref?, path? } → jump straight into the matching view)
 *
 * The app keeps a module-level pending-open slot (same pattern as aiti-git-review's G.open):
 * early callers before the page mounts only record intent; the page's first-mount effect
 * applies it (idempotent, no polling).
 */
import { __setCtx, apiUrl } from "./host-shim";
import { createGitOpsApi } from "@aiti-ai/ext-shared/git-ops-client/api";
import { GitHistoryApp, openHistory } from "./app";

export default function register(ctx: Record<string, any>) {
  __setCtx(ctx);

  // Toolbar + pages (declarative lazy items, aiti-git-review pattern)
  ctx.registerItems?.("toolbar", [{
    id: "aiti-git-history-open",
    meta: {
      label: "i18n:gh.toolbar",
      title: "i18n:gh.toolbarTitle",
      icon: "icons/history.svg",
      onClick: () => openHistory({}),
    },
  }]);
  ctx.registerItems?.("pages", [{ id: "aiti-git-history-page", render: GitHistoryApp }]);

  // Service surface for host menus (folder NestedGitBar / root GitBar extraItems)
  const api = createGitOpsApi({ apiUrl });
  const open = (opts: { cwd?: string; ref?: string; path?: string; view?: string } = {}) => {
    openHistory(opts);
    return true;
  };
  try { ctx.registerExtService?.("aiti-git-history.open", open); } catch { /* old host: service channel absent */ }
  // early-global fallback (same two-track pattern as aiti-git-review)
  (window as any).__aitiGitHistoryOpen = open;
  (window as any).__aitiGitHistoryProbe = (cwd: string) => api.refs(cwd).then((r: any) => r.status === 200).catch(() => false);

  try { console.log("[aiti-git-history] client mounted (pages/toolbar/service)"); } catch { /* noop */ }

  return () => {
    try { delete (window as any).__aitiGitHistoryOpen; } catch { /* noop */ }
    try { delete (window as any).__aitiGitHistoryProbe; } catch { /* noop */ }
  };
}

