import assert from "node:assert/strict";
import test from "node:test";
import {
  contextSummaryText,
  formatCompactTokens,
  meterLabelText,
  remainingTokens,
  ringCircumference,
  ringDashOffset,
  ringPercentLabel,
  ringRadius,
  shouldShowPercentLabel,
} from "./aiti-ctx-meter-client.mjs";

test("ring geometry: radius stays non-negative, circumference is the full arc", () => {
  assert.equal(ringRadius(16, 2), 7);
  assert.equal(ringRadius(14, 2), 6);
  assert.equal(ringRadius(2, 2), 0);
  assert.equal(ringRadius(1, 2), 0);
  assert.ok(Math.abs(ringCircumference(7) - 2 * Math.PI * 7) < 1e-9);
});

test("ringDashOffset: 0% = full circumference, 100% = 0, clamps, non-numbers read as empty", () => {
  const radius = 7;
  const circumference = ringCircumference(radius);
  assert.equal(ringDashOffset(0, radius), circumference);
  assert.equal(ringDashOffset(100, radius), 0);
  assert.equal(ringDashOffset(50, radius), circumference / 2);
  assert.equal(ringDashOffset(200, radius), 0);
  assert.equal(ringDashOffset(-5, radius), circumference);
  assert.equal(ringDashOffset(null, radius), circumference);
  assert.equal(ringDashOffset(undefined, radius), circumference);
  assert.equal(ringDashOffset(Number.NaN, radius), circumference);
});

test("ringPercentLabel: integer from 10%, one decimal below, -- without data", () => {
  assert.equal(ringPercentLabel(72.4), "72");
  assert.equal(ringPercentLabel(10), "10");
  assert.equal(ringPercentLabel(9.96), "10");
  assert.equal(ringPercentLabel(1.5), "1.5");
  assert.equal(ringPercentLabel(0.04), "0.0");
  assert.equal(ringPercentLabel(0), "0");
  assert.equal(ringPercentLabel(null), "--");
  assert.equal(ringPercentLabel(undefined), "--");
  assert.equal(ringPercentLabel(Number.NaN), "--");
});

test("formatCompactTokens: k/M compaction, two-digit precision kept below 100, invalid input empty", () => {
  assert.equal(formatCompactTokens(999), "999");
  assert.equal(formatCompactTokens(1000), "1k");
  assert.equal(formatCompactTokens(14800), "14.8k");
  assert.equal(formatCompactTokens(985200), "985k");
  assert.equal(formatCompactTokens(1e6), "1M");
  assert.equal(formatCompactTokens(1.5e6), "1.5M");
  assert.equal(formatCompactTokens(0), "0");
  assert.equal(formatCompactTokens(null), "");
  assert.equal(formatCompactTokens(-1), "");
});

test("contextSummaryText: used/window (percent), degrades without tokens or window", () => {
  assert.equal(contextSummaryText({ percent: 1.5, tokens: 14800, contextWindow: 1e6 }), "14.8k/1M (1.5%)");
  assert.equal(contextSummaryText({ percent: 0, tokens: 0, contextWindow: 1e6 }), "0/1M (0.0%)");
  assert.equal(contextSummaryText({ percent: 37, tokens: null, contextWindow: 0 }), "37.0%");
  assert.equal(contextSummaryText({ percent: 90.5, contextWindow: 200000 }), "90.5% / 200k");
  assert.equal(contextSummaryText(null), "");
});

test("remainingTokens: window - used, clamped at 0, null when a number is missing", () => {
  assert.equal(remainingTokens({ tokens: 14800, contextWindow: 1e6 }), 985200);
  assert.equal(remainingTokens({ tokens: 1e6, contextWindow: 1e6 }), 0);
  assert.equal(remainingTokens({ tokens: 1.2e6, contextWindow: 1e6 }), 0);
  assert.equal(remainingTokens({ tokens: null, contextWindow: 1e6 }), null);
  assert.equal(remainingTokens({ tokens: 10, contextWindow: 0 }), null);
  assert.equal(remainingTokens(null), null);
});

test("shouldShowPercentLabel: small screen keeps only the ring, desktop keeps the integer label", () => {
  assert.equal(shouldShowPercentLabel(true), false);
  assert.equal(shouldShowPercentLabel(false), true);
  assert.equal(shouldShowPercentLabel(undefined), true);
});

test("meterLabelText: summary + compaction state; no data uses the i18n fallback", () => {
  assert.equal(meterLabelText({ percent: 1.5, tokens: 14800, contextWindow: 1e6 }, null, null), "14.8k/1M (1.5%)");
  assert.equal(
    meterLabelText({ percent: 90.5, contextWindow: 200000 }, { isCompacting: true }, null),
    "90.5% / 200k · Compacting…",
  );
  assert.equal(
    meterLabelText({ percent: 10, tokens: 20000, contextWindow: 200000 }, { compactQueued: true }, null),
    "20k/200k (10.0%) · Compaction queued",
  );
  assert.equal(meterLabelText(null, null, null), "No context data yet (idle or external backend)");
  // A tr() hit replaces the fallback text
  assert.equal(meterLabelText(null, null, () => "No context"), "No context");
});
