/** Live pi-web references that worktree cleanup must respect (open sessions, provisioning). */
import { getRpcSessionInfos } from "./rpc-manager.ts";
import { findActiveProvisioningForPath } from "./worktree-provisioning.ts";

export interface WorktreeRuntimeState {
  activeSessionCwds: string[];
  provisioningActive: (worktreePath: string) => boolean;
}

export function getWorktreeRuntimeState(): WorktreeRuntimeState {
  let activeSessionCwds: string[] = [];
  try {
    activeSessionCwds = getRpcSessionInfos()
      .map((session) => session.cwd)
      .filter((cwd): cwd is string => typeof cwd === "string" && cwd.length > 0);
  } catch {
    // A broken registry must not make cleanup look safer than it is: hold nothing
    // here, but provisioning (below) still holds its worktrees.
  }
  return {
    activeSessionCwds,
    provisioningActive: (worktreePath) => {
      try {
        return findActiveProvisioningForPath(worktreePath) !== null;
      } catch {
        return true; // fail safe
      }
    },
  };
}
