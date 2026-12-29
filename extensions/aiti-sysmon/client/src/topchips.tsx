/**
 * aiti-sysmon · top-bar session-info chips (host slot "sessionStatsInline").
 *
 * Two tiny indicators (CPU load % / memory usage %) rendered at the tail of the
 * host's session-info stats button. Style blends into the stats row: same 11px
 * size, tabular numerals, muted color by default — color kicks in only at high
 * load (≥70 yellow / ≥90 red, same thresholds as the dock panel's loadColor).
 *
 * Sampling discipline: pushed over the event-bus SSE topic `sysmon:brief`
 * (default 10s while at least one page subscribes; hidden tabs unsubscribe and
 * the server sampler stops). One initial `/brief` fetch paints the first value
 * and detects SSE support (old server / disabled bus falls back to low-frequency
 * HTTP polling at `briefInterval`).
 * Feature `topbarChips` (toggle in the extension manager) removes the chips
 * entirely — zero render, zero subscription/polling.
 *
 * Narrow tiers render nothing: the host passes isMobile/isCompact as slot-extra
 * data, and the stats row width on those tiers is reserved for the context %.
 *
 * Contract: inline content only (span/svg) — this mounts inside the host's
 * stats <button>; no block elements, no nested interactive elements. Clicks
 * bubble and open the session panel (expected behavior).
 */
import { useState, useEffect } from "react";
import { apiUrl, t, extFeatures, onFeatureChange, getExtService, onExtServiceChange } from "./host-shim";
import { fmtBytes } from "../../core.cjs";

type SubscribeTopics = (handler: (f: any) => void, types: string[], onStatus?: (s: string) => void) => { off?: () => void; ready?: Promise<void> };

