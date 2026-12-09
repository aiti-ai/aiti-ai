import assert from "node:assert/strict";
import test from "node:test";

const { normalizeQwenaiReport } = await import("./adapters/qianwenai.ts");

const ctx = { providerId: "qianwenai-token-plan" };

test("normalizes absolute monthly credits from the console usage payload", () => {
  const report = normalizeQwenaiReport(
    {
      usage: {
        per1MonthUsedCredits: 1044.087686,
        per1MonthTotalCredits: 45000,
        per1MonthPercentage: 0.0232,
        per1MonthResetTime: 1799510400000,
      },
      subscription: { specCode: "essential", status: "VALID", remainingDays: 31, endTime: 1799510400000, autoRenewFlag: false },
      quotaConfig: { essential: { five_hour: 1800, monthly: 45000 } },
      account: "liyonggsg",
    },
    ctx,
  );
  const monthly = report.buckets.find((bucket) => bucket.id === "monthly-credits");
  assert.ok(monthly);
  assert.equal(monthly.unit, "count");
  assert.equal(monthly.limit, 45000);
  assert.equal(monthly.used, 1044.09);
  assert.equal(monthly.remaining, 43955.91);
  assert.equal(monthly.resetsAt, 1799510400);
  assert.equal(monthly.groupLabel, "Essential");

  const metrics = Object.fromEntries(report.metrics.map((metric) => [metric.id, metric.value]));
  assert.equal(metrics.plan, "Essential");
  assert.equal(metrics["remaining-days"], "31");
  assert.equal(metrics["auto-renew"], "Off");
  assert.equal(metrics.account, "liyonggsg");
  // The five-hour ceiling only shows as a metric when no window data exists.
  assert.equal(metrics["five-hour-ceiling"], "1800");
});

test("falls back to the percentage window when credits are absent", () => {
  const report = normalizeQwenaiReport({ usage: { per1MonthPercentage: 12.5, per1MonthResetTime: 1799510400000 } }, ctx);
  assert.equal(report.buckets.length, 1);
  assert.equal(report.buckets[0].unit, "percent");
  assert.equal(report.buckets[0].used, 12.5);
  assert.equal(report.buckets[0].remaining, 87.5);
});

test("keeps rolling windows when the console reports them", () => {
  const report = normalizeQwenaiReport(
    {
      usage: { per5HourPercentage: 40, per5HourResetTime: 1799500000000, per1WeekPercentage: 20, per1WeekResetTime: 1799600000000 },
      subscription: { specCode: "pro", status: "VALID" },
    },
    ctx,
  );
  assert.deepEqual(
    report.buckets.map((bucket) => [bucket.id, bucket.used, bucket.remaining, bucket.unit]),
    [
      ["five-hour", 40, 60, "percent"],
      ["weekly", 20, 80, "percent"],
    ],
  );
});

test("notes a non-active subscription status", () => {
  const report = normalizeQwenaiReport({ usage: { per1MonthPercentage: 1 }, subscription: { status: "EXPIRED" } }, ctx);
  assert.match(report.notes?.[0] ?? "", /EXPIRED/);
});

test("rejects empty payloads", () => {
  assert.throws(() => normalizeQwenaiReport({}, ctx), /no Token Plan data/i);
});