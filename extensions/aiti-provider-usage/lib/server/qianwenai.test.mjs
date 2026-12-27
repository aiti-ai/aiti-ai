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
  // Without a subscription start the window falls back to a nominal month so
  // the UI can still show a (time:…) ratio.
  assert.equal(monthly.windowMinutes, 30 * 24 * 60);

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

test("derives the monthly window length from the subscription cycle", () => {
  const reset = 1799510400;
  const start = reset - 30 * 24 * 3600 + 3600; // 29d23h cycle
  const report = normalizeQwenaiReport(
    {
      usage: { per1MonthUsedCredits: 10, per1MonthTotalCredits: 100, per1MonthResetTime: reset * 1000 },
      subscription: { specCode: "essential", startTime: start * 1000, endTime: reset * 1000 },
    },
    ctx,
  );
  assert.equal(report.buckets[0].windowMinutes, 30 * 24 * 60 - 60);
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
  // Fixed window lengths give the UI a time ratio next to the quota ratio.
  assert.deepEqual(
    report.buckets.map((bucket) => bucket.windowMinutes),
    [300, 7 * 24 * 60],
  );
});

test("notes a non-active subscription status", () => {
  const report = normalizeQwenaiReport({ usage: { per1MonthPercentage: 1 }, subscription: { status: "EXPIRED" } }, ctx);
  assert.match(report.notes?.[0] ?? "", /EXPIRED/);
});

test("rejects empty payloads", () => {
  assert.throws(() => normalizeQwenaiReport({}, ctx), /no Token Plan data/i);
});
const { collectFingerprintParts } = await import("./qianwenai-auth.ts");

test("collects Linux fingerprint inputs in the CLI's order", () => {
  const parts = collectFingerprintParts({
    platform: "linux",
    read: (file) => (file.endsWith("machine-id") ? "MACHINE-ID" : ""),
    exec: (cmd, args) => (cmd === "dmidecode" && args[1] === "product-uuid" ? "DMI-UUID" : ""),
    arch: () => "x86_64",
  });
  assert.deepEqual(parts, ["MACHINE-ID", "DMI-UUID", "x86_64"]);
});

test("collects win32 fingerprint inputs (ipconfig MAC stays out: CLI regex only matches colon form)", () => {
  const parts = collectFingerprintParts({
    platform: "win32",
    read: () => "",
    exec: (cmd, args) => {
      if (cmd === "reg") return "    MachineGuid    REG_SZ    1a2b3c4d";
      if (cmd === "wmic") return args[0] === "csproduct" ? "UUID=CS-UUID" : "ProcessorId=CPU-ID";
      if (cmd === "ipconfig") return "Physical Address. . . . . . . . . : 00-15-5D-01-02-03";
      return "";
    },
    arch: () => "x86_64",
  });
  assert.deepEqual(parts, ["1a2b3c4d", "CS-UUID", "CPU-ID", "x86_64"]);
});

test("collects darwin fingerprint inputs including a real MAC", () => {
  const parts = collectFingerprintParts({
    platform: "darwin",
    read: () => "",
    exec: (cmd, args) => {
      if (cmd === "ioreg") return '"IOPlatformUUID" = "PLAT-UUID"\n"IOPlatformSerialNumber" = "SERIAL"';
      if (cmd === "sysctl") return args[1] === "machdep.cpu.brand_string" ? "Apple M2" : "KERN-UUID";
      if (cmd === "ifconfig") return "ether 00:1a:2b:3c:4d:5e";
      return "";
    },
    arch: () => "arm64",
  });
  assert.deepEqual(parts, ["PLAT-UUID", "SERIAL", "Apple M2", "KERN-UUID", "00:1a:2b:3c:4d:5e", "arm64"]);
});

test("degrades to the arch segment when no platform source is available", () => {
  const parts = collectFingerprintParts({ platform: "freebsd", read: () => "", exec: () => "", arch: () => "x86_64" });
  assert.deepEqual(parts, ["x86_64"]);
});

const { parseDeviceTokenPayload } = await import("./qianwenai-auth.ts");

test("device-flow poll stays pending while the user has not authorized", () => {
  assert.deepEqual(parseDeviceTokenPayload({ Status: "authorization_pending" }), { status: "pending" });
  assert.deepEqual(parseDeviceTokenPayload({}), { status: "pending" });
  assert.deepEqual(parseDeviceTokenPayload({ Status: "slow_down" }), { status: "pending" });
});

test("device-flow poll reads the credential from Data.Credentials (official CLI shape)", () => {
  const result = parseDeviceTokenPayload({
    Status: "complete",
    Credentials: {
      AccessToken: "sk-console-token",
      ExpireTime: "2026-12-14 07:00:00",
      User: { Id: "42", AliyunId: "liyonggsg" },
    },
  });
  assert.equal(result.status, "complete");
  assert.equal(result.accessToken, "sk-console-token");
  assert.equal(result.user, "liyonggsg");
  assert.equal(result.expiresAt, new Date("2026-12-14T07:00:00").toISOString());
});

test("device-flow poll falls back to the organization label like the CLI", () => {
  const result = parseDeviceTokenPayload({ Status: "complete", Credentials: { AccessToken: "t", User: { Organization: "team-acct" } } });
  assert.equal(result.user, "team-acct");
});

test("device-flow poll accepts flat spellings and epoch expiries", () => {
  const flat = parseDeviceTokenPayload({ access_token: "flat-token", expires_at: "1799510400", user: { aliyunId: "u1" } });
  assert.equal(flat.accessToken, "flat-token");
  assert.equal(flat.user, "u1");
  assert.equal(flat.expiresAt, new Date(1799510400000).toISOString());
  const nested = parseDeviceTokenPayload({ credentials: { access_token: "nested-token", ExpireTime: 1799510400000 } });
  assert.equal(nested.accessToken, "nested-token");
  assert.equal(nested.expiresAt, new Date(1799510400000).toISOString());
});

test("device-flow poll reports denied/expired handshakes", () => {
  assert.deepEqual(parseDeviceTokenPayload({ Status: "access_denied" }), { status: "rejected" });
  assert.deepEqual(parseDeviceTokenPayload({ Status: "expired_token" }), { status: "rejected" });
});

test("device-flow poll surfaces a completed handshake that carried no token", () => {
  const result = parseDeviceTokenPayload({ Status: "complete", Credentials: {} });
  assert.equal(result.status, "complete");
  assert.equal(result.accessToken, undefined);
});
