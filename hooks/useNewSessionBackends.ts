"use client";

/**
 * New-session backend catalog + detach support (shared by the welcome page and
 * the session-draft options bar).
 *
 * Owns the one /api/session-backends read, the rescan round trip and its
 * transient note, the per-provider CLI version checks fired when the dropdown
 * opens, and the agent-manager opening helper. Both surfaces render the same
 * BackendSelector from this data.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { apiUrl } from "@/lib/base-path";
import { dedupeFetch } from "@/lib/dedupe-fetch";
import { useI18n } from "@/hooks/useI18n";
import { ensureExtMaterialized, getExtClientService } from "@/components/ExtSlots.tsx";
import type { BackendCliCheck, BackendOption } from "@/components/BackendSelector.tsx";

export interface NewSessionDetachSupport {
  available: boolean;
  runner?: string;
  reason?: string;
}

interface SessionBackendsResponse {
  providers?: Array<BackendOption & { detachable?: boolean }>;
  rescanable?: boolean;
  detach?: NewSessionDetachSupport | null;
}

export interface UseNewSessionBackendsOptions {
  enabled: boolean;
  /** Fired whenever a providers list lands (initial load and rescan) — the caller
   *  drops a remembered backend that no longer exists / is unavailable. */
  onProvidersLoaded?: (providers: BackendOption[]) => void;
}

/** Provider rows carry an optional `detachable` opt-in from the backend registry. */
export type NewSessionBackendOption = BackendOption & { detachable?: boolean };

