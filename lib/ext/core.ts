/**
 * Core data contract handed to extensions (ExtServerContext.core).
 *
 * Kept behind explicit functions so extensions never re-implement session
 * reading, running-state tracking, home resolution, or file-access rules —
 * and so the underlying implementations can evolve (e.g. the incremental
 * list cache) without breaking extensions.
 */
import { homedir } from "os";
import { listAllSessions, resolveSessionPath, getSessionEntries, buildSessionContext, findBridgeSessionFileById } from "../session-reader.ts";
import { getAliveRpcSessionIds, stopIdleRpcSession } from "../rpc-manager.ts";
import { allowFileRoot, isFilePathAllowedNow } from "../file-access.ts";
import { readModelsConfig, writeModelsConfig } from "../models-config-store.ts";
import { generateImages as coreGenerateImages, listImageModels as coreListImageModels, registerImageProvider as coreRegisterImageProvider } from "../image-generation.ts";
import { readLiveHandleSession } from "./core-live-session.ts";
import { readExternalColdHistory, isExternalCompositeId } from "../external-cold-read.ts";
import { normalizeRawMessages } from "../normalize.ts";
import { rebindHandle } from "../session/handle-store.ts";
import { isLaunching, listEntries, probeEndpoint } from "../agent-starter/registry.ts";
import { getWrapperStarter } from "../agent-starter/index.ts";
import { mergedRunningIds } from "../running-broadcast.ts";
import { getBridgeOwnedSessionIds } from "../session/bridge-running.ts";
import type { ExtCoreApi } from "./types.ts";

export { readLiveHandleSession };

export function makeExtCore(): ExtCoreApi {
  return {
    async listSessions(options?: { refresh?: boolean }) {
      return listAllSessions(options?.refresh ? { force: true } : {});
    },
    async getRunningSessionIds() {
      // The full host running set (rpc ∪ handle ∪ bridge), the same union /api/agent/running
      // serves. Fork/subagent runs are tracked as backend handles or through the TUI bridge
      // rather than as rpc wrappers, so an rpc-only answer let disk-mutation guards
      // (archive/move) treat a running session as idle and move its file mid-run.
      return mergedRunningIds();
    },
    async getAliveSessionIds() {
      return getAliveRpcSessionIds();
    },
    async getHostedAgentSessionIds() {
      // A detached agent process (agent-starter) outlives its pi-web handle: once the
      // idle handle is released, the registry file is the only trace that a process
      // still owns the session file. The registry is on disk and shared by every
      // instance, so archive/move guards can see a live agent they do not host.
      // Only a definitively dead endpoint counts as gone: a probe timeout must never
      // green-light moving a file under a live agent.
      const entries = listEntries();
      // Probing is parallel: a stale entry's socket connect may wait for the timeout.
      // A launch still in flight has no socket yet (ENOENT reads as dead): keep it, as
      // pruneDeadEntries does.
      const states = await Promise.all(entries.map(async (entry) => {
        if (isLaunching(entry)) return "alive" as const;
        return probeEndpoint(entry.socket).catch(() => "unknown" as const);
      }));
      const ids: string[] = [];
      for (let i = 0; i < entries.length; i++) {
        if (states[i] === "dead") continue;
        ids.push(entries[i].sessionId, ...(entries[i].aliases ?? []));
      }
      // Bridged TUI processes register in the shared bridge registry even while idle between
      // turns; watcher-based running state only covers mid-turn sessions, so the guard needs
      // the registry view (pid-liveness filtered) to see an open TUI session it does not host.
      ids.push(...getBridgeOwnedSessionIds());
      return ids;
    },
    async stopAliveSession(id, opts) {
      const verdict = await stopIdleRpcSession(id, opts);
      if (verdict !== "missing" || !opts?.force) return verdict;
      // Not an rpc handle of this process: a detached agent-starter wrapper may still own
      // the session from outside the rpc registry. An explicit (forced) archive/move may
      // release an idle one, exactly like an idle rpc handle; a running session is refused.
      const wrapper = await getWrapperStarter().catch(() => undefined);
      if (!wrapper || !wrapper.describe(id)) return verdict;
      if (mergedRunningIds().includes(id)) return "running";
      const stopped = await wrapper.kill(id).catch(() => false);
      return stopped ? "stopped" : "still-alive";
    },
    async getHomeDir() {
      return homedir();
    },
    async readSession(id) {
      let path = await resolveSessionPath(id);
      // Bridge-attached sessions (a live TUI/CLI owns the file) may not be in the session index yet;
      // resolve the file through the bridge registry the same way /api/sessions/[id] does.
      if (!path) path = await findBridgeSessionFileById(id).catch(() => null);
      if (path) {
        try {
          const entries = getSessionEntries(path);
          return buildSessionContext(entries);
        } catch {
          // File-form parse failed → continue with the live handle fallback
        }
      }
      // External-backend sessions (zcode/codex/…) have no pi session file — fall back to the
      // live handle's in-memory history (getMessages capability), adapted into the {messages,
      // entryIds} file form so consumers reading sessions in file form (ai-speek follow-read
      // etc.) consume them with zero changes.
      const live = await readLiveHandleSession(id);
      if (live) return live;
      // 3) External composite ids (cursor:…, zcode:…, …) with no live handle: the transcript lives
      // in the backend's own store and is served by the `*.externalHistory` extension service —
      // the same cold-read chain /api/sessions/[id] uses to render the page. Without this branch a
      // page-chat session of an external backend reads as an empty list (follow-read 0/0) even
      // though the UI shows the messages. entryIds mirror the DOM contract (ext-<index> over the
      // full append-only history, see lib/external-session-paging.ts).
      if (isExternalCompositeId(id)) {
        const nativeSid = id.slice(id.indexOf(":") + 1);
        const cold = await readExternalColdHistory([id, nativeSid]);
        if (cold && Array.isArray(cold.messages) && cold.messages.length) {
          const messages = normalizeRawMessages(cold.messages);
          return { messages, entryIds: messages.map((_, i) => `ext-${i}`) };
        }
      }
      return null;
    },
    async readModelsConfig() {
      return readModelsConfig();
    },
    async writeModelsConfig(data) {
      writeModelsConfig(data);
    },
    async listImageModels() {
      return coreListImageModels();
    },
    async generateImages(input) {
      return coreGenerateImages(input);
    },
    async registerImageProvider(name, config) {
      // Bound variant (see registry.serverContext) carries the extId; the bare
      // core is only reachable from code that is not an extension.
      return coreRegisterImageProvider("core", name, config);
    },
    rebindSessionBackend(oldId: string, newId: string, opts: { agent?: string } = {}): boolean {
      // A03/B4: once the real id is read back, attach an alias key to the handle (the old
      // placeholder key stays — draft rows and existing references keep working) and move the
      // durable placeholder onto `<family>:<real id>` (a stale anchor renders an empty session
      // on every cold open). If newId is already taken by another handle → reject.
      return rebindHandle(oldId, newId, opts);
    },
    fileAccess: {
      allowRoot(root) {
        allowFileRoot(root);
      },
      async isAllowed(p) {
        return isFilePathAllowedNow(p);
      },
    },
  };
}
