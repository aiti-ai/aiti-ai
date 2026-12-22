import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ensureReadability, agentMeta, agentShort } from "./agent-meta";
import { fetchBackendUsage, localizeText, type AgentCliSnapshot, type AgentDirectoryInfo, type BackendUsage, type HostingController, type HostingInfo, type HostingMode, type HostingModeOption } from "./hosting-client";
import { apiUrl, ensureMaterialized, getLocale, onExtSvcChange, openFolder, showToast, t, extSvc } from "./host-shim";
import { dirKindLabel, fmtBytes, fmtDuration, lastSegment, panelMaxHeight, startClock } from "./badge-format";

function tOr(key: string, fallback: string): string {
  const value = t(key);
  return !value || value === key ? fallback : value;
}

function modeLabel(mode: HostingMode | "external" | "tui-bridge" | null): string {
  if (!mode) return t("badge.mode.cold");
  return tOr(`badge.mode.${mode}`, mode);
}

/** Tooltip for the PID row: which process the number identifies (+ the wrapper shim pid in detached mode). */
function pidHint(info: HostingInfo): string {
  const scope = info.mode === "in-process"
    ? tOr("badge.pid.host", "pi-web host process")
    : info.mode === "tui-bridge"
      ? tOr("badge.pid.tui", "TUI connector process")
      : tOr("badge.pid.agent", "agent process");
  const wrapper = info.wrapperPid
    ? ` · ${tOr("badge.pid.wrapper", "wrapper {pid}").replace("{pid}", String(info.wrapperPid))}`
    : "";
  return `${scope}${wrapper}`;
}

/** Clickable PID: opens the proc-tree extension's detail drawer for the process
 * (cross-extension client service; rendered as plain text when it is absent).
 * aiti-proc-tree is lazily loaded: on first render the service is usually not
 * registered yet, so we pull its bundle (ensureMaterialized) and re-render as
 * soon as the service comes up. */
function PidValue(props: { pid: number; hint: string }) {
  const [openProcDetails, setOpenProcDetails] = useState<((pid: number) => void) | undefined>(() => extSvc<(pid: number) => void>("aiti-proc-tree.openPid"));
  useEffect(() => {
    if (openProcDetails) return;
    ensureMaterialized("aiti-proc-tree");
    // Re-render when the lazy provider registers (host service-change events;
    // hosts without them keep the plain-text PID — fail-honest, no polling).
    const off = onExtSvcChange((key, phase) => {
      if (key === "aiti-proc-tree.openPid") setOpenProcDetails(phase === "up" ? extSvc<(pid: number) => void>(key) : undefined);
    });
    return () => { off?.(); };
  }, [openProcDetails]);
  if (!openProcDetails) return <>{props.pid}</>;
  return (
    <button
      type="button"
      data-agent-badge-pid="1"
      title={`${tOr("badge.pid.open", "Open process details")} — ${props.hint}`}
      onClick={() => {
        try { openProcDetails(props.pid); } catch { /* panel may have just unloaded */ }
      }}
      style={{
        background: "none",
        border: "none",
        padding: 0,
        margin: 0,
        color: "var(--accent, #4c8bf5)",
        cursor: "pointer",
        font: "inherit",
        letterSpacing: "inherit",
        textDecoration: "underline dotted",
        textUnderlineOffset: 2,
      }}
    >
      {props.pid}
    </button>
  );
}

/** PID row with the process's start time, uptime and RSS appended inline;
 * full details live in the row tooltip. Uptime ticks locally (no network). */
function PidRow(props: {
  info: HostingInfo;
  controller: HostingController;
  onResult: (ok: boolean, message: string) => void;
}) {
  const { info, controller } = props;
  const processInfo = info.processInfo;
  const startedAt = processInfo?.startedAt;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === undefined) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [startedAt]);
  const uptime = startedAt === undefined ? "" : fmtDuration(now - startedAt);
  const title = [
    pidHint(info),
    startedAt === undefined ? "" : tOr("badge.pid.started", "Started {time}").replace("{time}", new Date(startedAt).toLocaleString()),
    startedAt === undefined ? "" : tOr("badge.pid.uptime", "Uptime {duration}").replace("{duration}", uptime),
    processInfo?.rssBytes ? tOr("badge.pid.rss", "Memory {size}").replace("{size}", fmtBytes(processInfo.rssBytes)) : "",
  ].filter(Boolean).join("\n");
  return (
    <Row
      label={t("badge.field.pid")}
      value={(
        <>
          <PidValue pid={info.pid as number} hint={pidHint(info)} />
          {startedAt === undefined ? "" : ` · ${tOr("badge.pid.since", "since {time}").replace("{time}", startClock(startedAt))}`}
          {startedAt === undefined ? "" : ` · ${uptime}`}
          {processInfo?.rssBytes ? ` · ${fmtBytes(processInfo.rssBytes)}` : ""}
        </>
      )}
      mono
      title={title}
      action={info.alive ? (
        <StopProcessButton
          info={info}
          controller={controller}
          onResult={props.onResult}
        />
      ) : undefined}
    />
  );
}

