/**
 * Running-sessions activity wiring pins: bus topic, store channel, dropdown rows,
 * attention-first ordering, trigger dot, server hook and API case.
 *
 * Run: node --test client/tests/running-menu-activity.test.mjs
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const entries = await readFile(new URL("../src/entries.tsx", import.meta.url), "utf8");
const topbar = await readFile(new URL("../src/topbar-running-sessions.tsx", import.meta.url), "utf8");
const store = await readFile(new URL("../src/store.ts", import.meta.url), "utf8");
const entry = await readFile(new URL("../src/entry.tsx", import.meta.url), "utf8");
const manifest = await readFile(new URL("../../index.ts", import.meta.url), "utf8");
const api = await readFile(new URL("../../server/api.ts", import.meta.url), "utf8");
const runningRoute = await readFile(new URL("../../../../app/api/agent/running/route.ts", import.meta.url), "utf8");
const broadcast = await readFile(new URL("../../../../lib/running-broadcast.ts", import.meta.url), "utf8");

test("总线：订阅 sm:run-activity / sm:handle-activity 并分发", () => {
  assert.match(entry, /"sm:session-created", "sm:session-activity", "sm:run-activity", "sm:handle-activity"/);
  assert.match(entry, /onRunActivityFrame\(frame\);/);
  assert.match(entry, /onHandleActivityFrame\(frame\);/);
  assert.match(entry, /@keyframes sm-breathe/);
});

test("store：活动帧走独立监听通道，不触发全局 emit", () => {
  assert.match(store, /export function useRunActivity\(\)/);
  assert.match(store, /function emitActivity\(\)/);
  assert.match(store, /export function onRunActivityFrame\(/);
  assert.match(store, /export async function refreshRunActivity\(/);
  assert.match(store, /activityString\(raw\.toolCommand\)/);
  const body = store.match(/export function onRunActivityFrame[\s\S]*?\n}/)?.[0] ?? "";
  assert.ok(body.length > 0);
  assert.match(body, /emitActivity\(\)/);
  assert.doesNotMatch(body, /\bemit\(\)/);
});

test("打开下拉：一次性拉 running + 活动快照（不轮询）", () => {
  assert.match(entries, /useEffect\(\(\) => \{ void refreshRunning\(\); void refreshRunActivity\(\); \}, \[\]\);/);
});

test("运行中段：待处理优先，其次最近活动", () => {
  assert.match(entries, /const aa = attentionOf\(a\) \? 1 : 0;/);
  assert.match(entries, /const bb = attentionOf\(b\) \? 1 : 0;/);
  assert.match(entries, /return aa !== bb \? bb - aa : byRecent\(a, b\);/);
});

test("行渲染：阶段 chip / 来源 chip / 待处理 / 输入 / 队列", () => {
  assert.match(entries, /data-sm-run-stage-chip=\{stage\}/);
  assert.match(entries, /color: ensureReadability\(tone\.color\)/);
  assert.match(entries, /stageLabel\(stage, activity\?\.tool, activity\?\.toolCommand\)/);
  assert.match(entries, /data-sm-run-origin=\{isRunning \? origin\?\.key : undefined\}/);
  assert.match(entries, /pendingHint\(activity\)/);
  assert.match(entries, /activity\?\.input/);
  assert.match(entries, /queueTexts\(activity\)/);
  assert.match(entries, /queuedCount\(activity\)/);
  // Second line always renders origin/time; cwd is optional.
  assert.match(entries, /\{x\.cwd && \(\s*<span style=\{\{ fontFamily: "var\(--font-mono\)"/);
});

test("运行帧：来源映射随帧落地（不只 id 集合）", () => {
  const hits = entries.split("applyRunningFrame(frame.runningSessionIds as string[], frame.runningSources as Record<string, string> | undefined)").length - 1;
  assert.equal(hits, 2, "both the boot-grace and the normal frame path must forward sources");
});

test("触发器：有待处理时琥珀呼吸点 + 可读 label", () => {
  for (const src of [entries, topbar]) {
    assert.match(src, /attention > 0 &&/);
    assert.match(src, /className="sm-breathe"/);
    assert.match(src, /sm\.needsYouCount/);
  }
});

test("i18n：新词条在 en / zh-TW / zh-CN 三处都有", () => {
  const count = (key) => manifest.split(`"${key}"`).length - 1;
  for (const key of ["sm.stage.awaiting", "sm.stage.thinking", "sm.origin.web", "sm.origin.sub", "sm.queued", "sm.needsYouCount"]) {
    assert.equal(count(key), 3, key);
  }
});

test("服务端接线：reconcile → 事件归约 → 结束清理", () => {
  assert.match(manifest, /beginRunActivityReconcile\(sid\);/);
  assert.match(manifest, /noteRunEvent\(sid, event\)/);
  assert.match(manifest, /endRunActivityReconcile\(sid\);/);
  assert.match(manifest, /onAgentSessionEnd\(/);
  assert.match(manifest, /dropRunActivity\(sid\)/);
  assert.match(manifest, /bindRunActivityPublisher\(publishToBus\)/);
  assert.match(manifest, /resetRunActivityBusState\(\)/);
});

test("API：run-activity 快照端点按运行集过滤", () => {
  assert.match(api, /case "run-activity": \{/);
  assert.match(api, /pruneRunActivities\(running\)/);
  assert.match(api, /activities: snapshotRunActivities\(\)/);
});

test("宿主活动通道：runningSources + handle 快照 + 实时帧", () => {
  assert.match(runningRoute, /runningSources: runningSources\(\)/);
  assert.match(runningRoute, /runActivity: getHandleActivityInfos\(\)/);
  assert.match(broadcast, /sm:handle-activity/);
  assert.match(broadcast, /subscribeHandleActivity/);
  assert.match(broadcast, /publishPageEventToBus\("running", \{ runningSessionIds: ids, runningSources: sources \}\)/);
});
