/**
 * sidebar/use-worktree —— session-manager binding of the shared worktree runtime
 * (@aiti-ai/ext-shared/git-ops-client/use-worktree): the hook itself lives in _shared so the
 * folder browser's git bars (root + nested repos) run the exact same semantics. This wrapper
 * only supplies session-manager's apiUrl and workspace-key normalizer.
 */
import { apiUrl } from "../host-shim";
import { normalizeWorkspaceKey } from "./pure";
import { useWorktree as useSharedWorktree } from "@aiti-ai/ext-shared/git-ops-client/use-worktree";

export type { WorktreeEntry, WorktreeStateInfo, WorktreeRuntime } from "@aiti-ai/ext-shared/git-ops-client/use-worktree";

export function useWorktree(cwd: string | null, onCwdChange?: (cwd: string) => void, _extraRefreshKey?: unknown) {
  return useSharedWorktree({ cwd, onCwdChange, apiUrl, normalizeKey: normalizeWorkspaceKey });
}