/** Last path segment only; the type and full path stay in the tooltip. */
function DirectoryChip(props: { dir: AgentDirectoryInfo; onOpened: () => void }) {
  const name = lastSegment(props.dir.path);
  const title = `${dirKindLabel(props.dir.kind, t)} — ${props.dir.path}`;
  return (
    <button
      type="button"
      data-agent-badge-dir={props.dir.kind}
      title={title}
      aria-label={title}
      onClick={() => {
        if (openFolder(props.dir.path, name)) props.onOpened();
        else showToast(tOr("badge.dirs.openUnsupported", "This host cannot open folders"));
      }}
      style={{
        maxWidth: "100%",
        padding: "2px 8px",
        borderRadius: 999,
        border: "1px solid var(--border, #444)",
        background: "var(--bg-selected, #2a2a2a)",
        color: "var(--text, #ddd)",
        fontFamily: "var(--font-mono, monospace)",
        fontSize: 10,
        lineHeight: 1.7,
        cursor: "pointer",
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
      }}
    >
      {name}
    </button>
  );
}

function reasonText(option: HostingModeOption, controller: HostingController): string {
  if (option.reason === "only_pi") return t("badge.onlyPi");
  if (option.reason === "no_provider") return t("badge.noProvider");
  if (option.reason === "detach_unavailable") {
    return t("badge.detachUnavailable", { reason: controller.info?.detachReason || "unknown" });
  }
  return t("badge.switch.unavailable");
}

const sectionLabelStyle = {
  fontSize: 10,
  fontWeight: 700,
  letterSpacing: 0.4,
  color: "var(--text-dim, #777)",
  textTransform: "uppercase" as const,
  margin: "12px 0 6px",
};

// Two-column grid shared by all rows: the label column sizes itself to the
// longest localized label (no wrapping), values align on one edge.
const rowsGridStyle = {
  display: "grid",
  gridTemplateColumns: "minmax(min-content, max-content) minmax(0, 1fr)",
  columnGap: 12,
  alignItems: "baseline",
  fontSize: 11.5,
  lineHeight: 1.45,
};

const rowLabelStyle = {
  padding: "3px 0",
  color: "var(--text-dim, #777)",
  whiteSpace: "nowrap" as const,
};

const rowValueStyle = {
  padding: "3px 0",
  minWidth: 0,
  color: "var(--text, #ddd)",
  overflowWrap: "anywhere" as const,
};

/** Renders as two grid items of the surrounding `rowsGridStyle` container. */
function Row(props: { label: string; value: ReactNode; title?: string; mono?: boolean; action?: ReactNode }) {
  const title = props.title ?? (typeof props.value === "string" || typeof props.value === "number" ? String(props.value) : undefined);
  return (
    <>
      <span style={rowLabelStyle}>{props.label}</span>
      <span
        style={{ ...rowValueStyle, ...(props.mono ? { fontFamily: "var(--font-mono, monospace)", fontSize: 11 } : {}) }}
        title={title}
      >
        {props.value}
        {props.action}
      </span>
    </>
  );
}

const fmtNum = (n: number): string => n.toLocaleString(undefined, { maximumFractionDigits: 2 });

/**
 * Mirror a fresh quota read into the host's stats-row chip: the host keeps its own
 * backendUsage snapshot (refreshed only on state arrival / run end), so a quota read
 * in this panel would otherwise leave the stats chip showing a stale number.
 * `pi-web.session.refreshBackendUsage()` re-runs the host's get_usage immediately;
 * it lands on the same server-side shared cache (in-flight promise / 60s TTL) this
 * panel just populated, so the nudge adds zero extra upstream API traffic.
 * Guarded to the host's *current* session (the chip only shows that one) and fully
 * optional-member safe (old hosts / no mounted wrapper are no-ops).
 */
function syncHostUsage(sessionId: string): void {
  const svc = extSvc<{ get?(): { sessionId?: string | null }; refreshBackendUsage?(): void }>("pi-web.session");
  if (!svc || svc.get?.()?.sessionId !== sessionId) return;
  try { svc.refreshBackendUsage?.(); } catch { /* best-effort by contract */ }
}

