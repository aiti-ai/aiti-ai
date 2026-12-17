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

// ---------------------------------------------------------------------------
// Calendar helpers
// ---------------------------------------------------------------------------
import {
  buildMonthMatrix,
  clampDay,
  daysInMonth,
  formatLocalInputParts,
  isLeapYear,
  localDate,
  normalizeYearMonth,
  parseLocalInputParts,
} from "./delayed-send.ts";

test("leap years follow the Gregorian 4/100/400 rule", () => {
  assert.equal(isLeapYear(2024), true);
  assert.equal(isLeapYear(2023), false);
  assert.equal(isLeapYear(2000), true);
  assert.equal(isLeapYear(1900), false);
  assert.equal(isLeapYear(2100), false);
});

test("month numbers normalize across year boundaries in both directions", () => {
  assert.deepEqual(normalizeYearMonth(2026, 1), { year: 2026, month: 1 });
  assert.deepEqual(normalizeYearMonth(2026, 12), { year: 2026, month: 12 });
  assert.deepEqual(normalizeYearMonth(2026, 13), { year: 2027, month: 1 });
  assert.deepEqual(normalizeYearMonth(2026, 25), { year: 2028, month: 1 });
  assert.deepEqual(normalizeYearMonth(2026, 0), { year: 2025, month: 12 });
  assert.deepEqual(normalizeYearMonth(2026, -11), { year: 2025, month: 1 });
  assert.deepEqual(normalizeYearMonth(2026, -12), { year: 2024, month: 12 });
});

test("days in month covers leap, common, 30/31-day months and normalized overflow", () => {
  assert.equal(daysInMonth(2024, 2), 29);
  assert.equal(daysInMonth(2023, 2), 28);
  assert.equal(daysInMonth(2000, 2), 29);
  assert.equal(daysInMonth(1900, 2), 28);
  assert.equal(daysInMonth(2026, 1), 31);
  assert.equal(daysInMonth(2026, 4), 30);
  assert.equal(daysInMonth(2026, 12), 31);
  assert.equal(daysInMonth(2026, 13), 31); // Jan 2027
  assert.equal(daysInMonth(2026, 0), 31); // Dec 2025
  assert.equal(daysInMonth(2026, -1), 30); // Nov 2025
});

test("clampDay pins Jan 31 to the target month and rejects junk", () => {
  assert.equal(clampDay(2023, 2, 31), 28);
  assert.equal(clampDay(2024, 2, 31), 29);
  assert.equal(clampDay(2026, 4, 31), 30);
  assert.equal(clampDay(2026, 1, 31), 31);
  assert.equal(clampDay(2026, 1, 0), 1);
  assert.equal(clampDay(2026, 1, -5), 1);
  assert.equal(clampDay(2026, 1, Number.NaN), 1);
  assert.equal(clampDay(2026, 1, 5.9), 5);
});

test("month matrix is Monday-first, whole weeks, with adjacent-month padding", () => {
  // 2026-12-01 is a Tuesday, so the grid starts on Monday 2026-11-30.
  const dec = buildMonthMatrix(2026, 12);
  assert.equal(dec.length, 5);
  assert.deepEqual(dec[0][0], { year: 2026, month: 11, day: 30, inMonth: false });
  assert.deepEqual(dec[0][1], { year: 2026, month: 12, day: 1, inMonth: true });
  assert.deepEqual(dec[4][6], { year: 2027, month: 1, day: 3, inMonth: false });
  assert.ok(dec.every((week) => week.length === 7));

  // February 2021 starts on Monday and has 28 days: exactly four full weeks.
  const feb21 = buildMonthMatrix(2021, 2);
  assert.equal(feb21.length, 4);
  assert.deepEqual(feb21[0][0], { year: 2021, month: 2, day: 1, inMonth: true });
  assert.deepEqual(feb21[3][6], { year: 2021, month: 2, day: 28, inMonth: true });

  // Leap February 2024 includes the 29th.
  const feb24 = buildMonthMatrix(2024, 2).flat();
  assert.equal(feb24.filter((c) => c.inMonth).length, 29);
  assert.ok(feb24.some((c) => c.inMonth && c.day === 29));
});

