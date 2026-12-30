"use client";

// Shared rendering for provider usage reports: remaining-first rows with
// progress bars, grouped by model/plan (groupLabel), severity-colored.
// Window state (rate-limited / used up), relative reset countdowns and
// used/limit detail are carried through from the adapter reports.
// （自 pi-web fork components/ProviderUsageReportView.tsx 外迁，B1；
//   useI18n → host-shim t；类型自 ./types 自持。）

import { t } from "./host-shim";
import { cycleTimeSuffix } from "./quota-time";
import { TapFullText } from "./full-text-tip";
import type { UsageBucket, UsageMetric, UsageReport } from "../../lib/server/types";

export type { UsageBucket, UsageMetric, UsageReport } from "../../lib/server/types";

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** 额度色阶走主题语义 token（宿主 globals.css 的 --ok/--warn/--danger，各主题自成一套；
 *  旧宿主无该 token 时回退同色值——dark 的 --ok 即消息区工具名绿 #16a34a）。 */
export function severityColor(remaining: number | undefined, limit: number | undefined): string {
  if (remaining === undefined || limit === undefined || limit <= 0) return "var(--text-muted)";
  const ratio = remaining / limit;
  if (ratio >= 0.5) return "var(--ok, #16a34a)";
  if (ratio >= 0.2) return "var(--warn, #d97706)";
  return "var(--danger, #ef4444)";
}

/** True when this window currently blocks usage (provider said so, or zero left). */
export function isBucketAlarming(bucket: UsageBucket): boolean {
  if (bucket.status === "rate-limited" || bucket.status === "exhausted") return true;
  return bucket.limit !== undefined && bucket.limit > 0 && bucket.remaining !== undefined && bucket.remaining <= 0;
}

export function isReportExhausted(report: UsageReport): boolean {
  return report.exhausted === true || report.buckets.some(isBucketAlarming);
}

function groupRows(buckets: UsageBucket[]): Array<{ key: string; group?: string; rows: UsageBucket[] }> {
  const groups: Array<{ key: string; group?: string; rows: UsageBucket[] }> = [];
  for (const bucket of buckets) {
    const last = groups[groups.length - 1];
    if (last && last.group === bucket.groupLabel) last.rows.push(bucket);
    else groups.push({ key: bucket.groupLabel ?? `__ungrouped-${groups.length}`, group: bucket.groupLabel, rows: [bucket] });
  }
  return groups;
}

