"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type {
  AppUpdateResponse,
  DesktopUpdateActionResponse,
  DesktopUpdateResponse,
  PiPluginUpdateResponse,
  PiRuntimeStatus,
  PiUpdateStatusResponse,
  PluginUpdateResult,
} from "@/lib/api-types";
import type { Translate } from "@/lib/i18n/types";
import { apiUrl } from "@/lib/base-path";
import { registerModalEscapeHandler } from "@/lib/modal-keyboard-nav";
import { getPiWebInstallGuideUrl } from "@/lib/app-update";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { getExtClientService, onExtClientServiceChange, reloadExtensions } from "./ExtSlots.tsx";
import { UpdateGuideDialog } from "./UpdateGuideDialog.tsx";
import { ChangelogLink } from "./ChangelogLink.tsx";

// Unified update center for the new-session page (design:
// the unified update-center plan). Three categories, each
// read from its own source and executed by its own mechanism:
//
//   1. pi-web         /api/app-update                     → aiti-updater (two-phase) / update guide
//   2. extensions     /api/extensions/aiti-extman/updates → extman update-all / install
//   3. pi + plugins   /api/pi-update                      → DefaultPackageManager (`pi update --extensions`)
//
// The pill is always rendered (decision D3): a count badge when something is
// available, a quiet "up to date" otherwise. Checks run once per page; the
// dialog re-checks with force=1 when it opens. No polling, no timers.

interface ExtUpdateEntry {
  id: string;
  pkg?: string | null;
  installed?: string | null;
  latest?: string | null;
  source?: string;
  state?: string;
  hasUpdate?: boolean;
  installable?: string | null;
}

interface ExtUpdatesPayload {
  ok?: boolean;
  error?: string;
  updates?: Record<string, ExtUpdateEntry>;
  stale?: boolean;
  checkedAt?: string;
}

export interface UpdateSummarySource {
  appUpdateAvailable: boolean;
  appLatestVersion?: string | null;
  extensions: number;
  plugins: number;
  /** The desktop app (launcher) has an update or a compat gate to clear. */
  desktopUpdateAvailable?: boolean;
  /** Any source failed: the count is a floor, the dialog explains. */
  partial: boolean;
}

export interface UpdateSummaryState extends UpdateSummarySource {
  count: number;
}

/** Pure count assembly (unit-tested; no fetching here). */
export function summarizeUpdateSources(source: UpdateSummarySource): UpdateSummaryState {
  return {
    ...source,
    count: (source.appUpdateAvailable ? 1 : 0) + (source.desktopUpdateAvailable ? 1 : 0) + Math.max(0, source.extensions) + Math.max(0, source.plugins),
  };
}

/** Pill copy + tooltip (pure so the states can be asserted without a browser). */
export function describeUpdatePill(state: UpdateSummaryState | null, t: Translate): {
  label: string;
  tooltip: string;
  active: boolean;
} {
  if (!state) return { label: t("updateCenter.checkingShort"), tooltip: t("updateCenter.checking"), active: false };
  if (state.count === 0) {
    return { label: t("updateCenter.upToDate"), tooltip: t("updateCenter.allUpToDate"), active: false };
  }
  return {
    label: `${t("updateCenter.button")} ${state.count}`,
    tooltip: t("updateCenter.summary", {
      web: state.appUpdateAvailable && state.appLatestVersion ? `v${state.appLatestVersion}` : "✓",
      extensions: state.extensions,
      plugins: state.plugins,
    }),
    active: true,
  };
}

async function readJson<T>(response: Response): Promise<T> {
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return await response.json() as T;
}

async function fetchAppUpdate(force = false): Promise<AppUpdateResponse> {
  return readJson<AppUpdateResponse>(await fetch(apiUrl(`/api/app-update${force ? "?force=1" : ""}`), { cache: "no-store" }));
}

interface ExtResult {
  entries: ExtUpdateEntry[];
  unavailable: boolean;
  error?: string;
}