/**
 * Account quota row for backend sessions (get_usage capability; qoder credits/buckets today).
 * Fetches once on mount, click-to-refresh; no polling. Failure semantics: never fetched → the
 * row renders nothing; fetched before but refresh failed → last value dims with the fetch time
 * in the title (data courtesy of the backend extension, so a stale number beats no number).
 * Every successful read also nudges the host's stats-row chip via syncHostUsage, so the
 * ◈-chip and this row always agree without any extra upstream query.
 */
function QuotaRow(props: { sessionId: string }) {
  const [usage, setUsage] = useState<BackendUsage | null>(null);
  const [fetchedAt, setFetchedAt] = useState(0);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    setBusy(true);
    fetchBackendUsage(props.sessionId).then((u) => {
      if (!alive) return;
      setBusy(false);
      if (u) {
        setUsage(u);
        setFetchedAt(Date.now());
        setStale(false);
        syncHostUsage(props.sessionId);
      } else {
        setStale(true); // never fetched → stays hidden below; had a value → keep it dimmed
      }
    }).catch(() => {
      if (alive) { setBusy(false); setStale(true); }
    });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.sessionId]);
  if (!usage) return null;
  const unit = usage.credits?.unit ?? "credits";
  const parts: string[] = [];
  if (usage.credits?.remaining !== undefined) parts.push(tOr("badge.quota.remaining", "{remaining} {unit} left").replace("{remaining}", fmtNum(usage.credits.remaining)).replace("{unit}", unit));
  else if (usage.credits?.usedPercent !== undefined) parts.push(tOr("badge.quota.usedPercent", "{pct}% used").replace("{pct}", fmtNum(Math.round(usage.credits.usedPercent))));
  for (const b of usage.buckets ?? []) {
    // Bucket names are stable backend keys (qoder user_quota…, zcode five_hour…) — translate via i18n, fall back to the raw name.
    const key = `badge.bucket.${b.name}`;
    const translated = t(key);
    const name = !translated || translated === key ? b.name : translated;
    // Share windows (total===100, e.g. zai 5h/1w) read as percentages; real-allowance
    // windows (monthly credits…) read as remaining/total.
    if (b.total === 100 && b.remaining !== undefined) parts.push(`${name} ${fmtNum(b.remaining)}%`);
    else if (b.remaining !== undefined && b.total !== undefined) parts.push(`${name} ${fmtNum(b.remaining)}/${fmtNum(b.total)}`);
  }
  if (parts.length === 0) return null;
  const exceeded = usage.quotaExceeded === true;
  const title = [tOr("badge.quota.refreshHint", "Click to refresh"), fetchedAt ? new Date(fetchedAt).toLocaleTimeString() : "", stale ? tOr("badge.quota.stale", "Refresh failed — showing the last result") : ""].filter(Boolean).join(" · ");
  return (
    <>
      <span style={rowLabelStyle}>{tOr("badge.field.quota", "Quota")}</span>
      <span
        role="button"
        tabIndex={0}
        title={title}
        onClick={() => { if (!busy) { setStale(false); void fetchBackendUsage(props.sessionId).then((u) => { if (u) { setUsage(u); setFetchedAt(Date.now()); syncHostUsage(props.sessionId); } else { setStale(true); } }); } }}
        style={{ ...rowValueStyle, cursor: busy ? "default" : "pointer", color: exceeded ? "var(--danger, #ef4444)" : stale ? "var(--text-dim, #777)" : "var(--text, #ddd)", opacity: stale ? 0.75 : 1 }}
      >
        {parts.join(" · ")}{exceeded ? ` · ${tOr("badge.quota.exceeded", "quota exhausted")}` : ""}
      </span>
    </>
  );
}

/** Stop button rendered right after the PID value: the process-level stop
 * that never depends on the turn stopping first. A running turn is abandoned
 * outright — the composer's stop can hang forever when a tool execute blocks
 * on a UI answer, and this button is the way out of exactly that dead end.
 * TUI-owned sessions are stopped in the terminal. Goes through the hosting
 * layer (wrapper.kill / handle.dispose / rpc shutdown), not a raw pid signal. */