export function ProviderUsageReportView({ report }: { report: UsageReport }) {
  const freeMetrics = report.metrics.filter((metric) => !metric.groupLabel);
  const detailsByGroup = new Map<string, string[]>();
  for (const metric of report.metrics) {
    if (!metric.groupLabel) continue;
    const list = detailsByGroup.get(metric.groupLabel) ?? [];
    list.push(`${metric.label} ${metric.value}`);
    detailsByGroup.set(metric.groupLabel, list);
  }
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
      {groupRows(report.buckets).map((group) => (
        <div key={group.key} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          {group.group && <span style={{ fontSize: 11, fontWeight: 600, color: "var(--text-muted)" }}>{group.group}</span>}
          {group.rows.map((bucket) => {
            // Only draw a bar when the remaining amount is known; used/limit-only
            // buckets would otherwise render a misleading empty bar.
            const ratio = bucket.remaining !== undefined && bucket.limit !== undefined && bucket.limit > 0
              ? Math.min(100, Math.max(0, (bucket.remaining / bucket.limit) * 100))
              : undefined;
            const alarming = isBucketAlarming(bucket);
            const color = alarming ? "var(--danger, #ef4444)" : severityColor(bucket.remaining, bucket.limit);
            return (
              <div key={bucket.id} style={{ display: "grid", gridTemplateColumns: "minmax(64px, auto) minmax(70px, 110px) minmax(0, 1fr)", columnGap: 10, alignItems: "center" }}>
                <span style={{ fontSize: 12, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{bucket.label}</span>
                {ratio !== undefined ? (
                  <span style={{ display: "block", height: 5, borderRadius: 3, background: "var(--bg-panel)", overflow: "hidden" }}>
                    <span style={{ display: "block", height: "100%", width: `${ratio}%`, borderRadius: 3, background: color, transition: "width 0.4s ease" }} />
                  </span>
                ) : <span />}
                <TapFullText text={formatBucket(bucket, t)} style={{ fontSize: 12, color, fontFamily: "var(--font-mono)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} />
              </div>
            );
          })}
          {detailsByGroup.get(group.group ?? "")?.length ? (
            <span style={{ fontSize: 11, color: "var(--text-dim)", fontFamily: "var(--font-mono)", paddingLeft: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {detailsByGroup.get(group.group ?? "")!.join(" · ")}
            </span>
          ) : null}
        </div>
      ))}
      {freeMetrics.length > 0 && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 14px" }}>
          {freeMetrics.map((metric) => (
            <span key={metric.id} style={{ fontSize: 12, color: "var(--text)", fontFamily: "var(--font-mono)" }}>
              <span style={{ color: "var(--text-dim)", fontFamily: "inherit", marginRight: 6 }}>{metric.label}</span>
              {formatMetric(metric)}
            </span>
          ))}
        </div>
      )}
      {report.notes?.length ? (
        <span style={{ fontSize: 11, color: "var(--text-dim)" }}>{report.notes.join(" · ")}</span>
      ) : null}
    </div>
  );
}

function bucketStateText(bucket: UsageBucket, tr: Translate): string {
  if (bucket.status === "rate-limited") return ` · ${tr("providerUsage.stateRateLimited")}`;
  if (bucket.status === "exhausted") return ` · ${tr("providerUsage.stateExhausted")}`;
  return "";
}

export function formatBucket(bucket: UsageBucket, tr: Translate): string {
  const state = bucketStateText(bucket, tr);
  const reset = bucket.resetsAt ? ` · ${formatReset(bucket.resetsAt)}${cycleTimeSuffix(bucket)}` : "";
  if (bucket.unit === "percent" && bucket.remaining !== undefined) {
    return `${Math.round(bucket.remaining)}%${state}${reset}`;
  }
  if (bucket.unit === "currency") {
    const symbol = bucket.currency === "CNY" ? "¥" : "$";
    if (bucket.remaining !== undefined && bucket.limit !== undefined) {
      return `${symbol}${formatAmount(bucket.remaining)} / ${symbol}${formatAmount(bucket.limit)}${state}${reset}`;
    }
    if (bucket.remaining !== undefined) return `${symbol}${formatAmount(bucket.remaining)}${state}${reset}`;
    if (bucket.limit !== undefined) return `${symbol}${formatAmount(bucket.limit)} ${tr("providerUsage.limit")}${state}${reset}`;
    return `${bucket.period ?? tr("providerUsage.available")}${state}${reset}`;
  }
  // Remaining-first, same language as the percent rows: the trailing share is
  // what is LEFT, never the used percentage.
  if (bucket.remaining !== undefined && bucket.limit !== undefined) {
    const remainingPct = bucket.limit > 0 ? ` · ${Math.round((bucket.remaining / bucket.limit) * 100)}%` : "";
    return `${formatAmount(bucket.remaining)} / ${formatAmount(bucket.limit)}${remainingPct}${state}${reset}`;
  }
  if (bucket.used !== undefined && bucket.limit !== undefined) {
    const remaining = Math.max(0, bucket.limit - bucket.used);
    const remainingPct = bucket.limit > 0 ? ` · ${Math.round((remaining / bucket.limit) * 100)}%` : "";
    return `${formatAmount(remaining)} / ${formatAmount(bucket.limit)}${remainingPct}${state}${reset}`;
  }
  return `${bucket.period ?? tr("providerUsage.available")}${state}${reset}`;
}

export function formatMetric(metric: UsageMetric): string {
  if (metric.unit === "currency") return `${metric.currency === "CNY" ? "¥" : "$"}${metric.value}`;
  return String(metric.value);
}

function formatAmount(value: number | undefined): string {
  return value === undefined ? "-" : Number.isInteger(value) ? String(value) : value.toFixed(2);
}

/** < 6h → HH:MM:SS countdown (session windows); otherwise a local date/time,
 *  followed by the window's remaining-time ratio, e.g. ` (time:63%)`, so the
 *  quota percentage can be read against how much of the cycle is left.
 *  The countdown and ratio are computed at render time and advance with host
 *  re-renders (no timer — repo no-polling rule); a long-idle panel can show a
 *  stale value. */
export function formatReset(seconds: number): string {
  const target = seconds * 1_000;
  const delta = target - Date.now();
  if (delta > 0 && delta <= 6 * 3600_000) {
    const total = Math.floor(delta / 1_000);
    const h = String(Math.floor(total / 3600)).padStart(2, "0");
    const m = String(Math.floor((total % 3600) / 60)).padStart(2, "0");
    const s = String(total % 60).padStart(2, "0");
    return `${h}:${m}:${s}`;
  }
  return new Date(target).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function formatUpdated(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}