async function fetchExtensionUpdates(force: boolean): Promise<ExtResult> {
  try {
    const response = await fetch(apiUrl(`/api/extensions/aiti-extman/updates${force ? "?force=1" : ""}`), { cache: "no-store" });
    if (response.status === 404 || response.status === 400) return { entries: [], unavailable: true };
    const body = await readJson<ExtUpdatesPayload>(response);
    if (body.error) return { entries: [], unavailable: false, error: body.error };
    return {
      entries: Object.values(body.updates ?? {}).filter((entry) => entry.hasUpdate),
      unavailable: false,
    };
  } catch (error) {
    return { entries: [], unavailable: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function fetchDesktopUpdate(force = false): Promise<DesktopUpdateResponse> {
  return readJson<DesktopUpdateResponse>(await fetch(apiUrl(`/api/desktop-update${force ? "?force=1" : ""}`), { cache: "no-store" }));
}

/** Whether the desktop row asks for action (an update, or a compat gate to clear). */
export function desktopUpdatePending(value: DesktopUpdateResponse | null): boolean {
  return Boolean(value?.supported && (value.updateAvailable || value.shell.updateAvailable
    || value.compat?.piWebMeetsDesktopMin === false || value.compat?.desktopMeetsPiWebMin === false));
}

/**
 * Runtime version cell: the arrow appears only when a newer version actually
 * exists. "v1.10.0 → v1.10.0" reads as a pending update and misleads users.
 */
export function runtimeVersions(runtime: PiRuntimeStatus, t: Translate): string | undefined {
  if (!runtime.currentVersion) return undefined;
  const current = `v${runtime.currentVersion}`;
  if (!runtime.updateAvailable) return current;
  return t("updateCenter.currentToLatest", {
    current,
    latest: runtime.latestVersion ? `v${runtime.latestVersion}` : "?",
  });
}

/** One line under the desktop row: the compat gate that orders the updates, or "up to date". */
export function desktopNote(value: DesktopUpdateResponse, t: Translate): string | undefined {
  if (value.compat?.piWebMeetsDesktopMin === false && value.compat.requiredPiWeb) {
    return t("updateCenter.desktopNeedsPiWeb", { version: value.compat.requiredPiWeb });
  }
  if (value.compat?.desktopMeetsPiWebMin === false && value.compat.requiredDesktop) {
    return t("updateCenter.piWebNeedsDesktop", { version: value.compat.requiredDesktop });
  }
  if (value.source === "unavailable" || value.source === "skipped") return t("updateCenter.desktopSourceUnavailable");
  if (!value.updateAvailable && !value.shell.updateAvailable) {
    // A null latest means the manifest has no entry for this channel (or no
    // shell version): that is unknown, not up to date.
    return value.latest === null ? t("updateCenter.versionUnknown") : t("updateCenter.upToDate");
  }
  return undefined;
}

async function fetchPiStatus(cwd: string, force: boolean): Promise<PiUpdateStatusResponse> {
  const query = `cwd=${encodeURIComponent(cwd)}${force ? "&force=1" : ""}`;
  return readJson<PiUpdateStatusResponse>(await fetch(apiUrl(`/api/pi-update?${query}`), { cache: "no-store" }));
}

// One check per page: every fresh composer mounts the header again, and the
// pill should not re-ask three sources on each remount of the new-session header.
let summaryCheck: Promise<UpdateSummaryState> | null = null;
let summaryValue: UpdateSummaryState | null = null;

async function checkUpdateSummary(cwd: string): Promise<UpdateSummaryState> {
  const [app, extensions, pi, desktop] = await Promise.allSettled([
    fetchAppUpdate(),
    fetchExtensionUpdates(false),
    fetchPiStatus(cwd, false),
    fetchDesktopUpdate(),
  ]);
  const appValue = app.status === "fulfilled" ? app.value : null;
  const extValue = extensions.status === "fulfilled" ? extensions.value : null;
  const piValue = pi.status === "fulfilled" ? pi.value : null;
  const desktopValue = desktop.status === "fulfilled" ? desktop.value : null;
  return summarizeUpdateSources({
    appUpdateAvailable: appValue?.updateAvailable === true,
    appLatestVersion: appValue?.latestVersion ?? null,
    desktopUpdateAvailable: desktopUpdatePending(desktopValue),
    extensions: extValue?.entries.length ?? 0,
    plugins: piValue?.plugins.updatable ?? 0,
    partial: app.status !== "fulfilled" || extensions.status !== "fulfilled" || pi.status !== "fulfilled"
      || Boolean(extValue?.error) || Boolean(piValue?.plugins.error),
  });
}

/** Shared, page-scoped initial check (the dialog asks again with force=1). */
export function requestUpdateSummary(cwd: string): Promise<UpdateSummaryState> {
  summaryCheck ??= checkUpdateSummary(cwd)
    .then((state) => {
      summaryValue = state;
      return state;
    })
    .catch(() => {
      summaryCheck = null;
      throw new Error("update summary failed");
    });
  return summaryCheck;
}

const buttonBase = {
  border: "none",
  background: "transparent",
  cursor: "pointer",
  color: "var(--text)",
  font: "inherit",
} as const;

/**
 * The always-on update entry in the new-session header. Owns the dialog.
 */
export function UpdateStatusPill({ cwd }: { cwd: string }) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const [state, setState] = useState<UpdateSummaryState | null>(() => summaryValue);
  const [open, setOpen] = useState(false);
  const [hover, setHover] = useState(false);
  // Stable identity: the dialog reports its refreshed counts from an effect,
  // and a new callback per render would loop that effect forever.
  const handleSummary = useCallback((next: UpdateSummaryState) => {
    summaryValue = next;
    setState(next);
  }, []);

  useEffect(() => {
    if (summaryValue) return;
    let cancelled = false;
    void requestUpdateSummary(cwd).then((next) => {
      if (!cancelled) setState(next);
    }).catch(() => {
      // Best-effort: the dialog retries with force, and a failed check must
      // never interrupt writing a new session.
    });
    return () => { cancelled = true; };
  }, [cwd]);

  const pill = describeUpdatePill(state, t);
  const accent = pill.active;
  // Phones: the icon (plus the count) alone — the label would collapse in the
  // cramped hero row, and the tooltip still names all three categories.
  const label = isMobile ? (accent && state ? String(state.count) : "") : pill.label;

  return (
    <>
      <button
        type="button"
        title={pill.tooltip}
        aria-label={pill.tooltip}
        onClick={() => setOpen(true)}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        style={{
          display: "inline-flex",
          alignItems: "center",
          alignSelf: "center",
          gap: 4,
          minHeight: 28,
          flexShrink: 0,
          padding: isMobile ? "0 6px" : "0 8px",
          border: "1px solid transparent",
          borderRadius: 999,
          background: hover || open ? "var(--bg-hover)" : "transparent",
          color: accent ? "var(--accent)" : "var(--text-muted)",
          fontSize: 12,
          fontWeight: 600,
          lineHeight: 1.2,
          whiteSpace: "nowrap",
          cursor: "pointer",
          transition: "background 0.12s",
        }}
      >
        {accent ? (
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 3v12" />
            <path d="m6 11 6 6 6-6" />
            <path d="M5 21h14" />
          </svg>
        ) : (
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m5 12 5 5L20 7" />
          </svg>
        )}
        {label && <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{label}</span>}
      </button>
      {!isMobile && <ChangelogLink compact />}
      {open && (
        <UpdateCenterDialog
          cwd={cwd}
          onClose={() => setOpen(false)}
          onSummary={handleSummary}
        />
      )}
    </>
  );
}

const SECTION_STYLE = {
  display: "flex",
  flexDirection: "column",
  gap: 6,
} as const;

const SECTION_TITLE_STYLE = {
  display: "flex",
  alignItems: "baseline",
  gap: 8,
  fontSize: 12,
  fontWeight: 700,
  color: "var(--text)",
} as const;

const META_STYLE = {
  fontSize: 11,
  color: "var(--text-muted)",
  lineHeight: 1.5,
} as const;

const ROW_STYLE = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  padding: "6px 8px",
  border: "1px solid var(--border)",
  borderRadius: 8,
  background: "var(--bg-panel)",
  minWidth: 0,
} as const;

const ACTION_STYLE = {
  marginLeft: "auto",
  flexShrink: 0,
  padding: "3px 10px",
  fontSize: 11,
  fontWeight: 600,
  borderRadius: 6,
  border: "1px solid var(--border)",
  background: "var(--bg)",
  color: "var(--accent)",
  cursor: "pointer",
  whiteSpace: "nowrap",
} as const;

export function UpdateSection({
  title,
  children,
  actions,
}: {
  title: string;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <section style={SECTION_STYLE}>
      <div style={SECTION_TITLE_STYLE}>
        <span>{title}</span>
        {actions && <span style={{ marginLeft: "auto" }}>{actions}</span>}
      </div>
      {children}
    </section>
  );
}

export function UpdateRow({
  name,
  versions,
  badges,
  note,
  result,
  actionLabel,
  onAction,
  busy,
  disabled,
  onRefresh,
  refreshing,
  refreshLabel,
}: {
  name: string;
  versions?: string;
  badges?: string[];
  note?: string;
  result?: { ok: boolean; text: string };
  actionLabel?: string;
  onAction?: () => void;
  busy?: boolean;
  disabled?: boolean;
  /** Row-level re-check (icon button right of the versions cell). */
  onRefresh?: () => void;
  refreshing?: boolean;
  refreshLabel?: string;
}) {
  return (
    <div style={ROW_STYLE}>
      <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0, flex: 1 }}>
        <div style={{ display: "flex", alignItems: "baseline", gap: 6, minWidth: 0 }}>
          <span style={{ fontSize: 12, fontWeight: 600, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{name}</span>
          {(badges ?? []).map((badge) => (
            <span key={badge} style={{ fontSize: 10, color: "var(--text-muted)", border: "1px solid var(--border)", borderRadius: 4, padding: "0 4px" }}>{badge}</span>
          ))}
          {versions && <span style={{ fontSize: 11, color: "var(--text-muted)", fontFamily: "var(--font-mono)", marginLeft: "auto", whiteSpace: "nowrap" }}>{versions}</span>}
        </div>
        {note && <span style={META_STYLE}>{note}</span>}
        {result && (
          <span style={{ fontSize: 11, color: result.ok ? "var(--accent)" : "var(--danger)" }}>{result.text}</span>
        )}
      </div>
      {onRefresh && (
        <button
          type="button"
          title={refreshLabel}
          aria-label={refreshLabel}
          onClick={onRefresh}
          disabled={disabled || refreshing}
          style={{
            ...buttonBase,
            color: "var(--text-muted)",
            display: "inline-flex",
            alignItems: "center",
            padding: 4,
            borderRadius: 6,
            flexShrink: 0,
            opacity: disabled || refreshing ? 0.55 : 1,
            cursor: disabled || refreshing ? "default" : "pointer",
          }}
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            className={refreshing ? "update-center-spin" : undefined}
          >
            <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
            <path d="M21 3v5h-5" />
            <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
            <path d="M8 16H3v5" />
          </svg>
        </button>
      )}
      {actionLabel && onAction && (
        <button type="button" style={{ ...ACTION_STYLE, opacity: disabled || busy ? 0.55 : 1, cursor: disabled || busy ? "default" : "pointer" }} onClick={onAction} disabled={disabled || busy}>
          {busy ? "…" : actionLabel}
        </button>
      )}
    </div>
  );
}

type SectionState<T> =
  | { status: "loading" }
  | { status: "ready"; data: T }
  | { status: "error"; error: string };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface DialogProps {
  cwd: string;
  onClose: () => void;
  onSummary?: (summary: UpdateSummaryState) => void;
}

export function UpdateCenterDialog({ cwd, onClose, onSummary }: DialogProps) {
  const { t, locale } = useI18n();
  const isMobile = useIsMobile();
  const [app, setApp] = useState<SectionState<AppUpdateResponse>>({ status: "loading" });
  const [ext, setExt] = useState<SectionState<ExtResult>>({ status: "loading" });
  const [pi, setPi] = useState<SectionState<PiUpdateStatusResponse>>({ status: "loading" });
  const [desktop, setDesktop] = useState<SectionState<DesktopUpdateResponse>>({ status: "loading" });
  const [busy, setBusy] = useState<string | null>(null);
  const summarySink = useRef(onSummary);
  summarySink.current = onSummary;
  const [progress, setProgress] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [guideOpen, setGuideOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    panelRef.current?.focus({ preventScroll: true });
  }, []);

  const loadAll = useCallback(async (forceDesktop = false) => {
    setApp({ status: "loading" });
    setExt({ status: "loading" });
    setPi({ status: "loading" });
    setDesktop({ status: "loading" });
    // Each source publishes as soon as it answers: the dialog opens while the
    // slow ones (registry metadata for every extension, the pi package scan)
    // are still running, and one slow source must not hide the fast rows.
    // force: opening the dialog is an explicit check — the app verdict sits in a
    // 12 h server-side cache, so "check again" must bypass it like the desktop
    // manifest already does.
    const app = fetchAppUpdate(true).then(
      (data) => setApp({ status: "ready", data }),
      (error) => setApp({ status: "error", error: errorText(error) }),
    );
    const ext = fetchExtensionUpdates(true).then(
      (data) => setExt({ status: "ready", data }),
      (error) => setExt({ status: "error", error: errorText(error) }),
    );
    const pi = fetchPiStatus(cwd, true).then(
      (data) => setPi({ status: "ready", data }),
      (error) => setPi({ status: "error", error: errorText(error) }),
    );
    const desktop = fetchDesktopUpdate(forceDesktop).then(
      (data) => setDesktop({ status: "ready", data }),
      (error) => setDesktop({ status: "error", error: errorText(error) }),
    );
    await Promise.all([app, ext, pi, desktop]);
  }, [cwd]);

  useEffect(() => {
    // Opening the dialog is an explicit check: refresh the desktop manifest and
    // the app's 12 h registry cache instead of showing a stale "up to date".
    void loadAll(true);
  }, [loadAll]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // A run owns the dialog: closing mid-reconcile would hide its results
      // while the installs continue server-side.
      if (event.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    const panel = panelRef.current;
    const unregister = panel ? registerModalEscapeHandler(panel, () => { if (!busy) onClose(); }) : () => {};
    return () => {
      unregister();
      window.removeEventListener("keydown", onKey);
    };
  }, [busy, onClose]);

  const extEntries = ext.status === "ready" ? ext.data.entries : [];
  const piPlugins = pi.status === "ready" ? pi.data.plugins.entries : [];
  const pluginUpdates = piPlugins.filter((entry) => entry.state === "update-available");
  const appAvailable = app.status === "ready" && app.data.updateAvailable;
  const total = (appAvailable ? 1 : 0) + extEntries.length + pluginUpdates.length;

  useEffect(() => {
    if (app.status === "loading" || ext.status === "loading" || pi.status === "loading" || desktop.status === "loading") return;
    summarySink.current?.(summarizeUpdateSources({
      appUpdateAvailable: appAvailable,
      appLatestVersion: app.status === "ready" ? app.data.latestVersion : null,
      desktopUpdateAvailable: desktop.status === "ready" && desktopUpdatePending(desktop.data),
      extensions: extEntries.length,
      plugins: pluginUpdates.length,
      partial: ext.status === "error" || pi.status === "error" || app.status === "error",
    }));
  }, [app, ext, pi, desktop, appAvailable, extEntries.length, pluginUpdates.length]);

  const setRowResult = (key: string, ok: boolean, text: string) => {
    setResults((current) => ({ ...current, [key]: { ok, text } }));
  };

  const launchUpdater = useCallback(async (): Promise<boolean> => {
    // Prefer launch-and-show: it is the ONE place that decides which address the
    // operator gets (it probes every candidate from the operator's own browser and
    // lists the reachable ones). Plain `launch` only starts the assistant, so the
    // click ends in the summary line and the operator never learns where it went.
    const show = getExtClientService<() => Promise<unknown>>("aiti-updater.launch-and-show");
    const plain = getExtClientService<() => Promise<unknown>>("aiti-updater.launch");
    const launcher = show ?? plain;
    if (!launcher) return false;
    try {
      await launcher();
      return true;
    } catch {
      return false;
    }
  }, []);

  const updatePlugins = useCallback(async (entries: PluginUpdateResult[]): Promise<boolean> => {
    if (!entries.length) return true;
    setBusy("plugins");
    setProgress(t("updateCenter.runningStep", { step: t("updateCenter.stepPlugins") }));
    try {
      const response = await readJson<PiPluginUpdateResponse>(await fetch(apiUrl("/api/pi-update"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "plugins",
          cwd,
          sources: entries.map((entry) => ({ source: entry.source, scope: entry.scope })),
        }),
      }));
      for (const outcome of response.updated) {
        setRowResult(`plugin:${outcome.source}`, outcome.ok,
          outcome.ok
            ? (outcome.to ? t("updateCenter.updatedTo", { version: outcome.to }) : t("updateCenter.done"))
            : t("updateCenter.updateFailed", { message: outcome.error ?? "?" }));
      }
      // A pi package can carry a piWeb half: reload the host so the extension
      // tier picks up the new code (server reload + client cache resync).
      await reloadExtensions().catch(() => undefined);
      // The route already re-checked after the run: adopt that verdict instead
      // of asking a second time.
      setPi((current) => current.status === "ready"
        ? { status: "ready", data: { ...current.data, plugins: response.plugins } }
        : current);
      return response.updated.every((outcome) => outcome.ok);
    } catch (error) {
      setRowResult("plugins", false, t("updateCenter.updateFailed", { message: errorText(error) }));
      return false;
    } finally {
      setBusy(null);
      setProgress(null);
    }
  }, [cwd, t]);

  // Desktop stage/apply: the launcher owns the download and the install shape;
  // this dialog only sends the fixed verb and shows what came back.
  const runDesktopUpdate = useCallback(async (action: "stage" | "apply"): Promise<boolean> => {
    setBusy(`desktop:${action}`);
    try {
      const response = await fetch(apiUrl("/api/desktop-update"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const body = await response.json().catch(() => ({})) as DesktopUpdateActionResponse;
      if (!response.ok || !body.ok) {
        setRowResult("desktop", false, action === "stage"
          ? t("updateCenter.desktopStageFailed", { message: body.error ?? `HTTP ${response.status}` })
          : t("updateCenter.desktopApplyFailed", { message: body.error ?? `HTTP ${response.status}` }));
        return false;
      }
      if (action === "stage") {
        setRowResult("desktop", true, t("updateCenter.desktopStaged", { version: body.staged?.version ?? "?" }));
        const refreshed = await fetchDesktopUpdate(true);
        setDesktop({ status: "ready", data: refreshed });
      } else {
        setRowResult("desktop", true, t("updateCenter.desktopApplied", { message: body.output || t("updateCenter.done") }));
      }
      return true;
    } catch (error) {
      setRowResult("desktop", false, action === "stage"
        ? t("updateCenter.desktopStageFailed", { message: errorText(error) })
        : t("updateCenter.desktopApplyFailed", { message: errorText(error) }));
      return false;
    } finally {
      setBusy(null);
    }
  }, [t]);

  const installExtension = useCallback(async (entry: ExtUpdateEntry): Promise<boolean> => {
    if (!entry.installable) return false;
    setBusy(`ext:${entry.id}`);
    try {
      const response = await fetch(apiUrl("/api/extensions/aiti-extman/ops"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "install", source: entry.installable }),
      });
      const body = await response.json().catch(() => ({})) as { error?: string; needsTrust?: boolean; id?: string };
      if (!response.ok || body.needsTrust || body.error) {
        setRowResult(`ext:${entry.id}`, false, body.needsTrust
          ? t("updateCenter.needsTrust")
          : t("updateCenter.updateFailed", { message: body.error ?? `HTTP ${response.status}` }));
        return false;
      }
      setRowResult(`ext:${entry.id}`, true, t("updateCenter.done"));
      // extman already reloaded the server in that request; only the client
      // caches need the resync.
      await reloadExtensions({ resyncOnly: true }).catch(() => undefined);
      const refreshed = await fetchExtensionUpdates(true);
      setExt({ status: "ready", data: refreshed });
      return true;
    } catch (error) {
      setRowResult(`ext:${entry.id}`, false, t("updateCenter.updateFailed", { message: errorText(error) }));
      return false;
    } finally {
      setBusy(null);
    }
  }, [t]);

  const updateAllExtensions = useCallback(async (): Promise<boolean> => {
    setBusy("extensions");
    setProgress(t("updateCenter.runningStep", { step: t("updateCenter.stepExtensions") }));
    try {
      const response = await fetch(apiUrl("/api/extensions/aiti-extman/update-all"), { method: "POST" });
      const body = await response.json().catch(() => ({})) as {
        error?: string;
        updated?: Array<{ id: string; ok: boolean; to?: string | null; error?: string }>;
      };
      if (!response.ok || body.error) {
        setRowResult("extensions", false, t("updateCenter.updateFailed", { message: body.error ?? `HTTP ${response.status}` }));
        return false;
      }
      const updated = body.updated ?? [];
      for (const entry of updated) {
        setRowResult(`ext:${entry.id}`, entry.ok, entry.ok
          ? t("updateCenter.done")
          : t("updateCenter.updateFailed", { message: entry.error ?? "?" }));
      }
      const failed = updated.filter((entry) => !entry.ok).length;
      setRowResult("extensions", failed === 0 && updated.every((entry) => entry.ok),
        failed ? t("updateCenter.partialFailure", { ok: updated.length - failed, failed }) : t("updateCenter.done"));
      await reloadExtensions({ resyncOnly: true }).catch(() => undefined);
      const refreshed = await fetchExtensionUpdates(true);
      setExt({ status: "ready", data: refreshed });
      return failed === 0;
    } catch (error) {
      setRowResult("extensions", false, t("updateCenter.updateFailed", { message: errorText(error) }));
      return false;
    } finally {
      setBusy(null);
      setProgress(null);
    }
  }, [t]);

  const updateApp = useCallback(async () => {
    // The extension launcher owns the upgrade and it knows the real install form
    // (systemd unit / docker / supervisor / bare process), so it goes first on
    // every install mode. `install.supported` only says whether the HOST may
    // stop and restart itself; gating the extension on it silently downgraded
    // docker/packaged installs to a static guide even though the launcher can
    // drive them (it is the same launcher the service card uses). The guide is
    // the fallback for hosts where no updater extension is installed.
    // Busy feedback matters here: the launch waits for the assistant to publish
    // its lock (up to the updater's launchTimeoutMs, 90 s by default), and this
    // dialog has no other sign of life — without it the button looks dead.
    setBusy("app");
    setProgress(t("updateCenter.launchingUpdater"));
    try {
      if (await launchUpdater()) {
        onClose();
        return;
      }
      setGuideOpen(true);
    } finally {
      setBusy(null);
      setProgress(null);
    }
  }, [launchUpdater, onClose, t]);

  const updateAll = useCallback(async () => {
    setResults({});
    if (pluginUpdates.length) {
      const ok = await updatePlugins(pluginUpdates);
      if (!ok) {
        setProgress(t("updateCenter.partialFailure", { ok: 0, failed: pluginUpdates.length }));
        return;
      }
    }
    if (extEntries.length) {
      const ok = await updateAllExtensions();
      if (!ok) return;
    }
    if (appAvailable) {
      setProgress(t("updateCenter.appHandoff"));
      await updateApp();
      return;
    }
    setProgress(t("updateCenter.done"));
  }, [appAvailable, extEntries.length, pluginUpdates, updateAllExtensions, updateApp, updatePlugins, t]);

  const refresh = useCallback(() => {
    setResults({});
    setProgress(null);
    void loadAll(true);
  }, [loadAll]);

  const [appRefreshing, setAppRefreshing] = useState(false);
  // Row-level re-check: bypasses the app's 12 h registry cache (server force=1)
  // and updates the row in place — no full-dialog reload, no row flicker.
  const refreshApp = useCallback(async () => {
    setAppRefreshing(true);
    try {
      const data = await fetchAppUpdate(true);
      setApp({ status: "ready", data });
    } catch (error) {
      setApp({ status: "error", error: errorText(error) });
    } finally {
      setAppRefreshing(false);
    }
  }, []);

  const busyAny = busy !== null;
  // Reactive presence of the updater extension: it can start the upgrade on any
  // install form, so its availability (not install.supported) decides whether the
  // app row offers a real action or points at the manual guide.
  const updaterAvailable = useSyncExternalStore(
    (onChange) => onExtClientServiceChange((key) => { if (key === "aiti-updater.launch" || key === "aiti-updater.launch-and-show") onChange(); }),
    () => Boolean(getExtClientService("aiti-updater.launch-and-show") ?? getExtClientService("aiti-updater.launch")),
    () => false,
  );

  // Portal: the composer/hero tree sits inside panes that clip and transform
  // their subtree, which would crop a fixed overlay to the chat column.
  if (typeof document === "undefined") return null;
  return createPortal(
    <div
      style={{
        position: "fixed",
        inset: 0,
        // Above the sidebar (z-index 200) and the composer overlays; below the
        // confirm dialogs (1200).
        zIndex: 1000,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "rgba(0,0,0,0.45)",
        padding: isMobile ? 8 : 24,
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("updateCenter.title")}
        tabIndex={-1}
        // Float contract: aiti-float takes over drag / resize / position persistence;
        // "1" on data-ext-float-full = fullscreen on small screens. The header below is
        // the drag handle (first child), its buttons are exempt from dragging.
        data-ext-float="1"
        data-ext-float-key="host:update-center"
        data-ext-float-full="1"
        data-ext-float-min-w="360"
        data-ext-float-min-h="240"
        // Height follows the content (sections load asynchronously and grow after
        // the first paint); a fixed height captured while they were loading left a
        // permanent scrollbar that hid the desktop section below the fold.
        data-ext-float-autoh="1"
        style={{
          background: "var(--bg)",
          border: "1px solid var(--border)",
          borderRadius: 12,
          boxShadow: "0 12px 40px rgba(0,0,0,0.3)",
          width: isMobile ? "100%" : 560,
          maxWidth: "100%",
          maxHeight: "90vh",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
      >
        <div data-ext-float-drag="1" style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 14px", borderBottom: "1px solid var(--border)" }}>
          <span style={{ fontWeight: 600, fontSize: 14 }}>{t("updateCenter.title")}</span>
          <button
            type="button"
            onClick={refresh}
            disabled={busyAny}
            style={{ ...buttonBase, marginLeft: "auto", fontSize: 11, color: "var(--text-muted)", padding: "2px 6px", borderRadius: 5 }}
          >
            {t("updateCenter.checkAgain")}
          </button>
          <button type="button" onClick={onClose} aria-label={t("updateCenter.close")} style={{ ...buttonBase, color: "var(--text-muted)", fontSize: 16, padding: "0 4px" }}>
            ✕
          </button>
        </div>

        <div style={{ padding: 14, display: "flex", flexDirection: "column", gap: 14, overflow: "auto", flex: 1, minHeight: 0 }}>
          {busyAny && (
            <div style={{ ...META_STYLE, color: "var(--accent)" }} aria-live="polite">
              {progress ?? t("updateCenter.checking")}
            </div>
          )}

          {/* 1 — pi-web */}
          <UpdateSection title={t("updateCenter.appSection")}>
            {app.status === "loading" && <span style={META_STYLE}>{t("updateCenter.checking")}</span>}
            {app.status === "error" && <span style={{ ...META_STYLE, color: "var(--danger)" }}>{t("updateCenter.checkFailed", { message: app.error })}</span>}
            {app.status === "ready" && (
              <UpdateRow
                name="Pi Web"
                versions={`v${app.data.currentVersion}${app.data.updateAvailable ? ` → v${app.data.latestVersion}` : ""}`}
                badges={[app.data.install?.mode ?? "other"]}
                note={app.data.updateAvailable ? undefined : t("updateCenter.upToDate")}
                result={results.app}
                actionLabel={app.data.updateAvailable ? (updaterAvailable ? t("updateCenter.installAndRestart") : t("updateCenter.updateGuide")) : undefined}
                onAction={app.data.updateAvailable ? () => void updateApp() : undefined}
                disabled={busyAny}
                onRefresh={() => void refreshApp()}
                refreshing={appRefreshing}
                refreshLabel={t("updateCenter.checkAgain")}
              />
            )}
          </UpdateSection>

          {/* 2 — extensions */}
          <UpdateSection
            title={t("updateCenter.extSection", { count: extEntries.length })}
            actions={extEntries.length > 0 ? (
              <button
                type="button"
                onClick={() => void updateAllExtensions()}
                disabled={busyAny}
                style={{ ...ACTION_STYLE, opacity: busyAny ? 0.55 : 1 }}
              >
                {busy === "extensions" ? "…" : t("updateCenter.updateAllSection")}
              </button>
            ) : undefined}
          >
            {ext.status === "loading" && <span style={META_STYLE}>{t("updateCenter.checking")}</span>}
            {ext.status === "error" && <span style={{ ...META_STYLE, color: "var(--danger)" }}>{t("updateCenter.checkFailed", { message: ext.error })}</span>}
            {ext.status === "ready" && ext.data.unavailable && (
              <div style={{ ...META_STYLE, display: "flex", alignItems: "center", gap: 8 }}>
                <span>{t("updateCenter.extensionsUnavailable")}</span>
                {getExtClientService<(query?: string) => void>("aiti-extman.open") && (
                  <button
                    type="button"
                    style={ACTION_STYLE}
                    onClick={() => getExtClientService<(query?: string) => void>("aiti-extman.open")?.()}
                  >
                    {t("updateCenter.openExtman")}
                  </button>
                )}
              </div>
            )}
            {ext.status === "ready" && ext.data.error && <span style={{ ...META_STYLE, color: "var(--danger)" }}>{t("updateCenter.checkFailed", { message: ext.data.error })}</span>}
            {ext.status === "ready" && !ext.data.unavailable && extEntries.length === 0 && (
              <span style={META_STYLE}>{t("updateCenter.noExtensionUpdates")}</span>
            )}
            {ext.status === "ready" && extEntries.map((entry) => (
              <UpdateRow
                key={entry.id}
                name={entry.id}
                badges={entry.source ? [entry.source] : undefined}
                versions={entry.installed || entry.latest ? t("updateCenter.currentToLatest", { current: entry.installed ?? "?", latest: entry.latest ?? "?" }) : undefined}
                result={results[`ext:${entry.id}`]}
                actionLabel={entry.installable ? t("updateCenter.update") : undefined}
                onAction={entry.installable ? () => void installExtension(entry) : undefined}
                busy={busy === `ext:${entry.id}`}
                disabled={!entry.installable || busyAny}
              />
            ))}
            {results.extensions && (
              <span style={{ ...META_STYLE, color: results.extensions.ok ? "var(--accent)" : "var(--danger)" }}>{results.extensions.text}</span>
            )}
          </UpdateSection>

          {/* 3 — pi runtime + plugins */}
          <UpdateSection
            title={t("updateCenter.piSection", { count: pluginUpdates.length })}
            actions={pluginUpdates.length > 0 ? (
              <button
                type="button"
                onClick={() => void updatePlugins(pluginUpdates)}
                disabled={busyAny}
                style={{ ...ACTION_STYLE, opacity: busyAny ? 0.55 : 1 }}
              >
                {busy === "plugins" ? "…" : t("updateCenter.updateAllSection")}
              </button>
            ) : undefined}
          >
            {pi.status === "loading" && <span style={META_STYLE}>{t("updateCenter.checking")}</span>}
            {pi.status === "error" && <span style={{ ...META_STYLE, color: "var(--danger)" }}>{t("updateCenter.checkFailed", { message: pi.error })}</span>}
            {pi.status === "ready" && (
              <>
                <UpdateRow
                  name={t("updateCenter.piRuntime")}
                  versions={runtimeVersions(pi.data.runtime, t)}
                  badges={[pi.data.runtime.source]}
                  note={
                    pi.data.runtime.error
                      ? t("updateCenter.checkFailed", { message: pi.data.runtime.error })
                      : pi.data.runtime.source === "path"
                        ? t("updateCenter.piRuntimePath")
                        : pi.data.runtime.latestOutsideSupported && pi.data.runtime.latestVersion
                          ? t("updateCenter.piRuntimeUpstream", { version: pi.data.runtime.latestVersion })
                          : t("updateCenter.piRuntimeFollowApp")
                  }
                  actionLabel={pi.data.runtime.updateAvailable ? t("updateCenter.updateGuide") : undefined}
                  onAction={pi.data.runtime.updateAvailable ? () => window.open(getPiWebInstallGuideUrl(locale), "_blank", "noopener") : undefined}
                  disabled={busyAny}
                />
                {pi.data.plugins.error && <span style={{ ...META_STYLE, color: "var(--danger)" }}>{t("updateCenter.checkFailed", { message: pi.data.plugins.error })}</span>}
                {pi.data.plugins.updatable === 0 && !pi.data.plugins.error && (
                  <span style={META_STYLE}>
                    {t("updateCenter.noPluginUpdates")} · {t("updateCenter.pluginsTotal", { count: pi.data.plugins.total })}
                  </span>
                )}
                {pluginUpdates.map((entry) => (
                  <UpdateRow
                    key={`${entry.scope}:${entry.source}`}
                    name={entry.displayName}
                    badges={[entry.scope === "project" ? t("updateCenter.scopeProject") : t("updateCenter.scopeGlobal")]}
                    versions={entry.currentVersion || entry.latestVersion
                      ? t("updateCenter.currentToLatest", { current: entry.currentVersion ?? "?", latest: entry.latestVersion ?? "?" })
                      : undefined}
                    result={results[`plugin:${entry.source}`]}
                    actionLabel={t("updateCenter.update")}
                    onAction={() => void updatePlugins([entry])}
                    busy={busy === "plugins"}
                    disabled={busyAny}
                  />
                ))}
              </>
            )}
          </UpdateSection>

          {/* 4 — desktop app (only when the server was started by the pi-web-desktop launcher) */}
          {desktop.status === "ready" && desktop.data.supported && (
            <UpdateSection title={t("updateCenter.desktopSection")}>
              <UpdateRow
                name={t("updateCenter.desktopLauncher")}
                versions={`${desktop.data.current ? `v${desktop.data.current}` : "—"}${desktop.data.updateAvailable && desktop.data.latest ? ` → v${desktop.data.latest}` : ""}`}
                badges={[desktop.data.installMode ?? "unknown", desktop.data.channel]}
                note={desktop.data.staged
                  ? t("updateCenter.desktopStaged", { version: desktop.data.staged.version })
                  : desktopNote(desktop.data, t)}
                result={results.desktop}
                busy={busy === "desktop:stage" || busy === "desktop:apply"}
                actionLabel={desktop.data.actions.includes("apply")
                  ? t("updateCenter.desktopApply")
                  : desktop.data.actions.includes("stage")
                    ? t("updateCenter.desktopStage")
                    : desktop.data.actions.includes("guide") && desktop.data.notesUrl
                      ? t("updateCenter.updateGuide")
                      : undefined}
                onAction={desktop.data.actions.includes("apply")
                  ? () => void runDesktopUpdate("apply")
                  : desktop.data.actions.includes("stage")
                    ? () => void runDesktopUpdate("stage")
                    : desktop.data.notesUrl
                      ? () => window.open(desktop.data.notesUrl ?? "", "_blank", "noopener")
                      : undefined}
                disabled={busyAny}
              />
              <UpdateRow
                name={t("updateCenter.desktopShell")}
                versions={`${desktop.data.shell.current ?? "—"}${desktop.data.shell.updateAvailable && desktop.data.shell.latest ? ` → ${desktop.data.shell.latest}` : ""}`}
                badges={[]}
                note={desktop.data.shell.latest === null && desktop.data.source === "manifest" ? t("updateCenter.versionUnknown") : undefined}
                disabled={busyAny}
              />
            </UpdateSection>
          )}
          {desktop.status === "error" && (
            <UpdateSection title={t("updateCenter.desktopSection")}>
              <span style={{ ...META_STYLE, color: "var(--danger)" }}>{t("updateCenter.checkFailed", { message: desktop.error })}</span>
            </UpdateSection>
          )}

          {progress && !busyAny && <span style={{ ...META_STYLE, color: "var(--accent)" }}>{progress}</span>}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 14px", borderTop: "1px solid var(--border)" }}>
          <button
            type="button"
            onClick={() => void updateAll()}
            disabled={busyAny || total === 0}
            style={{
              padding: "5px 14px",
              fontSize: 12,
              fontWeight: 600,
              borderRadius: 6,
              border: "1px solid var(--accent)",
              background: total > 0 ? "var(--accent)" : "transparent",
              color: total > 0 ? "var(--bg)" : "var(--text-muted)",
              cursor: busyAny || total === 0 ? "default" : "pointer",
              opacity: busyAny || total === 0 ? 0.6 : 1,
            }}
          >
            {t("updateCenter.updateAll", { count: total })}
          </button>
          <ChangelogLink />
          <button
            type="button"
            onClick={onClose}
            style={{ ...buttonBase, marginLeft: "auto", padding: "5px 14px", fontSize: 12, borderRadius: 6, border: "1px solid var(--border)", color: "var(--text-muted)" }}
          >
            {t("updateCenter.close")}
          </button>
        </div>
      </div>

      {guideOpen && app.status === "ready" && (
        <UpdateGuideDialog update={app.data} onClose={() => setGuideOpen(false)} />
      )}
    </div>,
    document.body,
  );
}