export function useNewSessionBackends({ enabled, onProvidersLoaded }: UseNewSessionBackendsOptions) {
  const { t } = useI18n();
  const onProvidersLoadedRef = useRef(onProvidersLoaded);
  onProvidersLoadedRef.current = onProvidersLoaded;

  const [backendOptions, setBackendOptions] = useState<NewSessionBackendOption[]>([]);
  const [detachSupport, setDetachSupport] = useState<NewSessionDetachSupport | null>(null);
  const [backendRescanable, setBackendRescanable] = useState(false);
  const [backendsRescanning, setBackendsRescanning] = useState(false);
  const [backendRescanNote, setBackendRescanNote] = useState<string | null>(null);
  const [backendCliChecks, setBackendCliChecks] = useState<Record<string, BackendCliCheck>>({});
  const backendCliCheckInflight = useRef(false);
  const backendRescanNoteTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const backendUnavailableRef = useRef<Set<string>>(new Set());

  // Discover available backends (extension-registered backends appear
  // automatically; the selector does not render when there are none).
  useEffect(() => {
    if (!enabled || backendOptions.length > 0) return;
    let cancelled = false;
    // dedupeFetch: StrictMode double effect / remounts share one request (the backend list is stable; 2.5s micro-cache).
    dedupeFetch(apiUrl("/api/session-backends"))
      .then((r) => (r.ok ? r.json() : { providers: [] }))
      .then((d: SessionBackendsResponse) => {
        if (cancelled) return;
        const providers = d.providers ?? [];
        setBackendOptions(providers);
        setDetachSupport(d.detach ?? null);
        setBackendRescanable(Boolean(d.rescanable));
        backendUnavailableRef.current = new Set(providers.filter((p) => p.available === false).map((p) => p.type));
        onProvidersLoadedRef.current?.(providers);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [enabled, backendOptions.length]);

  useEffect(() => () => {
    if (backendRescanNoteTimer.current) clearTimeout(backendRescanNoteTimer.current);
  }, []);

  // Rescan backend registrations (POST /api/session-backends/rescan): re-runs
  // every extension's probe+register pass so CLIs installed after the host
  // booted appear without a restart. Updates the dropdown in place and shows a
  // transient note with the outcome next to it.
  const rescanBackends = useCallback(async () => {
    if (backendsRescanning) return;
    setBackendsRescanning(true);
    try {
      const r = await fetch(apiUrl("/api/session-backends/rescan"), { method: "POST" });
      const d = await r.json().catch(() => null) as
        | { ok?: boolean; providers?: NewSessionBackendOption[]; detach?: NewSessionDetachSupport | null }
        | null;
      if (d?.ok) {
        const providers = d.providers ?? [];
        setBackendOptions(providers);
        setDetachSupport(d.detach ?? null);
        setBackendRescanable(true);
        onProvidersLoadedRef.current?.(providers);
        // Outcome note: newly picked-up entries first (was unavailable, now ready),
        // then the still-missing ones with their install hint (full text on hover).
        const nowMissing = providers.filter((p) => p.available === false);
        const missingTypes = new Set(nowMissing.map((p) => p.type));
        const pickedUp = [...backendUnavailableRef.current].filter((type) => !missingTypes.has(type))
          .map((type) => providers.find((p) => p.type === type)?.label ?? type);
        backendUnavailableRef.current = missingTypes;
        const missText = nowMissing.map((p) => `${p.label}${p.installHint ? ` (${p.installHint})` : ""}`).join(", ");
        const note = pickedUp.length > 0
          ? nowMissing.length > 0
            ? t("chat.rescanNowAvailableMissing", { names: pickedUp.join(", "), count: nowMissing.length })
            : t("chat.rescanNowAvailable", { names: pickedUp.join(", ") })
          : nowMissing.length > 0
            ? t("chat.rescanMissing", { count: nowMissing.length, details: missText })
            : t("chat.rescanAllReady");
        if (backendRescanNoteTimer.current) clearTimeout(backendRescanNoteTimer.current);
        setBackendRescanNote(note);
        // Install hints need reading time: keep the note longer when something is missing.
        backendRescanNoteTimer.current = setTimeout(() => setBackendRescanNote(null), nowMissing.length ? 15000 : 8000);
      } else {
        if (backendRescanNoteTimer.current) clearTimeout(backendRescanNoteTimer.current);
        setBackendRescanNote(t("chat.rescanFailed"));
        backendRescanNoteTimer.current = setTimeout(() => setBackendRescanNote(null), 8000);
      }
    } catch {
      // network failure: keep the current list, note the failure transiently
      if (backendRescanNoteTimer.current) clearTimeout(backendRescanNoteTimer.current);
      setBackendRescanNote(t("chat.rescanFailed"));
      backendRescanNoteTimer.current = setTimeout(() => setBackendRescanNote(null), 8000);
    } finally {
      setBackendsRescanning(false);
    }
  }, [backendsRescanning, t]);

  // Version/update snapshot for the Backend dropdown: fired when the dropdown is
  // opened (pointer/focus), never on page load. Server-side TTL makes it a no-op
  // when nothing changed; failures are silent (the dropdown still works).
  const checkBackendClis = useCallback(() => {
    if (backendCliCheckInflight.current) return;
    backendCliCheckInflight.current = true;
    fetch(apiUrl("/api/agent-cli/check"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      cache: "no-store",
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { clis?: Array<{ providerTypes?: string[]; installedVersion?: string | null; latestVersion?: string | null; behind?: boolean; state?: string }> } | null) => {
        if (!d?.clis) return;
        const next: Record<string, BackendCliCheck> = {};
        for (const cli of d.clis) {
          for (const type of cli.providerTypes ?? []) next[type] = cli;
        }
        setBackendCliChecks(next);
      })
      .catch(() => {})
      .finally(() => { backendCliCheckInflight.current = false; });
  }, []);

  // The manager's client is lazy: materialize it, then use the service it registers
  // (a plain click on the dropdown entry is an interaction moment).
  const openAgentManager = useCallback((opts?: { view?: string; providerType?: string; update?: boolean }) => {
    void ensureExtMaterialized("aiti-agent-manager")
      .then(() => getExtClientService<(options?: { view?: string; providerType?: string; update?: boolean }) => void>("aiti-agent-manager.open")?.(opts ?? { view: "backends" }))
      .catch(() => {});
  }, []);

  return {
    backendOptions,
    setBackendOptions,
    detachSupport,
    setDetachSupport,
    backendRescanable,
    setBackendRescanable,
    backendsRescanning,
    setBackendsRescanning,
    backendRescanNote,
    setBackendRescanNote,
    backendCliChecks,
    setBackendCliChecks,
    rescanBackends,
    checkBackendClis,
    openAgentManager,
  };
}