function clampInt(v: unknown, fallback: number, min: number, max: number): number {
  const n = parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

/** Load-graded color: muted by default (blends into the stats row), yellow/red
 *  only when the value is actually high — same thresholds as the dock panel. */
function chipColor(v: number | null | undefined): string {
  if (typeof v !== "number" || !Number.isFinite(v)) return "var(--text-muted,#9aa0a6)";
  if (v >= 90) return "#d4574e";
  if (v >= 70) return "#c9a227";
  return "var(--text-muted,#9aa0a6)";
}

/** Unified chip design: single-letter label + percentage, NO icon. Two different
 *  glyphs (chip / stick) read as inconsistent at 12px, and a processor chip
 *  collides with the model-selector's icon — plain text keeps both chips
 *  pixel-identical in structure and lets them join the host stats row's
 *  compressed flow (density plan, scheme E: `11% · C17% · M88%`).
 *  Full words (CPU load / memory) stay in each chip's title tooltip. */

/**
 * Latest brief sample, kept at module scope so the registered slot item's
 * `meta.tooltip` callback can read it on hover (the host appends that line to the
 * session-info button's own tooltip). Updated by the sampling loop below.
 */
let latestBrief: any = null;
let latestAt = 0;

/** One-line system summary for the host's session-info tooltip, e.g.
 *  `system: CPU 8% · MEM 87% · 49.9 GB / 58.6 GB · swap 16.8 GB / 34.0 GB`.
 *  Returns null until the first sample lands (the host then shows its own lines only). */
export function sysmonTooltipLine(): string | null {
  // Respect the feature switch: a user who turned the chips off should not still
  // see CPU/memory in the stats tooltip.
  if (extFeatures().topbarChips === false) return null;
  const d = latestBrief;
  // Sampling stops while the tab is hidden (and while the feature is off), so the
  // last sample can go stale. Refuse to report a reading older than 90s instead of
  // showing a number that no longer reflects the machine.
  if (!d || Date.now() - latestAt > 90_000) return null;
  const cpu = d.cpu && Number.isFinite(Number(d.cpu.load)) ? Math.round(Number(d.cpu.load)) + "%" : "—";
  const m = d.mem;
  // `system:` prefix keeps the line in step with the host's own `tokens:` / `cost:`
  // / `context:` topics (the host owns the line breaks, not the labels).
  if (!m) return "system: CPU " + cpu;
  const parts = [
    "CPU " + cpu,
    t("内存占用") + " " + Math.round(m.pct) + "%",
    fmtBytes(m.used) + " / " + fmtBytes(m.total),
  ];
  if (m.swapTotal > 0) parts.push("swap " + fmtBytes(m.swapUsed) + " / " + fmtBytes(m.swapTotal));
  return "system: " + parts.join(" · ");
}

export function TopChips(props: { isMobile?: boolean; isCompact?: boolean }) {
  const [featTick, setFeatTick] = useState(0);
  const [visible, setVisible] = useState(typeof document === "undefined" || document.visibilityState === "visible");
  const [data, setData] = useState<any>(null);
  const [err, setErr] = useState(false);

  // featTick re-reads features after extension-manager edits (topbarChips off →
  // chips disappear and the loop stops; interval edits re-gear the cadence).
  void featTick;
  const enabled = extFeatures().topbarChips !== false;
  const briefSec = clampInt(extFeatures().briefInterval, 10, 1, 600);
  const wide = !props.isMobile && !props.isCompact;

  useEffect(() => onFeatureChange(() => setFeatTick((x: number) => x + 1)), []);

  useEffect(() => {
    const onVis = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  // Sampling: initial fetch + SSE subscription (sysmon:brief), HTTP polling only as fallback.
  useEffect(() => {
    if (!enabled || !visible || !wide) return;
    let stopped = false;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let sub: { off?: () => void; ready?: Promise<void> } | null = null;
    let everDown = false;
    let offSvc: (() => void) | null = null;
    const applyBrief = (brief: any) => {
      if (stopped || !brief) return;
      setErr(false);
      setData(brief);
      latestBrief = brief; // feeds meta.tooltip (read on hover)
      latestAt = Date.now();
    };
    const pullOnce = async (): Promise<any> => {
      try {
        const r = await fetch(apiUrl("/api/extensions/aiti-sysmon/brief"), { cache: "no-store" });
        if (stopped) return null;
        if (!r.ok) { setErr(true); return null; }
        const brief = await r.json();
        if (stopped) return null;
        applyBrief(brief);
        return brief;
      } catch {
        if (!stopped) setErr(true);
        return null;
      }
    };
    const stopPolling = () => {
      if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    };
    const startPolling = () => {
      if (stopped || pollTimer) return;
      const tick = async () => {
        pollTimer = null;
        if (stopped) return;
        await pullOnce();
        if (!stopped && !sub) pollTimer = setTimeout(tick, briefSec * 1000);
      };
      pollTimer = setTimeout(tick, briefSec * 1000);
    };
    const subscribeBus = (subscribeTopics: SubscribeTopics) => {
      if (stopped || sub) return true;
      try {
        const s = subscribeTopics((frame: any) => {
          if (frame && frame.type === "sysmon:brief") applyBrief(frame);
        }, ["sysmon:brief"], (status: string) => {
          if (status === "reconnecting" || status === "down") everDown = true;
          else if (status === "up" && everDown) { everDown = false; void pullOnce(); }
        });
        sub = s;
        if (s && s.ready && typeof s.ready.then === "function") {
          s.ready.then(() => { stopPolling(); }).catch(() => {
            try { s.off?.(); } catch { /* ignore */ }
            if (sub === s) sub = null;
            if (!stopped) startPolling();
          });
        }
        return true;
      } catch {
        return false;
      }
    };
    (async () => {
      const initial = await pullOnce();
      if (stopped) return;
      const sseSupported = initial?.sse === true;
      const svc = getExtService<SubscribeTopics>("aiti-event-bus.subscribe-topics");
      if (sseSupported && typeof svc === "function" && subscribeBus(svc)) return;
      if (sseSupported) {
        // Event-bus client may materialize later: switch to SSE as soon as it lands.
        offSvc = onExtServiceChange((key, phase) => {
          if (key !== "aiti-event-bus.subscribe-topics" || phase !== "up" || stopped) return;
          const late = getExtService<SubscribeTopics>(key);
          if (typeof late === "function" && subscribeBus(late)) stopPolling();
        });
      }
      startPolling();
    })();
    return () => {
      stopped = true;
      stopPolling();
      if (sub) { try { sub.off?.(); } catch { /* ignore */ } sub = null; }
      try { offSvc?.(); } catch { /* ignore */ }
    };
  }, [enabled, visible, wide, briefSec]);

  // Narrow tiers: render nothing (row width stays with the context percentage).
  if (!wide || !enabled) return null;

  const cpuLoad: number | null = data?.cpu && Number.isFinite(Number(data.cpu.load)) ? Number(data.cpu.load) : null;
  const mem = data?.mem ?? null;
  const errSuffix = err ? " · " + t("快照错误") : "";

  const chipBase: Record<string, unknown> = {
    display: "flex", alignItems: "center", gap: 4, flexShrink: 0,
    // 10px — one step below the stats row's 11px so the chips read as subtle
    // metadata, not competing content (user feedback: 11px letters looked loud).
    fontSize: 10, fontVariantNumeric: "tabular-nums" as const, whiteSpace: "nowrap" as const,
  };
  // One wrapper span for both chips: the host stats button is a flex container with
  // a 7px gap, so returning two siblings would pay that gap between the chips too.
  // A single wrapper pays it once (host→chips) and keeps C·M tight at 6px.
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
      <span
        data-sysmon-chip="cpu"
        title={"CPU " + (cpuLoad != null ? Math.round(cpuLoad) + "%" : "—") + errSuffix}
        style={{ ...chipBase, color: chipColor(cpuLoad) }}
      >
        C{cpuLoad != null ? Math.round(cpuLoad) : "—"}%
      </span>
      <span
        data-sysmon-chip="mem"
        title={
          mem
            ? t("内存占用") + " " + Math.round(mem.pct) + "% · " + fmtBytes(mem.used) + " / " + fmtBytes(mem.total)
              + (mem.swapTotal > 0 ? " · swap " + fmtBytes(mem.swapUsed) + " / " + fmtBytes(mem.swapTotal) : "")
              + errSuffix
            : (data ? "MEM —" : t("加载中") + "…") + errSuffix
        }
        style={{ ...chipBase, color: chipColor(mem?.pct) }}
      >
        M{mem ? Math.round(mem.pct) : "—"}%
      </span>
    </span>
  );
}
