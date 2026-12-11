import { nonnegative, number, record } from "../helpers.ts";
import { registerUsageAdapter } from "../registry.ts";
import { QIANWENAI_LOGIN_ID, callQwenaiApi, loadQwenaiAuth } from "../qianwenai-auth.ts";
import { loginRequired } from "../usage-login.ts";
import type { UsageBucket, UsageMetric, UsageReport } from "../types.ts";

// QwenAI Platform (platform.qianwenai.com) Token Plan.
//
// The subscription key (`sk-sp-…`) authorizes inference only; quota lives behind
// the console session. Queries therefore replay what the official `qianwen` CLI
// does, over plain HTTP (no subprocess): the OAuth access token mints a cs-data
// bearer, and three console APIs report the subscription and the monthly credit
// pool. A missing/expired token surfaces as `USAGE_LOGIN_REQUIRED:<loginId>` so
// the panel can offer the device-flow login button.

const USAGE_API = "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage";
const SUBSCRIPTION_API = "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/subscription";
const QUOTA_CONFIG_API = "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/quota-config";
const SUBSCRIPTION_COMMODITY = "sfm_tokenplansolo_public_cn";

interface UsagePayload {
  per1MonthPercentage?: unknown;
  per1MonthUsedCredits?: unknown;
  per1MonthTotalCredits?: unknown;
  per1MonthResetTime?: unknown;
  per5HourPercentage?: unknown;
  per5HourResetTime?: unknown;
  per1WeekPercentage?: unknown;
  per1WeekResetTime?: unknown;
}

interface SubscriptionPayload {
  specCode?: unknown;
  status?: unknown;
  remainingDays?: unknown;
  endTime?: unknown;
  startTime?: unknown;
  autoRenewFlag?: unknown;
  instanceCode?: unknown;
}

export interface QwenaiReportInput {
  usage?: UsagePayload;
  subscription?: SubscriptionPayload;
  quotaConfig?: Record<string, unknown>;
  account?: string;
}

function epochSeconds(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.floor(value > 1e12 ? value / 1000 : value);
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return Math.floor(parsed / 1000);
  }
  return undefined;
}

function isoDate(value: unknown): string | undefined {
  const seconds = epochSeconds(value);
  return seconds === undefined ? undefined : new Date(seconds * 1000).toISOString();
}

const FIVE_HOUR_MINUTES = 5 * 60;
const WEEKLY_MINUTES = 7 * 24 * 60;
const MONTHLY_MINUTES = 30 * 24 * 60;

/** Window length for the monthly bucket: the subscription cycle when the
 *  console reports one (start → reset/end), otherwise a nominal 30 days. The
 *  UI derives the `(time:…)` ratio from this, so quota and elapsed time can be
 *  read against each other. */
function monthlyWindowMinutes(subscription: SubscriptionPayload | undefined, resetAt: unknown): number {
  const start = epochSeconds(subscription?.startTime);
  const span = (end: unknown): number | undefined => {
    const stop = epochSeconds(end);
    if (start === undefined || stop === undefined || stop <= start) return undefined;
    return Math.max(1, Math.round((stop - start) / 60));
  };
  return span(resetAt) ?? span(subscription?.endTime) ?? MONTHLY_MINUTES;
}

function percentBucket(id: string, label: string, usedPct: unknown, resetAt: unknown, groupLabel: string | undefined, windowMinutes: number): UsageBucket | undefined {
  const used = nonnegative(usedPct);
  if (used === undefined) return undefined;
  const resetsAt = epochSeconds(resetAt);
  return {
    id,
    label,
    ...(groupLabel ? { groupLabel } : {}),
    used: Math.min(100, used),
    remaining: Math.max(0, 100 - Math.min(100, used)),
    limit: 100,
    unit: "percent",
    ...(resetsAt ? { resetsAt } : {}),
    windowMinutes,
  };
}

