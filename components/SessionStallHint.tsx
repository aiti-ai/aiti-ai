"use client";

import { useEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { Translate } from "@/lib/i18n/types";
import { fetchHostingInfo, localizedLabel, type StallHostingInfo } from "@/lib/hosting-info";
import { assessStall, formatStallDuration, type RunningCommandInfo } from "@/lib/stall-detection";
import { sliceText } from "@/lib/text-cut.ts";
import { registerModalEscapeHandler } from "@/lib/modal-keyboard-nav";

/**
 * The running status line's "possibly stuck" hint and its decision window.
 *
 * The chip only appears when a turn has run and stayed quiet for the thresholds in
 * lib/stall-detection.ts; it ticks itself so the chat does not re-render every second.
 * The dialog shows what the hosting route knows (agent, mode, pid), the session and
 * the running command, and offers the three ways out a wedged turn has: keep waiting,
 * stop the command (pi's abortBash), stop the run, or force-restart the session.
 */

export interface SessionStallHintProps {
  running: boolean;
  runStartedAt: number | null;
  lastActivityAt: RefObject<number>;
  snoozedUntil: number;
  /** A dialog/approval card is waiting on the person: quiet is expected, not stuck. */
  awaitingUser?: boolean;
  onOpen: () => void;
}

/** The inline chip after "Running bash… (7m12s)"; hidden until the thresholds are met. */
export function SessionStallHint({ running, runStartedAt, lastActivityAt, snoozedUntil, awaitingUser, onOpen }: SessionStallHintProps) {
  const { t } = useI18n();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  if (!running) return null;
  const { suspected, quietMs } = assessStall({
    now,
    running,
    runStartedAt,
    lastActivityAt: lastActivityAt.current,
    snoozedUntil,
    awaitingUser,
  });
  if (!suspected) return null;
  const quiet = formatStallDuration(quietMs);
  return (
    <button
      type="button"
      onClick={onOpen}
      title={t("chat.stallChipTitle", { quiet })}
      style={{
        marginLeft: 8,
        padding: "1px 8px",
        borderRadius: 999,
        border: "1px solid color-mix(in srgb, var(--warning) 55%, transparent)",
        background: "color-mix(in srgb, var(--warning) 12%, transparent)",
        color: "var(--warning)",
        fontSize: 11,
        lineHeight: 1.6,
        cursor: "pointer",
        verticalAlign: "baseline",
        whiteSpace: "nowrap",
      }}
    >
      {t("chat.stallChip", { quiet })}
    </button>
  );
}

export interface StallActionOutcome {
  ok: boolean;
  error?: string;
}

export interface SessionStallDialogProps {
  open: boolean;
  sessionId: string;
  /** The phase line's text ("Running bash…", "Waiting for model…"). */
  phaseText: string;
  /** The turn is still running; once it ends, the actions would start a new one and only Close remains. */
  running: boolean;
  command: RunningCommandInfo | null;
  runStartedAt: number | null;
  lastActivityAt: RefObject<number>;
  onClose: () => void;
  onKeepWaiting: () => void;
  /** Kill just the running bash tool's process: the tool returns and the turn continues. */
  onStopCommand?: () => Promise<StallActionOutcome>;
  /** Stop the turn (the composer's Stop): the command dies with it, history kept. */
  onStopRun: () => Promise<StallActionOutcome>;
  onRestart: () => Promise<StallActionOutcome>;
}

const PANEL_WIDTH = 460;

function modeLabel(mode: string | null | undefined, t: Translate): string {
  switch (mode) {
    case "in-process": return t("chat.stallModeInProcess");
    case "subprocess": return t("chat.stallModeSubprocess");
    case "subprocess-detached": return t("chat.stallModeDetached");
    case "external": return t("chat.stallModeExternal");
    case "tui-bridge": return t("chat.stallModeTui");
    default: return mode ?? t("chat.stallModeUnknown");
  }
}

function shortSessionId(info: StallHostingInfo | null, sessionId: string): string {
  const id = info?.nativeSessionId || sessionId;
  return id.length > 14 ? `${sliceText(id, 0, 8)}…` : id;
}

export function SessionStallDialog({
  open,
  sessionId,
  phaseText,
  running,
  command,
  runStartedAt,
  lastActivityAt,
  onClose,
  onKeepWaiting,
  onStopCommand,
  onStopRun,
  onRestart,
}: SessionStallDialogProps) {
  const { t, locale } = useI18n();
  const [hosting, setHosting] = useState<StallHostingInfo | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState<null | "stop-command" | "stop" | "restart">(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setConfirming(false);
    setBusy(null);
    setError(null);
    setHosting(null);
    const controller = new AbortController();
    void fetchHostingInfo(sessionId, controller.signal).then((info) => {
      if (!controller.signal.aborted) setHosting(info);
    });
    return () => controller.abort();
  }, [open, sessionId]);

  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || busy) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    document.addEventListener("keydown", onKeyDown, true);
    const panel = panelRef.current;
    const unregister = panel ? registerModalEscapeHandler(panel, () => { if (!busy) onClose(); }) : () => {};
    return () => {
      unregister();
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, busy, onClose]);

  useEffect(() => {
    if (!open || busy) return;
    const focusId = window.setTimeout(() => {
      panelRef.current?.focus({ preventScroll: true });
    }, 0);
    return () => window.clearTimeout(focusId);
  }, [open, busy, confirming]);

  if (!open) return null;

  const { runMs, quietMs } = assessStall({ now, running: true, runStartedAt, lastActivityAt: lastActivityAt.current });
  const elapsed = formatStallDuration(runMs);
  const quiet = formatStallDuration(quietMs);
  const agentName = localizedLabel(hosting?.agentLabel, locale) ?? hosting?.agent ?? "—";
  const agentParts = [agentName];
  if (hosting?.agentKind === "external" && hosting.providerLabel) agentParts.push(hosting.providerLabel);
  const mode = hosting ? modeLabel(hosting.mode, t) : null;
  if (mode) agentParts.push(mode);
  if (typeof hosting?.pid === "number") agentParts.push(`pid ${hosting.pid}`);
  const sessionParts = [shortSessionId(hosting, sessionId)];
  if (hosting?.cwd) sessionParts.push(hosting.cwd);
  /** Only a local pi-family backend with a live process tree can kill the call's shell alone. */
  const canStopCommand = Boolean(
    onStopCommand
    && command?.toolName === "bash"
    && hosting
    && hosting.agentKind !== "external"
    && typeof hosting.pid === "number",
  );

  const runAction = async (kind: "stop-command" | "stop" | "restart") => {
    if (busy) return;
    setBusy(kind);
    setError(null);
    const outcome = kind === "stop-command"
      ? await onStopCommand!()
      : kind === "stop" ? await onStopRun() : await onRestart();
    setBusy(null);
    if (outcome.ok) onClose();
    else setError(outcome.error ?? t("chat.stallActionFailed"));
  };

  const row = (label: string, value: string) => (
    <div style={{ display: "flex", gap: 10, alignItems: "baseline", minWidth: 0 }}>
      <span style={{ width: 62, flexShrink: 0, color: "var(--text-dim)", fontSize: 12 }}>{label}</span>
      <span style={{ flex: 1, minWidth: 0, fontSize: 12, color: "var(--text)", overflowWrap: "anywhere" }}>{value}</span>
    </div>
  );

  const secondaryBtn = (extra: CSSProperties = {}): CSSProperties => ({
    padding: "6px 12px", borderRadius: 8, border: "1px solid var(--border)",
    background: "transparent", color: "var(--text)", fontSize: 12, cursor: "pointer", ...extra,
  });

  return (
    <div
      role="presentation"
      onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}
      style={{
        position: "fixed", inset: 0, zIndex: 1250, display: "flex", alignItems: "center",
        justifyContent: "center", padding: 16, background: "rgba(0, 0, 0, 0.4)",
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="stall-dialog-title"
        tabIndex={-1}
        style={{
          width: `min(${PANEL_WIDTH}px, 100%)`, background: "var(--bg-panel)", border: "1px solid var(--border)",
          borderRadius: 12, boxShadow: "0 20px 60px rgba(0, 0, 0, 0.35)", padding: "16px 18px",
          display: "flex", flexDirection: "column", gap: 12,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span aria-hidden style={{ fontSize: 15 }}>⏳</span>
          <div id="stall-dialog-title" style={{ fontSize: 14, fontWeight: 700, color: "var(--text)" }}>
            {confirming ? t("chat.stallConfirmTitle") : t("chat.stallTitle")}
          </div>
        </div>

        {confirming ? (
          <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.6, color: "var(--text-muted)" }}>
            {t("chat.stallConfirmBody")}
          </p>
        ) : (
          <>
            <div style={{ fontSize: 12.5, color: "var(--text-muted)", lineHeight: 1.6 }}>
              {t("chat.stallSubtitle", { phase: phaseText, elapsed, quiet })}
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 6, padding: "8px 10px", borderRadius: 8, background: "var(--bg-hover)", border: "1px solid var(--border)" }}>
              {row(t("chat.stallAgent"), agentParts.join(" · "))}
              {row(t("chat.stallSession"), sessionParts.join(" · "))}
              {row(
                t("chat.stallCommand"),
                command
                  ? `${command.toolName}${command.command ? ` · ${command.command}` : ""}`
                  : t("chat.stallNoCommand"),
              )}
            </div>
            <p style={{ margin: 0, fontSize: 12, lineHeight: 1.6, color: "var(--text-muted)" }}>{t("chat.stallHintBody")}</p>
          </>
        )}

        {error && (
          <div style={{ fontSize: 12, lineHeight: 1.5, color: "var(--danger)" }}>{error}</div>
        )}

        {!running && busy === null && (
          <div style={{ fontSize: 12, lineHeight: 1.5, color: "var(--text-muted)" }}>{t("chat.stallRunEnded")}</div>
        )}

        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {!running && busy === null ? (
            <button type="button" data-stall-primary onClick={onClose} style={secondaryBtn()}>
              {t("chat.stallClose")}
            </button>
          ) : confirming ? (
            <>
              <button
                type="button"
                data-stall-primary
                disabled={busy !== null}
                onClick={() => void runAction("restart")}
                style={secondaryBtn({ background: "var(--danger)", border: "1px solid var(--danger)", color: "#fff", fontWeight: 700, opacity: busy ? 0.65 : 1, cursor: busy ? "wait" : "pointer" })}
              >
                {busy === "restart" ? t("chat.stallRestarting") : t("chat.stallConfirmYes")}
              </button>
              <button type="button" disabled={busy !== null} onClick={() => { setConfirming(false); setError(null); }} style={secondaryBtn({ opacity: busy ? 0.65 : 1 })}>
                {t("chat.stallConfirmNo")}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                data-stall-primary
                disabled={busy !== null}
                onClick={onKeepWaiting}
                style={secondaryBtn({
                  background: "var(--accent)", border: "1px solid var(--accent)", color: "var(--bg)", fontWeight: 700,
                  opacity: busy ? 0.65 : 1,
                })}
              >
                {t("chat.stallKeepWaiting")}
              </button>
              {canStopCommand && (
                <button
                  type="button"
                  disabled={busy !== null}
                  title={t("chat.stallStopCommandHint")}
                  onClick={() => void runAction("stop-command")}
                  style={secondaryBtn({ opacity: busy ? 0.65 : 1, cursor: busy ? "wait" : "pointer" })}
                >
                  {busy === "stop-command" ? t("chat.stallStopping") : t("chat.stallStopCommand")}
                </button>
              )}
              <button
                type="button"
                disabled={busy !== null}
                title={t("chat.stallStopRunHint")}
                onClick={() => void runAction("stop")}
                style={secondaryBtn({ opacity: busy ? 0.65 : 1, cursor: busy ? "wait" : "pointer" })}
              >
                {busy === "stop" ? t("chat.stallStopping") : t("chat.stallStopRun")}
              </button>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => { setConfirming(true); setError(null); }}
                style={secondaryBtn({ marginLeft: "auto", color: "var(--danger)", borderColor: "color-mix(in srgb, var(--danger) 55%, transparent)" })}
              >
                {t("chat.stallRestart")}
              </button>
              <button type="button" disabled={busy !== null} onClick={onClose} style={secondaryBtn({ border: "none", color: "var(--text-muted)", padding: "6px 6px" })}>
                {t("chat.stallClose")}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}