function StopProcessButton(props: {
  info: HostingInfo;
  controller: HostingController;
  onResult: (ok: boolean, message: string) => void;
}) {
  const { info, controller } = props;
  const busy = controller.stopping;
  const disabled = busy || info.mode === "tui-bridge";
  // In-process sessions have no agent process of their own — the PID row shows
  // the pi-web host pid. The action ends that session's runtime inside the
  // host, so the copy says "run", not "process", all the way through.
  const inProcess = info.mode === "in-process";
  const title = busy
    ? tOr("badge.stopping", "Stopping…")
    : info.mode === "tui-bridge"
      ? t("badge.bridgeNotice")
      : info.running
        ? inProcess
          ? tOr("badge.stop.runningHintInProcess", "Running — clicking ends the run and abandons the turn")
          : tOr("badge.stop.runningHint", "Running — clicking force-stops the process and abandons the turn")
        : inProcess
          ? tOr("badge.stop.inProcess", "Stop the in-process runtime (pi-web itself is not affected)")
          : tOr("badge.stop.title", "Stop process");
  return (
    <button
      type="button"
      data-agent-badge-stop="1"
      aria-label={title}
      title={title}
      disabled={disabled}
      onClick={() => {
        void controller.stopProcess().then((result) => {
          if (result.ok) {
            props.onResult(true, inProcess
              ? tOr("badge.stop.doneInProcess", "Session run ended")
              : tOr("badge.stop.done", "Process stopped"));
          } else {
            props.onResult(false, tOr("badge.stop.failed", "Stop failed: {error}").replace("{error}", result.error || "unknown"));
          }
        });
      }}
      style={{
        display: "inline-block",
        marginLeft: 8,
        padding: "1px 7px",
        borderRadius: 5,
        border: `1px solid ${disabled ? "var(--border, #444)" : "var(--danger, #ef4444)66"}`,
        background: "none",
        color: disabled ? "var(--text-dim, #777)" : "var(--danger, #ef4444)",
        cursor: disabled ? "default" : "pointer",
        fontSize: 9.5,
        lineHeight: 1.7,
        fontFamily: "inherit",
        opacity: disabled ? 0.55 : 1,
        verticalAlign: "middle",
      }}
    >
      {busy
        ? tOr("badge.stopping", "Stopping…")
        : inProcess
          ? tOr("badge.stop.inProcessShort", "End session run")
          : tOr("badge.stop.short", "Stop")}
    </button>
  );
}

const miniButtonStyle = {
  background: "none",
  border: "1px solid var(--border, #444)",
  borderRadius: 5,
  color: "var(--text-muted, #888)",
  fontSize: 10,
  padding: "2px 6px",
  fontFamily: "inherit",
};

/**
 * CLI version and update controls for the session's backend.
 *
 * The initial snapshot comes from the hosting payload (cached, no probe); the
 * buttons call the agent-cli API, which owns probing, caching, admission and
 * the actual update. Nothing here runs a command itself.
 */
