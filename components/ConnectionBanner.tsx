"use client";

import { useEffect, useRef, useState } from "react";
import { apiUrl } from "@/lib/base-path";
import { getBackendConnState, onBackendConnChange } from "@/lib/agent-running-events";
import { probeNow } from "@/lib/network-status";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useNetworkStatus } from "@/hooks/useNetworkStatus";
import { useServerInternet } from "@/hooks/useServerInternet";

/**
 * Page-wide connection banner with three distinguishable causes, picked by priority:
 *
 *   1. device offline   — the machine has no network at all (lib/network-status; browser
 *                         "offline" event or probes judging the device offline);
 *   2. server unreachable — the network is up but pi-web cannot be reached (two consecutive
 *                         failed /api/ping probes; >= 500 / rejected fetches);
 *   3. server without internet — pi-web answers, but its own outbound link is down
 *                         (lib/server-internet; two failed probe rounds);
 *   4. backend restarting — the network and server answer, but the running/events SSE broker
 *                         has dropped (the pre-existing liveness signal).
 *
 * A single banner is shown, so the wires never stack and the copy never misattributes a
 * dead Wi-Fi link to a backend restart. It disappears on its own when the cause clears; no
 * "restored" banner (the realtime channels self-heal, so it would be pure noise).
 *
 * After a device-offline recovery the backend-restart copy is suppressed briefly: the SSE
 * broker reconnects on its own 3s loop, and a momentary switch to "the backend may be
 * restarting" right after the network returns would be a misleading flash.
 *
 * The unreachable and server-no-internet copies carry a refresh icon: it re-probes that
 * side immediately (GET /api/ping, POST /api/network-probe) instead of waiting for the
 * retry loop or the heartbeat.
 */
const BACKEND_COPY_SUPPRESS_AFTER_RECOVERY_MS = 5_000;

export function ConnectionBanner() {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const network = useNetworkStatus();
  const serverInternet = useServerInternet();
  const [backendOffline, setBackendOffline] = useState(false);
  const [suppressBackend, setSuppressBackend] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const prevNetworkRef = useRef(network);

  useEffect(() => {
    // The offline broadcast may have been missed before subscribing (a first-frame error
    // can precede effect mount) -- check the current state first
    if (getBackendConnState() === "offline") setBackendOffline(true);
    return onBackendConnChange((state) => setBackendOffline(state === "offline"));
  }, []);

  useEffect(() => {
    const prev = prevNetworkRef.current;
    prevNetworkRef.current = network;
    if (prev === "online" || network !== "online") return;
    setSuppressBackend(true);
    const timer = setTimeout(() => setSuppressBackend(false), BACKEND_COPY_SUPPRESS_AFTER_RECOVERY_MS);
    return () => clearTimeout(timer);
  }, [network]);

  const state = network === "offline"
    ? "offline"
    : network === "unreachable"
      ? "unreachable"
      : serverInternet === "down"
        ? "server-no-internet"
        : backendOffline && !suppressBackend
          ? "backend"
          : null;

  if (!state) return null;

  const recheck = state === "unreachable"
    ? () => probeNow()
    : state === "server-no-internet"
      ? () => fetch(apiUrl("/api/network-probe"), { method: "POST", cache: "no-store", credentials: "same-origin" })
      : null;
  const refresh = async () => {
    if (!recheck || refreshing) return;
    setRefreshing(true);
    try {
      await recheck();
    } catch {
      // the background retry loop keeps probing; the banner stays until it recovers
    } finally {
      setRefreshing(false);
    }
  };

  const message = state === "offline"
    ? t("networkStatus.deviceOffline")
    : state === "unreachable"
      ? t("networkStatus.serverUnreachable")
      : state === "server-no-internet"
        ? t("networkStatus.serverNoInternet")
        : t("backendConn.offline");
  const danger = state === "offline";

  return (
    <div
      role="alert"
      data-piwe-network-banner={state}
      style={{
        position: "fixed",
        // Desktop: centered pill at the top of the viewport (shrink-to-fit hugs content width).
        // Small screens: switch to dual-anchor stretching -- the centered pill relies on
        // shrink-to-fit, which mis-measures on phones and squeezes the text into a single
        // vertical column; top:8 would also cover the top-bar buttons, so park it below the bar.
        ...(isMobile
          ? {
              top: "calc(40px + env(safe-area-inset-top))", // top bar 36px + 4px gap
              left: 10,
              right: 10,
            }
          : {
              top: 8,
              left: "50%",
              transform: "translateX(-50%)",
              maxWidth: "calc(100vw - 20px)",
            }),
        zIndex: 950, // global notice layer: above page content, below modals (RestartRecoveryWizard=1000)
        display: "flex",
        alignItems: isMobile ? "flex-start" : "center",
        gap: 8,
        padding: "7px 12px",
        borderRadius: 9,
        fontSize: 12.5,
        fontWeight: 550,
        lineHeight: 1.45,
        boxShadow: "0 4px 18px rgba(0,0,0,0.16)",
        pointerEvents: "auto",
        color: danger ? "var(--danger, #b71c1c)" : "#b45309",
        background: danger
          ? "color-mix(in srgb, var(--danger, #ef4444) 10%, var(--bg, #fff))"
          : "color-mix(in srgb, #f59e0b 12%, var(--bg, #fff))",
        border: danger
          ? "1px solid color-mix(in srgb, var(--danger, #ef4444) 45%, transparent)"
          : "1px solid color-mix(in srgb, var(--warning) 45%, transparent)",
      }}
    >
      <span aria-hidden>⚠</span>
      <span style={isMobile ? { flex: 1, minWidth: 0, textWrap: "balance" } : undefined}>{message}</span>
      {recheck ? (
        <button
          type="button"
          onClick={refresh}
          disabled={refreshing}
          aria-label={t("networkStatus.refresh")}
          title={t("networkStatus.refresh")}
          style={{
            flexShrink: 0,
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            width: 20,
            height: 20,
            marginRight: -4,
            padding: 0,
            border: 0,
            borderRadius: 5,
            background: "transparent",
            color: "inherit",
            cursor: refreshing ? "default" : "pointer",
            opacity: refreshing ? 0.5 : 0.85,
          }}
        >
          <svg
            className={refreshing ? "animate-spin motion-reduce:animate-none" : undefined}
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
            <path d="M21 3v5h-5" />
            <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
            <path d="M8 16H3v5" />
          </svg>
        </button>
      ) : null}
    </div>
  );
}