/** Pure normalizer: console payloads → usage report (exported for tests). */
export function normalizeQwenaiReport(input: QwenaiReportInput, ctx: { providerId: UsageReport["providerId"] }): UsageReport {
  const buckets: UsageBucket[] = [];
  const metrics: UsageMetric[] = [];
  const notes: string[] = [];

  const specCode = String(input.subscription?.specCode ?? "").trim();
  const groupLabel = specCode ? `${specCode.charAt(0).toUpperCase()}${specCode.slice(1)}` : "Token Plan";

  const usedCredits = nonnegative(input.usage?.per1MonthUsedCredits);
  const totalCredits = nonnegative(input.usage?.per1MonthTotalCredits);
  const resetAt = input.usage?.per1MonthResetTime;

  const monthlyMinutes = monthlyWindowMinutes(input.subscription, resetAt);
  if (totalCredits !== undefined) {
    const used = usedCredits ?? 0;
    buckets.push({
      id: "monthly-credits",
      label: "Monthly credits",
      groupLabel,
      used: Math.round(used * 100) / 100,
      remaining: Math.round(Math.max(0, totalCredits - used) * 100) / 100,
      limit: totalCredits,
      unit: "count",
      ...(epochSeconds(resetAt) ? { resetsAt: epochSeconds(resetAt)! } : {}),
      windowMinutes: monthlyMinutes,
    });
  } else {
    // Older payloads only carry the percentage.
    const monthly = percentBucket("monthly-percent", "Monthly credits", input.usage?.per1MonthPercentage, resetAt, groupLabel, monthlyMinutes);
    if (monthly) buckets.push(monthly);
  }

  const fiveHour = percentBucket("five-hour", "5-hour window", input.usage?.per5HourPercentage, input.usage?.per5HourResetTime, groupLabel, FIVE_HOUR_MINUTES);
  if (fiveHour) buckets.push(fiveHour);
  const weekly = percentBucket("weekly", "Weekly window", input.usage?.per1WeekPercentage, input.usage?.per1WeekResetTime, groupLabel, WEEKLY_MINUTES);
  if (weekly) buckets.push(weekly);

  if (specCode) metrics.push({ id: "plan", label: "Plan", value: groupLabel });
  const remainingDays = number(input.subscription?.remainingDays);
  if (remainingDays !== undefined) metrics.push({ id: "remaining-days", label: "Remaining days", value: String(remainingDays), unit: "count" });
  const endDate = isoDate(input.subscription?.endTime);
  if (endDate) metrics.push({ id: "period-end", label: "Renews / ends", value: endDate.slice(0, 10) });
  if (typeof input.subscription?.autoRenewFlag === "boolean") {
    metrics.push({ id: "auto-renew", label: "Auto-renew", value: input.subscription.autoRenewFlag ? "On" : "Off" });
  }

  // Plan ceilings come from quota-config; useful when the rolling windows are
  // not reported by the usage endpoint.
  const tierConfig = specCode ? record(input.quotaConfig?.[specCode]) : undefined;
  const monthlyCeiling = nonnegative(tierConfig?.monthly);
  if (monthlyCeiling !== undefined && totalCredits === undefined) {
    metrics.push({ id: "monthly-ceiling", label: "Monthly ceiling", value: String(monthlyCeiling), unit: "count" });
  }
  const fiveHourCeiling = nonnegative(tierConfig?.five_hour);
  if (fiveHourCeiling !== undefined && !fiveHour) {
    metrics.push({ id: "five-hour-ceiling", label: "5-hour ceiling", value: String(fiveHourCeiling), unit: "count" });
  }

  const status = String(input.subscription?.status ?? "").trim();
  if (status && !/^(VALID|ACTIVE)$/iu.test(status)) notes.push(`Subscription status: ${status}.`);
  if (input.account) metrics.push({ id: "account", label: "Account", value: input.account });

  if (!buckets.length && !metrics.length) throw new Error("The console returned no Token Plan data.");
  return {
    providerId: ctx.providerId,
    providerName: "QwenAI Token Plan",
    capturedAt: Date.now(),
    buckets,
    metrics,
    ...(notes.length ? { notes } : {}),
  };
}

registerUsageAdapter({
  id: "qianwenai-token-plan",
  displayName: "QwenAI Token Plan",
  loginId: QIANWENAI_LOGIN_ID,
  origins: ["https://token-plan.maas.qianwenaiapi.com", "https://token-plan.cn-beijing.maas.aliyuncs.com"],
  async query(ctx) {
    const auth = loadQwenaiAuth();
    if (!auth?.accessToken) {
      throw loginRequired(QIANWENAI_LOGIN_ID);
    }
    try {
      const [usage, subscription, quotaConfig] = await Promise.all([
        callQwenaiApi<UsagePayload>(USAGE_API, {}, auth.accessToken),
        callQwenaiApi<SubscriptionPayload>(SUBSCRIPTION_API, { commodityCode: SUBSCRIPTION_COMMODITY }, auth.accessToken),
        callQwenaiApi<Record<string, unknown>>(QUOTA_CONFIG_API, {}, auth.accessToken).catch(() => ({} as Record<string, unknown>)),
      ]);

      return normalizeQwenaiReport(
        {
          usage: usage ?? {},
          subscription: subscription ?? {},
          quotaConfig: quotaConfig ?? {},
          ...(auth.user ? { account: auth.user } : {}),
        },
        ctx,
      );
    } catch (error) {
      console.warn(`[provider-usage] qianwen query failed: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  },
});