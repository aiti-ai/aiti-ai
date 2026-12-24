/**
 * Access to the host's `pi-web.newSessionDraft` service (the parked fresh-composer draft).
 * The service is optional: an older host or a disabled draft-keeper leaves the pad in a
 * local-only mode, so every consumer must degrade instead of throwing.
 */
import { useEffect, useState } from "react";
import { extSvc, onExtServiceChange } from "./host-shim";
import type { ChatOptions, DraftSnapshot, HostDraftService, WorkspaceOption } from "./types";

export const HOST_DRAFT_SERVICE = "pi-web.newSessionDraft";

export function hostDraft(): HostDraftService | undefined {
  return extSvc<HostDraftService>(HOST_DRAFT_SERVICE);
}

/** Live options of the chat on screen (model/reasoning/permission/agent/tools). */
export function useChatOptions(): ChatOptions | null {
  const [options, setOptions] = useState<ChatOptions | null>(() => hostDraft()?.getOptions?.() ?? null);
  useEffect(() => {
    const service = hostDraft();
    if (!service?.subscribeOptions) return;
    const update = () => setOptions(service.getOptions?.() ?? null);
    update();
    return service.subscribeOptions(update);
  }, []);
  return options;
}

/** Reactive snapshot of the host draft (null when the pad is closed / no draft). */
export function useHostDraft(): DraftSnapshot | null {
  const [snapshot, setSnapshot] = useState<DraftSnapshot | null>(() => hostDraft()?.get() ?? null);
  useEffect(() => {
    let unsubscribe: (() => void) | undefined;
    let offService: (() => void) | undefined;
    const bind = (): boolean => {
      const service = hostDraft();
      if (!service) return false;
      unsubscribe = service.subscribe(setSnapshot);
      return true;
    };
    if (!bind()) {
      // The host registers its service in an effect after mount; wait for the "up" event.
      offService = onExtServiceChange((key, phase) => {
        if (key !== HOST_DRAFT_SERVICE || phase !== "up") return;
        offService?.();
        offService = undefined;
        bind();
      });
    }
    return () => { unsubscribe?.(); offService?.(); };
  }, []);
  return snapshot;
}

/** Workspace candidates of the draft pad's top dropdown (host welcome-page list). */
export function useWorkspaceOptions(): WorkspaceOption[] {
  const [options, setOptions] = useState<WorkspaceOption[]>(() => hostDraft()?.getWorkspaces?.() ?? []);
  useEffect(() => {
    const service = hostDraft();
    if (!service?.subscribeWorkspaces) return;
    const update = () => setOptions(service.getWorkspaces?.() ?? []);
    update();
    return service.subscribeWorkspaces(update);
  }, []);
  return options;
}