function CliRow(props: { info: HostingInfo }) {
  const { info } = props;
  const [cli, setCli] = useState<AgentCliSnapshot | null>(info.cli ?? null);
  const [busy, setBusy] = useState<"check" | "update" | null>(null);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => { setCli(info.cli ?? null); }, [info.cli]);
  if (!info.providerType) return null;

  const check = () => {
    if (busy) return;
    setBusy("check");
    setNote(null);
    fetch(apiUrl("/api/agent-cli/check"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ providerTypes: [info.providerType], force: true }),
      cache: "no-store",
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { clis?: AgentCliSnapshot[] } | null) => {
        const next = d?.clis?.[0];
        if (next) setCli(next);
      })
      .catch(() => {})
      .finally(() => setBusy(null));
  };

  const update = () => {
    if (busy || !cli) return;
    setBusy("update");
    setNote(null);
    fetch(apiUrl("/api/agent-cli/update"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cliId: cli.id }),
      cache: "no-store",
    })
      .then((r) => r.json().then((d) => ({ r, d })).catch(() => ({ r, d: null })))
      .then(({ r, d }) => {
        if (r.ok && d?.ok) {
          setNote(tOr("badge.cli.done", "Updated to {version}").replace("{version}", d.installedAfter ?? "?"));
          setCli((current) => current
            ? { ...current, installedVersion: d.installedAfter ?? current.installedVersion, behind: false, state: "current" }
            : current);
        } else {
          const detail = d?.command
            ? `${d?.error ?? `HTTP ${r.status}`} · ${d.command}`
            : String(d?.error ?? d?.output ?? `HTTP ${r.status}`).slice(-300);
          setNote(tOr("badge.cli.failed", "Update failed: {error}").replace("{error}", detail));
        }
      })
      .catch(() => setNote(tOr("badge.cli.failed", "Update failed: {error}").replace("{error}", "network")))
      .finally(() => setBusy(null));
  };

  const versionText = cli?.managed
    ? tOr("badge.cli.managed", "Managed by pi-web")
    : cli?.installedVersion
      ? `v${cli.installedVersion}`
      : cli?.state === "not-installed"
        ? tOr("badge.cli.notInstalled", "Not installed")
        : "—";
  const detail = cli?.behind && cli.latestVersion
    ? tOr("badge.cli.updateAvailable", "Update available: {version}").replace("{version}", cli.latestVersion)
    : cli?.installedVersion
      ? tOr("badge.cli.upToDate", "Up to date")
      : (cli?.installHint ?? "");
  const controls = cli?.managed ? null : (
    <span style={{ display: "inline-flex", gap: 6, marginLeft: 8, verticalAlign: "middle" }}>
      <button type="button" onClick={check} disabled={busy !== null} style={{ ...miniButtonStyle, cursor: busy ? "default" : "pointer" }}>
        {busy === "check" ? tOr("badge.cli.checking", "Checking…") : tOr("badge.cli.check", "Check")}
      </button>
      {cli?.behind || (cli?.update?.runnable && cli?.latestVersion) ? (
        <button
          type="button"
          onClick={update}
          disabled={busy !== null || info.running}
          title={info.running ? tOr("badge.cli.running", "Stop the session first") : cli?.update?.command}
          style={{ ...miniButtonStyle, cursor: busy || info.running ? "default" : "pointer" }}
        >
          {busy === "update" ? tOr("badge.cli.updating", "Updating…") : tOr("badge.cli.update", "Update")}
        </button>
      ) : null}
    </span>
  );
  return (
    <>
      <Row label={tOr("badge.cli.title", "CLI")} value={<>{versionText}{detail ? ` · ${detail}` : ""}{controls}</>} title={cli?.program} mono />
      {note ? <Row label="" value={<span style={{ color: "var(--text-muted, #888)" }}>{note}</span>} /> : null}
    </>
  );
}

function OptionRow(props: {
  option: HostingModeOption;
  controller: HostingController;
  busy: boolean;
  onSelect: (option: HostingModeOption) => void;
}) {
  const { option, controller, busy } = props;
  const info = controller.info;
  if (!info) return null;
  const current = info.mode === option.mode;
  const next = info.mode === null && info.nextStartMode === option.mode;
  const unavailable = !option.available;
  const running = info.running;
  const right = current
    ? t("badge.switch.current")
    : next
      ? t("badge.switch.next")
      : unavailable
        ? t("badge.switch.unavailable")
        : null;
  const descKey = `badge.mode.${option.mode}.desc`;
  return (
    <button
      type="button"
      data-agent-badge-option={option.mode}
      data-agent-badge-active={current ? "1" : next ? "next" : "0"}
      aria-disabled={busy || unavailable || running ? "true" : "false"}
      onClick={() => props.onSelect(option)}
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: 10,
        width: "100%",
        textAlign: "left",
        padding: "9px 10px",
        marginBottom: 6,
        borderRadius: 8,
        border: `1px solid ${current ? "var(--accent, #2563eb)" : "var(--border, #444)"}`,
        background: current ? "var(--bg-selected, #2a2a2a)" : "transparent",
        color: "var(--text, #ddd)",
        fontFamily: "inherit",
        cursor: busy ? "default" : "pointer",
        opacity: unavailable && !running ? 0.62 : 1,
      }}
    >
      <span
        aria-hidden="true"
        style={{
          flexShrink: 0,
          width: 14,
          height: 14,
          marginTop: 1,
          borderRadius: 99,
          border: `1.5px solid ${current ? "var(--accent, #2563eb)" : "var(--text-dim, #777)"}`,
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {current ? (
          <span style={{ width: 6, height: 6, borderRadius: 99, background: "var(--accent, #2563eb)" }} />
        ) : next ? (
          <span style={{ width: 6, height: 6, borderRadius: 99, border: "1px solid var(--text-muted, #888)" }} />
        ) : null}
      </span>
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ fontSize: 12, fontWeight: 600 }}>{modeLabel(option.mode)}</span>
          {right ? (
            <span
              style={{
                fontSize: 9,
                lineHeight: "15px",
                padding: "0 5px",
                borderRadius: 6,
                color: current ? "var(--accent, #2563eb)" : "var(--text-muted, #888)",
                border: `1px solid ${current ? "var(--accent, #2563eb)" : "var(--border, #444)"}`,
              }}
            >
              {right}
            </span>
          ) : null}
        </span>
        <span style={{ display: "block", marginTop: 2, fontSize: 10.5, color: "var(--text-muted, #888)", lineHeight: 1.45 }}>
          {tOr(descKey, modeLabel(option.mode))}
        </span>
        {!option.available ? (
          <span style={{ display: "block", marginTop: 2, fontSize: 10.5, color: "var(--warn, #f59e0b)" }}>
            {reasonText(option, controller)}
          </span>
        ) : null}
      </span>
      {busy && controller.switching === option.mode ? (
        <span style={{ fontSize: 10, color: "var(--text-muted, #888)", flexShrink: 0 }}>{t("badge.switching")}</span>
      ) : null}
    </button>
  );
}

