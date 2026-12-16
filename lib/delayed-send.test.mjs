import assert from "node:assert/strict";
import test from "node:test";
import {
  buildDelayedSendPlanPayload,
  buildDelayedSendSchedule,
  clampCountdownPart,
  countdownToMs,
  formatCompactTarget,
  formatLocalClock,
  formatLocalDateTime,
  formatLocalInput,
  nextWeekdayTime,
  parseLocalInput,
} from "./delayed-send.ts";

test("countdown helpers clamp fields and sum to milliseconds", () => {
  assert.equal(clampCountdownPart("", 59), 0);
  assert.equal(clampCountdownPart("-3", 59), 0);
  assert.equal(clampCountdownPart("75", 59), 59);
  assert.equal(clampCountdownPart("99999", 9999), 9999);
  assert.equal(countdownToMs(1, 2, 3), (3600 + 120 + 3) * 1000);
  assert.equal(countdownToMs(0, 0, 0), 0);
});

test("local datetime formatting and input parsing round-trip at seconds precision", () => {
  const ms = new Date(2026, 11, 16, 9, 5, 7).getTime();
  assert.equal(formatLocalDateTime(ms), "2026-12-16 09:05:07");
  assert.equal(formatLocalClock(ms), "09:05:07");
  assert.equal(formatLocalInput(ms), "2026-12-16T09:05:07");
  assert.equal(parseLocalInput("2026-12-16T09:05:07"), ms);
  assert.equal(parseLocalInput(""), null);
  assert.equal(parseLocalInput("not-a-date"), null);
});

test("weekday preview pushes a weekend anchor to the next Monday", () => {
  const wed = new Date(2026, 11, 16, 9, 5, 7).getTime(); // Wednesday
  assert.equal(nextWeekdayTime(wed), wed);
  const sat = new Date(2026, 11, 19, 9, 5, 7).getTime();
  assert.equal(formatLocalDateTime(nextWeekdayTime(sat)), "2026-12-21 09:05:07");
  const sun = new Date(2026, 11, 20, 9, 5, 7).getTime();
  assert.equal(formatLocalDateTime(nextWeekdayTime(sun)), "2026-12-21 09:05:07");
});

test("compact target shows a time today and a date+time on another day", () => {
  const now = new Date(2026, 11, 16, 8, 0, 0).getTime();
  const sameDay = new Date(2026, 11, 16, 14, 30, 5).getTime();
  const nextDay = new Date(2026, 11, 17, 7, 15, 0).getTime();
  assert.equal(formatCompactTarget(sameDay, now), "14:30:05");
  assert.equal(formatCompactTarget(nextDay, now), "12-17 07:15");
});

test("plan payload is a one-shot session-mode user plan", () => {
  const at = new Date(2026, 11, 16, 12, 0, 0).getTime();
  const payload = buildDelayedSendPlanPayload({
    name: "Delayed send · hello",
    message: "hello world",
    at,
    cwd: "/repo",
    model: "openai/gpt-5",
    backend: "aiti-claude-code-agent/claude-code",
    detach: true,
    images: [{ data: "aW1n", mimeType: "image/png" }],
    files: [{ data: "ZmlsZQ==", mimeType: "application/pdf", filename: "a.pdf" }],
  });
  assert.deepEqual(payload, {
    name: "Delayed send · hello",
    schedule: { type: "once", at: new Date(at).toISOString() },
    prompt: "hello world",
    mode: "session",
    enabled: true,
    autoApprove: true,
    fireAndForget: true,
    createdBy: "user",
    cwd: "/repo",
    model: "openai/gpt-5",
    backend: "aiti-claude-code-agent/claude-code",
    detach: true,
    images: [{ type: "image", data: "aW1n", mimeType: "image/png" }],
    files: [{ data: "ZmlsZQ==", mimeType: "application/pdf", filename: "a.pdf" }],
  });
});

test("repeat schedules build structured interval/cron specs anchored at the first send time", () => {
  const at = new Date(2026, 11, 16, 9, 5, 7).getTime();
  assert.deepEqual(buildDelayedSendSchedule(at, { type: "once" }), { type: "once", at: new Date(at).toISOString() });
  assert.deepEqual(buildDelayedSendSchedule(at, { type: "interval", every: 2, unit: "hour" }), {
    type: "interval", everySec: 7200, startAt: at,
  });
  assert.deepEqual(buildDelayedSendSchedule(at, { type: "daily" }), {
    type: "cron", expr: "7 5 9 * * *", startAt: at,
  });
  assert.deepEqual(buildDelayedSendSchedule(at, { type: "weekdays" }), {
    type: "cron", expr: "7 5 9 * * 1-5", startAt: at,
  });
  // 2026-12-16 is a Wednesday (3)
  assert.deepEqual(buildDelayedSendSchedule(at, { type: "weekly" }), {
    type: "cron", expr: "7 5 9 * * 3", startAt: at,
  });
  assert.deepEqual(buildDelayedSendSchedule(at, { type: "cron", expr: "  0   9 * * *  " }), {
    type: "cron", expr: "0 9 * * *", startAt: at,
  });
});

test("plan payload carries repeat schedules", () => {
  const at = new Date(2026, 11, 16, 9, 5, 7).getTime();
  const payload = buildDelayedSendPlanPayload({
    name: "daily",
    message: "hi",
    at,
    repeat: { type: "daily" },
    cwd: "/repo",
  });
  assert.deepEqual(payload.schedule, { type: "cron", expr: "7 5 9 * * *", startAt: at });
  assert.equal(payload.fireAndForget, true);
  assert.equal(payload.mode, "session");
});

test("plan payload omits backend fields for the built-in local session", () => {
  const payload = buildDelayedSendPlanPayload({
    name: "n",
    message: "m",
    at: Date.now() + 60_000,
    cwd: "/repo",
    backend: null,
    detach: true,
  });
  assert.equal("backend" in payload, false);
  assert.equal("detach" in payload, false);
  assert.equal("images" in payload, false);
  assert.equal("files" in payload, false);
  assert.equal(payload.mode, "session");
  assert.equal(payload.schedule.type, "once");
});