test("month matrix invariants hold for every month across leap and century boundaries", () => {
  for (const year of [1900, 1901, 1999, 2000, 2020, 2023, 2024, 2026, 2100]) {
    for (let month = 1; month <= 12; month++) {
      const cells = buildMonthMatrix(year, month).flat();
      const n = daysInMonth(year, month);
      assert.equal(cells.length % 7, 0, `${year}-${month}: whole weeks`);
      assert.ok(cells.length / 7 >= 4 && cells.length / 7 <= 6, `${year}-${month}: 4-6 rows`);
      const inMonth = cells.filter((c) => c.inMonth);
      assert.equal(inMonth.length, n, `${year}-${month}: day count`);
      assert.deepEqual(inMonth.map((c) => c.day), Array.from({ length: n }, (_, i) => i + 1), `${year}-${month}: ordered days`);
      // Padding cells are the real neighbouring dates, in order.
      const firstIdx = cells.findIndex((c) => c.inMonth);
      assert.equal(firstIdx, (new Date(year, month - 1, 1).getDay() + 6) % 7, `${year}-${month}: offset`);
      for (let i = 0; i < cells.length; i++) {
        const expected = new Date(year, month - 1, i - firstIdx + 1);
        assert.equal(cells[i].year, expected.getFullYear());
        assert.equal(cells[i].month, expected.getMonth() + 1);
        assert.equal(cells[i].day, expected.getDate());
      }
    }
  }
});

test("datetime parts parse strictly with no Date rollover", () => {
  assert.deepEqual(parseLocalInputParts("2026-12-17T10:26:20"), {
    ymd: { year: 2026, month: 12, day: 17 }, hour: 10, minute: 26, second: 20,
  });
  assert.deepEqual(parseLocalInputParts("2026-12-17T10:26")?.second, 0);
  assert.ok(parseLocalInputParts("2024-02-29T00:00:00"), "leap day is valid");
  assert.equal(parseLocalInputParts("2023-02-29T00:00:00"), null);
  assert.equal(parseLocalInputParts("2026-02-30T00:00:00"), null);
  assert.equal(parseLocalInputParts("2026-04-31T00:00:00"), null);
  assert.equal(parseLocalInputParts("2026-00-10T00:00:00"), null);
  assert.equal(parseLocalInputParts("2026-13-10T00:00:00"), null);
  assert.equal(parseLocalInputParts("2026-12-00T00:00:00"), null);
  assert.equal(parseLocalInputParts("2026-12-17T24:00:00"), null);
  assert.equal(parseLocalInputParts("2026-12-17T10:60:00"), null);
  assert.equal(parseLocalInputParts("2026-12-17T10:26:60"), null);
  assert.equal(parseLocalInputParts("2026-12-17 10:26:20"), null);
  assert.equal(parseLocalInputParts("2026/12/17T10:26:20"), null);
  assert.equal(parseLocalInputParts("2026-2-1T1:2:3"), null);
  assert.equal(parseLocalInputParts(""), null);
  assert.equal(parseLocalInputParts("not-a-date"), null);
});

test("datetime parts format round-trips with zero padding", () => {
  assert.equal(
    formatLocalInputParts({ ymd: { year: 2026, month: 1, day: 2 }, hour: 3, minute: 4, second: 5 }),
    "2026-01-02T03:04:05",
  );
  assert.equal(
    formatLocalInputParts({ ymd: { year: 42, month: 12, day: 31 }, hour: 23, minute: 59, second: 59 }),
    "0042-12-31T23:59:59",
  );
  for (const s of ["2026-12-17T10:26:20", "2024-02-29T00:00:00", "0001-01-01T00:00:00"]) {
    assert.equal(formatLocalInputParts(parseLocalInputParts(s)), s);
  }
});

test("localDate keeps years 0-99 instead of remapping them to the 1900s", () => {
  const d42 = localDate({ year: 42, month: 1, day: 2 });
  assert.equal(d42.getFullYear(), 42);
  assert.equal(d42.getMonth(), 0);
  assert.equal(d42.getDate(), 2);
  const d1900 = localDate({ year: 1900, month: 3, day: 1 });
  assert.equal(d1900.getFullYear(), 1900);
  assert.equal(d1900.getMonth(), 2);
  assert.equal(d1900.getDate(), 1);
  const d2026 = localDate({ year: 2026, month: 12, day: 17 });
  assert.equal(d2026.getFullYear(), 2026);
  assert.equal(d2026.getMonth(), 11);
  assert.equal(d2026.getDate(), 17);
});