export function HostingPanel(props: {
  controller: HostingController;
  isMobile: boolean;
  anchor: HTMLElement | null;
  onClose: () => void;
}) {
  const { controller, isMobile, anchor, onClose } = props;
  const info = controller.info;
  const [notice, setNotice] = useState<string | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [contentHeight, setContentHeight] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(() => (typeof window === "undefined" ? 0 : window.innerHeight));
  const locale = getLocale();

  useEffect(() => {
    setNotice(null);
  }, [info?.sessionId]);

  useEffect(() => {
    const onResize = () => setViewportHeight(window.innerHeight);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Content-driven sizing: measure the natural content height and let the
  // panel grow into free viewport space, so a scrollbar only appears when the
  // content genuinely cannot fit (no fixed 620px/76vh cap). The inner wrapper
  // is measured instead of the scroll body: body.scrollHeight equals
  // clientHeight once the panel is taller than the content, which would feed
  // back into the max-height and grow forever.
  const measureContent = () => {
    const panel = panelRef.current;
    const content = contentRef.current;
    if (!panel || !content) return;
    const contentRect = content.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    const needed = contentRect.top - panelRect.top + contentRect.height + 2; // bottom border + rounding slack
    setContentHeight((prev) => (Math.abs(prev - needed) < 1 ? prev : needed));
  };

  useLayoutEffect(() => {
    measureContent();
  });

  // Child-driven content changes (quota row arriving, notice lines…) re-render
  // only the child, not this panel, so the per-render measure above would miss
  // them: watch the wrapper itself and re-measure on any size change.
  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measureContent());
    observer.observe(content);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onSelect = async (option: HostingModeOption) => {
    if (controller.switching) return;
    if (!info) return;
    if (info.running) {
      const message = t("badge.needStop");
      setNotice(message);
      showToast(message);
      return;
    }
    if (!option.available) {
      const message = reasonText(option, controller);
      setNotice(message);
      showToast(message);
      return;
    }
    if (info.mode === option.mode) {
      setNotice(t("badge.already"));
      return;
    }
    const result = await controller.switchMode(option.mode);
    if (result.ok) {
      const message = t("badge.switched", { mode: modeLabel(option.mode) });
      setNotice(message);
      showToast(message);
    } else {
      const message = t("badge.switchFailed", { error: result.error || "unknown" });
      setNotice(message);
      showToast(message);
    }
  };

  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && (panelRef.current?.contains(target) || anchor?.contains(target))) return;
      onClose();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [anchor, onClose]);

  useLayoutEffect(() => {
    if (isMobile) {
      setPos(null);
      return;
    }
    const panel = panelRef.current;
    if (!panel || !anchor) return;
    const update = () => {
      const rect = panel.getBoundingClientRect();
      const a = anchor.getBoundingClientRect();
      const margin = 12;
      const width = rect.width || 380;
      const height = rect.height || 420;
      const left = Math.min(Math.max(margin, a.left), Math.max(margin, window.innerWidth - width - margin));
      let top = a.top - height - 8;
      if (top < margin) top = a.bottom + 8;
      if (top + height > window.innerHeight - margin) top = Math.max(margin, window.innerHeight - height - margin);
      setPos((prev) => (prev && Math.abs(prev.left - left) < 0.5 && Math.abs(prev.top - top) < 0.5 ? prev : { left, top }));
    };
    update();
    let observer: ResizeObserver | null = null;
    try {
      observer = new ResizeObserver(update);
      observer.observe(panel);
    } catch {
      /* layout still updates on content changes below */
    }
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      try { observer?.disconnect(); } catch { /* ignore */ }
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [isMobile, anchor, info, controller.loading, controller.error, notice, contentHeight]);

  const agent = info?.agent ?? "pi";
  const meta = agentMeta(agent);
  const color = ensureReadability(meta.color);
  const i18nLabel = tOr(`badge.agent.${agent}`, "");
  const serverLabel = localizeText(info?.agentLabel, locale);
  const label = serverLabel && serverLabel !== agent ? serverLabel : (i18nLabel || serverLabel || agent);
  const short = info ? agentShort(agent, label) : "…";
  const description = localizeText(info?.agentDescription, locale)
    || tOr(`badge.agent.${agent}.desc`, t("badge.agent.default.desc"));
  const hint = localizeText(info?.agentHint, locale);
  const status = info?.running ? t("badge.status.running") : info?.alive ? t("badge.status.idle") : t("badge.status.cold");
  const modeText = info
    ? info.mode
      ? modeLabel(info.mode)
      : `${t("badge.mode.cold")} · ${t("badge.mode.next", { mode: modeLabel(info.nextStartMode) })}`
    : "…";
  const backend = info?.providerType === "local"
    ? t("badge.backend.local")
    : info?.providerLabel || info?.providerType || (info?.mode === "external" ? info.agent : "—");
  const detached = info?.mode
    ? info.detached
    : info?.nextStartMode === "subprocess-detached";

  const desktopMaxHeight = panelMaxHeight(contentHeight, viewportHeight) ?? "min(76vh, 620px)";

  const panelStyle: any = {
    position: "fixed",
    zIndex: 1300,
    display: "flex",
    flexDirection: "column",
    overflow: "hidden",
    background: "var(--bg-panel, #1a1a1a)",
    border: "1px solid var(--border, #444)",
    boxShadow: "0 18px 50px rgba(0,0,0,0.35)",
    color: "var(--text, #ddd)",
    fontFamily: "inherit",
    ...(isMobile
      ? {
          left: 0,
          right: 0,
          bottom: 0,
          width: "100%",
          maxHeight: "82vh",
          borderRadius: "14px 14px 0 0",
          paddingBottom: "env(safe-area-inset-bottom)",
        }
      : {
          width: "min(380px, calc(100vw - 24px))",
          maxHeight: desktopMaxHeight,
          borderRadius: 12,
          ...(pos ? { left: pos.left, top: pos.top } : { left: -99999, top: -99999, visibility: "hidden" }),
        }),
  };

  return (
    <>
      {isMobile ? (
        <div
          data-agent-badge-overlay="1"
          onClick={onClose}
          style={{ position: "fixed", inset: 0, zIndex: 1299, background: "rgba(0,0,0,0.38)" }}
        />
      ) : null}
      <div
        ref={panelRef}
        role="dialog"
        aria-modal={isMobile ? "true" : "false"}
        aria-label={`${label} · ${status}`}
        data-agent-badge-panel="1"
        data-agent-badge-mode={info?.mode ?? "cold"}
        onClick={(event) => event.stopPropagation()}
        style={panelStyle}
      >
        <div style={{ display: "flex", alignItems: "flex-start", gap: 9, padding: "12px 12px 8px", flexShrink: 0 }}>
          <span
            style={{
              flexShrink: 0,
              width: 30,
              height: 30,
              borderRadius: 8,
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              fontSize: 11,
              fontWeight: 800,
              letterSpacing: "-0.02em",
              color,
              background: meta.color + "1f",
              border: `1px solid ${color}55`,
              ...(detached ? { outline: `1px dashed ${color}aa`, outlineOffset: 2 } : {}),
            }}
          >
            {short}
          </span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "baseline", gap: 6, minWidth: 0 }}>
              <span style={{ fontSize: 14, fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {label}
              </span>
            </div>
            <div style={{ marginTop: 2, fontSize: 10.5, color: "var(--text-muted, #888)" }}>{status}</div>
          </div>
          <button
            type="button"
            aria-label={t("badge.close")}
            title={t("badge.close")}
            onClick={onClose}
            style={{
              flexShrink: 0,
              background: "none",
              border: "none",
              color: "var(--text-muted, #888)",
              cursor: "pointer",
              fontSize: 15,
              lineHeight: 1,
              padding: "2px 5px",
              fontFamily: "inherit",
            }}
          >
            ✕
          </button>
        </div>

        <div ref={bodyRef} style={{ flex: 1, minHeight: 0, overflowY: "auto" }}>
          <div ref={contentRef} style={{ padding: "0 12px 12px" }}>
            <p style={{ margin: "0 0 8px", fontSize: 11.5, lineHeight: 1.55, color: "var(--text-muted, #888)" }}>{description}</p>
            {hint && hint !== description ? (
              <p style={{ margin: "0 0 8px", fontSize: 10.5, lineHeight: 1.5, color: "var(--text-dim, #777)" }}>{hint}</p>
            ) : null}

            {info ? (
              <div style={{ ...rowsGridStyle, borderTop: "1px solid var(--border, #333)", paddingTop: 6 }}>
                <Row label={t("badge.field.agent")} value={agent} mono />
                <Row label={t("badge.field.backend")} value={backend} />
                <CliRow info={info} />
                <Row label={t("badge.mode.title")} value={modeText} />
                {info.pid ? (
                  <PidRow
                    info={info}
                    controller={controller}
                    onResult={(ok, message) => { setNotice(ok ? null : message); showToast(message); }}
                  />
                ) : null}
                {info.runner ? <Row label={t("badge.field.detachRunner")} value={info.runner} /> : null}
                {info.alive ? <Row label={t("badge.field.detached")} value={detached ? t("badge.yes") : t("badge.no")} /> : null}
                {info.writers !== undefined ? <Row label={t("badge.field.writers")} value={tOr("badge.writers.count", "{count} connections").replace("{count}", String(info.writers))} /> : null}
                <Row label={t("badge.field.session")} value={info.nativeSessionId} mono />
                {info.cwd ? <Row label={t("badge.field.cwd")} value={info.cwd} mono /> : null}
                {/* Quota row: rendered unconditionally — the fetch returns null for
                    backends without a get_usage answer (unsupported provider /
                    capability off) and the row hides itself (fail-honest).
                    plan: pi-web-pi-session-provider-quota §4-A6. */}
                <QuotaRow key={info.sessionId} sessionId={info.sessionId} />
              </div>
            ) : null}

            {info?.directories?.length ? (
              <div>
                <div style={sectionLabelStyle}>{tOr("badge.dirs.title", "Important directories")}</div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {info.directories.map((dir) => (
                    <DirectoryChip key={`${dir.kind}:${dir.path}`} dir={dir} onOpened={onClose} />
                  ))}
                </div>
              </div>
            ) : null}

            {controller.error ? (
              <div style={{ marginTop: 8, padding: "6px 8px", borderRadius: 6, background: "var(--danger, #ef4444)18", color: "var(--danger, #ef4444)", fontSize: 11 }}>
                {t("badge.loadFailed", { error: controller.error })}
              </div>
            ) : null}
            {notice ? (
              <div style={{ marginTop: 8, padding: "6px 8px", borderRadius: 6, background: "var(--bg-selected, #2a2a2a)", color: "var(--text, #ddd)", fontSize: 11 }}>
                {notice}
              </div>
            ) : null}

            {info?.switchSupported ? (
              <div>
                <div style={sectionLabelStyle}>{t("badge.switch.title")}</div>
                {info.running ? (
                  <div style={{ marginBottom: 8, padding: "6px 8px", borderRadius: 6, background: "var(--warn, #f59e0b)16", color: "var(--text-muted, #888)", fontSize: 10.5, lineHeight: 1.5 }}>
                    {t("badge.runningNotice")}
                  </div>
                ) : null}
                {info.modes
                  .filter((option) => option.mode !== "in-process" || info.agentKind === "pi")
                  .map((option) => (
                    <OptionRow
                      key={option.mode}
                      option={option}
                      controller={controller}
                      busy={controller.switching !== null}
                      onSelect={(next) => { void onSelect(next); }}
                    />
                  ))}
              </div>
            ) : info ? (
              <div style={{ marginTop: 10, padding: "7px 8px", borderRadius: 6, background: "var(--bg-selected, #2a2a2a)", color: "var(--text-muted, #888)", fontSize: 10.5, lineHeight: 1.5 }}>
                {info.switchDisabledReason === "tui-bridge"
                  ? t("badge.bridgeNotice")
                  : t("badge.externalNotice", { backend })}
              </div>
            ) : null}

            <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 10, borderTop: "1px solid var(--border, #333)", paddingTop: 8 }}>
              <button
                type="button"
                onClick={() => { void controller.refresh(); }}
                disabled={controller.loading}
                style={{
                  background: "none",
                  border: "1px solid var(--border, #444)",
                  borderRadius: 6,
                  color: "var(--text-muted, #888)",
                  cursor: controller.loading ? "default" : "pointer",
                  fontSize: 10.5,
                  padding: "4px 8px",
                  fontFamily: "inherit",
                  flexShrink: 0,
                }}
              >
                {controller.loading ? t("badge.refreshing") : t("badge.refresh")}
              </button>
              <span style={{ fontSize: 9.5, color: "var(--text-dim, #777)", lineHeight: 1.4 }}>{t("badge.instanceHint")}</span>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
