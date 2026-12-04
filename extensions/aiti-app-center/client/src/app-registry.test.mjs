/**
 * aiti-app-center · app-registry 纯逻辑单测（分类解析链 / 形态自适应 / 搜索 / 钉住隐藏存储 / 卡片组装）。
 *
 * Run: node --experimental-strip-types --test pi-web-ext/aiti-app-center/client/src/app-registry.test.mjs
 *
 * 桩：window（事件记录）+ localStorage（内存 Map）——import 前就位（ext-float-dock-core.test.mjs 同范式）。
 */
import assert from "node:assert/strict";
import test from "node:test";

const store = new Map();
const dispatched = [];
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
globalThis.window = {
  dispatchEvent: (e) => { dispatched.push(e); return true; },
  addEventListener: () => {},
  removeEventListener: () => {},
};

const {
  DEFAULT_CATEGORY,
  FLAT_MODE_THRESHOLD,
  resolveCategory,
  isInternalCategory,
  categoryLabel,
  categorySortKey,
  viewMode,
  MORE_COLLAPSE_PINNED_ROWS, PINNED_CARD_MIN, PINNED_COL_GAP, pinnedGridColumns, pinnedRowsNeeded,
  matchApp,
  currentUiLocale,
  i18nTableFor,
  translateExtItemText,
  readPinned,
  writePinned,
  togglePinned,
  movePinned,
  readHidden,
  writeHidden,
  toggleHidden,
  hideApp,
  isToggleId,
  pruneToggleIds,
  splitByKind,
  extensionToggleGroups,
  hardDependents,
  disableExtension,
  buildApps,
  isWidgetEligible,
  movePinnedTo,
  filterShadowedByWidgets,
  normLabelKey,
} = await import("./app-registry.ts");

test("resolveCategory：条目级 → 扩展级 → 覆盖表 → 默认 other", () => {
  assert.equal(resolveCategory("code", "ai", "some-ext"), "code");
  assert.equal(resolveCategory(undefined, "ai", "some-ext"), "ai");
  assert.equal(resolveCategory(undefined, undefined, "session-manager"), "session"); // 覆盖表
  assert.equal(resolveCategory(undefined, undefined, "unknown-ext"), DEFAULT_CATEGORY);
  // 空白/空串标注视为未标注
  assert.equal(resolveCategory("  ", "", "unknown-ext"), DEFAULT_CATEGORY);
});

test("resolveCategory：非内部 id = 自定义分类原样透传", () => {
  assert.equal(resolveCategory("我的工具", undefined, "x"), "我的工具");
  assert.ok(!isInternalCategory("我的工具"));
  assert.ok(isInternalCategory("code"));
});

test("categoryLabel / categorySortKey：内部 i18n、自定义原文、内部序在前", () => {
  const t = (k) => ({ "cat.code": "代码与 Git", "cat.other": "其他" })[k] ?? k;
  assert.equal(categoryLabel("code", t), "代码与 Git");
  assert.equal(categoryLabel("其他分类", t), "其他分类");
  assert.ok(categorySortKey("session") < categorySortKey("other"));
  assert.ok(categorySortKey("other") < categorySortKey("我的工具"));
});

test("viewMode / pinned rows：形态自适应（v3.2 宽度自适应收起）", () => {
  assert.equal(viewMode(FLAT_MODE_THRESHOLD), "flat");
  assert.equal(viewMode(FLAT_MODE_THRESHOLD + 1), "two-segment");
  // 列数 = auto-fill minmax(64,1fr)+6 列距推导：floor((W+6)/70)；未测得宽度保守 1 列
  assert.equal(PINNED_CARD_MIN, 64);
  assert.equal(PINNED_COL_GAP, 6);
  assert.equal(pinnedGridColumns(0), 1);
  assert.equal(pinnedGridColumns(70), 1);
  assert.equal(pinnedGridColumns(140), 2);
  assert.equal(pinnedGridColumns(306), 4);
  // 行数 = floor(count/cols)（整行占满口径，末行未占满不计）；不足 MORE_COLLAPSE_PINNED_ROWS（2）整行 → 展开，≥ 2 整行 → 收起
  assert.equal(pinnedRowsNeeded(0, 306), 0);
  assert.equal(pinnedRowsNeeded(4, 306), 1); // 1 整行 → 展开（rows < 2）
  assert.equal(pinnedRowsNeeded(5, 306), 1); // 第 2 行仅 1 个（未占满）→ 仍算 1 整行 → 展开
  assert.equal(pinnedRowsNeeded(7, 306), 1); // 第 2 行 3/4 → 展开
  assert.equal(pinnedRowsNeeded(8, 306), 2); // 两行全满 → 收起
  assert.equal(pinnedRowsNeeded(9, 306), 2); // 2 整行 + 末行 1 个（不计）→ 收起
  assert.ok(pinnedRowsNeeded(8, 306) >= MORE_COLLAPSE_PINNED_ROWS);
});

test("matchApp：多词 AND、大小写不敏感、覆盖 keywords", () => {
  const app = { label: "扩展管理", extId: "aiti-extman", extName: "Extensions", keywords: ["插件"] };
  assert.equal(matchApp(app, ""), true);
  assert.equal(matchApp(app, "扩展"), true);
  assert.equal(matchApp(app, "extman"), true);
  assert.equal(matchApp(app, "EXT"), true);
  assert.equal(matchApp(app, "插件 管理"), true); // 多词 AND
  assert.equal(matchApp(app, "插件 不存在词"), false);
  assert.equal(matchApp(app, "zzz"), false);
});

test("钉住/隐藏存储：读写、幂等 toggle、上/下移、清空删 key", () => {
  assert.deepEqual(readPinned(), []);
  togglePinned("a:1");
  togglePinned("a:2");
  togglePinned("a:1"); // 幂等去钉
  assert.deepEqual(readPinned(), ["a:2"]);
  togglePinned("a:1");
  assert.deepEqual(readPinned(), ["a:2", "a:1"]);
  movePinned("a:1", -1); // 上移到首位
  assert.deepEqual(readPinned(), ["a:1", "a:2"]);
  movePinned("a:1", -1); // 越界 no-op
  assert.deepEqual(readPinned(), ["a:1", "a:2"]);
  writePinned([]);
  assert.deepEqual(readPinned(), []);
  assert.equal([...store.keys()].includes("pi:app-center:pinned:v1"), false); // 清空即删 key
  toggleHidden("a:9");
  assert.deepEqual(readHidden(), ["a:9"]);
  toggleHidden("a:9");
  assert.deepEqual(readHidden(), []);
});

test("buildApps：action 需 onClick / panel 不需 / dialogs 不收 / toggle 收 boolean features", () => {
  const exts = [
    { id: "ext-a", name: "A", category: "code", features: [{ id: "behavior.on", label: "开关甲", enabled: true }, { id: "cfg.s", type: "string", label: "配置", enabled: true, value: "x" }] },
    { id: "ext-b", name: "B", features: [{ id: "behavior.off", label: "开关乙", enabled: false }] },
  ];
  const slotItems = [
    { slot: "toolbar", id: "ext-a:btn", extId: "ext-a", meta: { label: "按钮甲", onClick: () => {} } },
    { slot: "toolbar", id: "ext-a:nop", extId: "ext-a", meta: { label: "自绘无 onClick" } }, // 滤除
    { slot: "rightFileDock", id: "ext-a:panel", extId: "ext-a", meta: { title: "面板甲" } }, // 无 onClick 也进
    { slot: "dialogs", id: "ext-a:dlg", extId: "ext-a", meta: { label: "弹窗", onClick: () => {} } }, // v1 不收
    { slot: "sidebarFooter", id: "ext-b:mgmt", extId: "ext-b", meta: { label: "管理甲", onClick: () => {} } },
  ];
  const apps = buildApps({ exts, slotItems, featureState: { "ext-b:behavior.off": false }, openPanel: () => {} });
  const byId = new Map(apps.map((a) => [a.id, a]));
  // action / panel / manage
  assert.ok(byId.has("action:ext-a:btn"));
  assert.equal(byId.get("action:ext-a:btn").category, "code"); // 条目级缺省 → 扩展级
  assert.ok(byId.has("panel:ext-a:panel"));
  assert.ok(byId.has("manage:ext-b:mgmt"));
  assert.ok(!byId.has("action:ext-a:nop"));
  assert.ok(![...byId.keys()].some((k) => k.includes("ext-a:dlg")));
  // toggles：boolean 两个都进；string 配置项不进
  assert.ok(byId.has("toggle:ext-a:behavior.on"));
  assert.ok(byId.has("toggle:ext-b:behavior.off"));
  assert.ok(![...byId.keys()].some((k) => k.startsWith("toggle:ext-a:cfg")));
  assert.equal(byId.get("toggle:ext-a:behavior.on").on, true);
  assert.equal(byId.get("toggle:ext-b:behavior.off").on, false);
  // feature 级 category 优先于扩展级
  const exts2 = [{ id: "ext-c", category: "system", features: [{ id: "f", label: "F", category: "debug", enabled: true }] }];
  const apps2 = buildApps({ exts: exts2, slotItems: [], featureState: {}, openPanel: () => {} });
  assert.equal(apps2[0].category, "debug");
  // panel run = openPanel 注入原语
  let opened = "";
  const apps3 = buildApps({ exts, slotItems: [slotItems[2]], featureState: {}, openPanel: (k) => { opened = k; } });
  apps3[0].run();
  assert.equal(opened, "ext-a:panel");
});

test("buildApps：扩展级 version/description/icon + feature description 透传到卡片（信息页数据源）", () => {
  const exts = [{
    id: "ext-d", name: "D", version: "1.2.3", description: "一行说明", icon: "icons/box.svg",
    features: [{ id: "f.on", label: "开关", description: "开关的说明", enabled: true }],
  }];
  const slotItems = [{ slot: "toolbar", id: "ext-d:btn", extId: "ext-d", meta: { label: "按钮", onClick: () => {}, icon: { svg: "<svg/>" } } }];
  const apps = buildApps({ exts, slotItems, featureState: {}, openPanel: () => {} });
  const action = apps.find((a) => a.kind === "action");
  const toggle = apps.find((a) => a.kind === "toggle");
  for (const a of [action, toggle]) {
    assert.equal(a.extVersion, "1.2.3");
    assert.equal(a.extDescription, "一行说明");
    assert.equal(a.extIcon, "icons/box.svg");
  }
  assert.equal(toggle.featureDescription, "开关的说明");
  assert.equal(action.featureDescription, undefined);
  assert.deepEqual(action.icon, { svg: "<svg/>" }); // 条目级 icon 优先于扩展级（卡片图标不变）
  // 未声明 description/version 的扩展：字段留空（信息页自行兜底）
  const bare = buildApps({ exts: [{ id: "ext-e", features: null }], slotItems: [], featureState: {}, openPanel: () => {} });
  assert.equal(bare.length, 0);
  const bare2 = buildApps({
    exts: [{ id: "ext-f", features: [{ id: "f", label: "F", enabled: false }] }],
    slotItems: [], featureState: {}, openPanel: () => {},
  });
  assert.equal(bare2[0].extDescription, undefined);
  assert.equal(bare2[0].extVersion, undefined);
});

test("buildApps：卡片图标回退链（条目 icon → 扩展级 icon → 去重落选卡继承）", () => {
  const icon = { svg: "<circle/>" };
  const exts = [{
    id: "ext-i", name: "I", icon: "icons/box.svg",
    features: [{ id: "f.on", label: "开关", enabled: true }],
  }];
  const slotItems = [
    { slot: "toolbar", id: "ext-i:with", extId: "ext-i", meta: { label: "有图", onClick: () => {}, icon } },
    { slot: "toolbar", id: "ext-i:without", extId: "ext-i", meta: { label: "无图", onClick: () => {} } },
  ];
  const byId = new Map(buildApps({ exts, slotItems, featureState: {}, openPanel: () => {} }).map((a) => [a.id, a]));
  assert.deepEqual(byId.get("action:ext-i:with").icon, icon);            // item icon wins
  assert.equal(byId.get("action:ext-i:without").icon, "icons/box.svg");  // falls back to ext icon
  assert.equal(byId.get("toggle:ext-i:f.on").icon, "icons/box.svg");     // toggle card gets ext icon

  // Same-label dedupe: the panel card wins the slot but inherits the toolbar card's icon.
  const dedup = buildApps({
    exts: [{ id: "ext-i", name: "I", icon: "icons/box.svg" }],
    slotItems: [
      { slot: "toolbar", id: "ext-i:ports", extId: "ext-i", meta: { label: "端口", onClick: () => {}, icon: "icons/globe.svg" } },
      { slot: "rightFileDock", id: "ext-i:ports", extId: "ext-i", meta: { title: "端口" } },
    ],
    featureState: {}, openPanel: () => {},
  });
  assert.equal(dedup.length, 1);
  assert.equal(dedup[0].kind, "panel"); // panel semantics still win
  assert.equal(dedup[0].icon, "icons/globe.svg"); // ...and inherit the dropped card's icon

  // A winning card that declares its own icon is never overwritten by the dropped one.
  const keep = buildApps({
    exts: [{ id: "ext-i", name: "I", icon: "icons/box.svg" }],
    slotItems: [
      { slot: "toolbar", id: "ext-i:mail", extId: "ext-i", meta: { label: "邮件", onClick: () => {}, icon: "icons/old.svg" } },
      { slot: "rightFileDock", id: "ext-i:mail", extId: "ext-i", meta: { title: "邮件", icon: "icons/new.svg" } },
    ],
    featureState: {}, openPanel: () => {},
  });
  assert.equal(keep[0].kind, "panel");
  assert.equal(keep[0].icon, "icons/new.svg");
});

test("INTERNAL_CATEGORIES: host category sorts first (host builtin cards; ⋯→app-center plan 2026-12-03)", () => {
  assert.ok(isInternalCategory("host"));
  assert.ok(categorySortKey("host") < categorySortKey("session"));
  const t = (k) => ({ "cat.host": "Host" })[k] ?? k;
  assert.equal(categoryLabel("host", t), "Host");
});

test("buildApps barId: toolbar action cards own it / dedupe winner inherits / other slots absent (plan A1)", () => {
  const single = buildApps({
    exts: [{ id: "ext-a", name: "A", category: "code" }],
    slotItems: [
      { slot: "toolbar", id: "ext-a:btn", extId: "ext-a", meta: { label: "按钮甲", onClick: () => {} } },
      { slot: "commands", id: "ext-a:cmd", extId: "ext-a", meta: { label: "命令甲", onClick: () => {} } },
      { slot: "sidebarFooter", id: "ext-a:mgmt", extId: "ext-a", meta: { label: "管理甲", onClick: () => {} } },
      { slot: "rightFileDock", id: "ext-a:panel", extId: "ext-a", meta: { title: "面板甲" } },
    ],
    featureState: {}, openPanel: () => {},
  });
  const byId = new Map(single.map((a) => [a.id, a]));
  assert.equal(byId.get("action:ext-a:btn").barId, "ext-a:btn");   // toolbar action card = own composite id
  assert.equal(byId.get("action:ext-a:cmd").barId, undefined);      // commands slot: no bar button
  assert.equal(byId.get("manage:ext-a:mgmt").barId, undefined);     // sidebarFooter slot: no bar button
  assert.equal(byId.get("panel:ext-a:panel").barId, undefined);     // pure panel card: no bar button

  // Same-label dedupe (panel card wins): the winner inherits the dropped action card's
  // composite id, so pinning the winner still puts a button on the bar (plan A1).
  const dedup = buildApps({
    exts: [{ id: "ext-b", name: "B" }],
    slotItems: [
      { slot: "toolbar", id: "ext-b:toolbar-open", extId: "ext-b", meta: { label: "端口", onClick: () => {} } },
      { slot: "rightFileDock", id: "ext-b:panel", extId: "ext-b", meta: { title: "端口" } },
    ],
    featureState: {}, openPanel: () => {},
  });
  assert.equal(dedup.length, 1);
  assert.equal(dedup[0].kind, "panel");
  assert.equal(dedup[0].id, "panel:ext-b:panel");
  assert.equal(dedup[0].barId, "ext-b:toolbar-open");
});

test("buildApps + matchApp：跨语言搜索（en UI 下中文词也命中 label / toggle / 扩展名）", () => {
  const exts = [{
    id: "service-tunnels", name: "服务隧道",
    ui: { i18n: {
      en: { "ext.displayName": "Service Tunnels", "st.ports.label": "Service ports" },
      "zh-CN": { "ext.displayName": "服务隧道", "st.ports.label": "服务端口" },
    } },
    features: [{ id: "tunnel.on", label: "i18n:feat.tunnel.on", enabled: true }],
  }];
  const slotItems = [{ slot: "toolbar", id: "service-tunnels:ports", extId: "service-tunnels", meta: { label: "i18n:st.ports.label", onClick: () => {} } }];
  // Same feature label in both tables (separate ext so the toggle card is not deduped away).
  const ttsExt = {
    id: "speek", name: "语音朗读",
    ui: { i18n: {
      en: { "ext.displayName": "AI Read Aloud", "feat.tts.local": "Local TTS engine" },
      "zh-CN": { "ext.displayName": "AI 语音朗读", "feat.tts.local": "本地 TTS 引擎" },
    } },
    features: [{ id: "tts.local", label: "i18n:feat.tts.local", enabled: false }],
  };
  const apps = buildApps({ exts: [...exts, ttsExt], slotItems, featureState: {}, openPanel: () => {}, locale: "en" });
  const ports = apps.find((a) => a.id === "action:service-tunnels:ports");
  assert.equal(ports.label, "Service ports");          // display stays single-locale
  assert.equal(ports.extName, "Service Tunnels");
  assert.ok(matchApp(ports, "服务端口"));                // zh label spelling
  assert.ok(matchApp(ports, "service ports"));          // en label spelling
  assert.ok(matchApp(ports, "服务隧道"));                // zh ext display name
  assert.ok(matchApp(ports, "service tunnels"));
  const toggle = apps.find((a) => a.kind === "toggle" && a.extId === "speek");
  assert.equal(toggle.label, "Local TTS engine");
  assert.ok(matchApp(toggle, "本地 TTS"));                // zh feature label spelling
  assert.ok(matchApp(toggle, "语音朗读"));                // zh ext display name
});

test("splitByKind：应用视图（action/panel/manage）与开关视图（toggle）分置", () => {
  const apps = [
    { id: "action:a", kind: "action" }, { id: "toggle:b", kind: "toggle" },
    { id: "panel:c", kind: "panel" }, { id: "manage:d", kind: "manage" }, { id: "toggle:e", kind: "toggle" },
  ];
  const { entries, toggles } = splitByKind(apps);
  assert.deepEqual(entries.map((a) => a.id), ["action:a", "panel:c", "manage:d"]);
  assert.deepEqual(toggles.map((a) => a.id), ["toggle:b", "toggle:e"]);
  assert.ok(toggles.every((a) => isToggleId(a.id)));
  assert.ok(entries.every((a) => !isToggleId(a.id)));
  assert.deepEqual(splitByKind([]), { entries: [], toggles: [] });
});

test("extensionToggleGroups：按来源扩展分组（组序按扩展名、组内保持声明序）", () => {
  const apps = [
    { id: "toggle:zeta:f1", kind: "toggle", extId: "zeta", extName: "Zeta", extIcon: "icons/z.svg", label: "Z1" },
    { id: "toggle:alpha:f1", kind: "toggle", extId: "alpha", extName: "Alpha", label: "A1" },
    { id: "action:x", kind: "action", extId: "alpha", extName: "Alpha", label: "不分组" },
    { id: "toggle:alpha:f2", kind: "toggle", extId: "alpha", extName: "Alpha", label: "A2" },
    { id: "toggle:nov", kind: "toggle", extId: "nov", label: "N" },
  ];
  const groups = extensionToggleGroups(apps);
  assert.deepEqual(groups.map((g) => g.extId), ["alpha", "nov", "zeta"]);
  assert.deepEqual(groups[0].apps.map((a) => a.label), ["A1", "A2"]); // 声明序，非按 label 排序
  assert.equal(groups[0].extIcon, undefined);
  assert.equal(groups[2].extIcon, "icons/z.svg");
  assert.equal(groups[1].extName, undefined); // 缺 extName 时按 extId 定序
  assert.deepEqual(extensionToggleGroups([]), []);
});

test("hardDependents：id 精确 / 能力前缀（. 与 :）/ provides 能力名 三种命中口径", () => {
  const exts = [
    { id: "aiti-float", name: "Float", provides: ["dockstack", "aiti-float.dockstack"], dependsOn: ["aiti-float"] }, // 自身依赖不算
    { id: "session-manager", name: "Sessions", dependsOn: ["aiti-float.dockstack"] },   // 能力前缀
    { id: "aiti-app-center", name: "App Center", dependsOn: ["aiti-float:dockstack"] }, // 冒号形态
    { id: "aiti-folder", name: "Folder", dependsOn: ["aiti-float"] },                   // 扩展本名
    { id: "aiti-x", name: "X", dependsOn: ["dockstack"] },                              // provides 能力名
    { id: "aiti-y", name: "X", dependsOn: ["aiti-float.dockstack"] },                   // 展示名去重
    { id: "demo", name: "Demo", dependsOn: ["service-tunnels.tunnels", "unrelated"] },  // 不命中
  ];
  assert.deepEqual(hardDependents(exts, "aiti-float"), ["App Center", "Folder", "Sessions", "X"]);
  assert.deepEqual(hardDependents(exts, "demo"), []);
  assert.deepEqual(hardDependents(exts, "unregistered"), []);
  assert.deepEqual(hardDependents([], "aiti-float"), []);
});

test("pruneToggleIds：一次性清洗 v1 残留 toggle 记录，干净时零写入（幂等）", () => {
  writePinned(["action:a", "toggle:b:f", "panel:c"]);
  writeHidden(["toggle:d:f"]);
  assert.equal(isToggleId("toggle:b:f"), true);
  assert.equal(pruneToggleIds(), 2);
  assert.deepEqual(readPinned(), ["action:a", "panel:c"]);
  assert.deepEqual(readHidden(), []);
  assert.equal(store.has("pi:app-center:hidden:v1"), false); // 清空即删 key

  const writes = [];
  const real = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => real.getItem(k),
    setItem: (k, v) => { writes.push(k); real.setItem(k, v); },
    removeItem: (k) => { writes.push(k); real.removeItem(k); },
  };
  try {
    assert.equal(pruneToggleIds(), 0);
    assert.deepEqual(writes, []); // 无残留 → 不写、不广播
  } finally {
    globalThis.localStorage = real;
  }
  writePinned([]);
});

test("hideApp：追加写语义（幂等，不翻转）——与恢复区 toggleHidden 区分", () => {
  dispatched.length = 0;
  hideApp("panel:x");
  assert.deepEqual(readHidden(), ["panel:x"]);
  hideApp("panel:x");
  assert.deepEqual(readHidden(), ["panel:x"]);
  assert.equal(dispatched.length, 1); // 第二次命中已存在 → 零写入零广播
  dispatched.length = 0;
  toggleHidden("panel:x"); // 恢复区翻转语义仍可拔除
  assert.deepEqual(readHidden(), []);
});


test("panel 卡 run 用宿主全序 id（裸注册 id 补 extId 前缀——present 状态机按全 key 寻址）", () => {
  const opened = [];
  const apps = buildApps({
    exts: [{ id: "sm", name: "SM" }, { id: "ed", name: "ED" }],
    slotItems: [
      { slot: "rightFileDock", id: "panel", extId: "sm", meta: { title: "All Sessions" } },
      { slot: "rightFileDock", id: "file:/tmp/a.png", extId: "ed", meta: { title: "图片预览" } },
      { slot: "rightFileDock", id: "sm:namespaced", extId: "sm", meta: { title: "已带前缀" } },
    ],
    featureState: {},
    openPanel: (k) => opened.push(k),
  });
  const panelCards = apps.filter((a) => a.kind === "panel");
  assert.deepEqual(panelCards.map((a) => a.id), ["panel:sm:panel", "panel:ed:file:/tmp/a.png", "panel:sm:namespaced"]);
  panelCards.forEach((a) => a.run());
  assert.deepEqual(opened, ["sm:panel", "ed:file:/tmp/a.png", "sm:namespaced"]);
});

test("跨 kind 同扩展同名去重：动作卡 + 面板卡并存时保留面板卡；不同名共存", () => {
  const apps = buildApps({
    exts: [{ id: "sched", name: "Sched" }],
    slotItems: [
      { slot: "toolbar", id: "sched-open", extId: "sched", meta: { label: "调度", onClick: () => {} } },
      { slot: "rightFileDock", id: "panel", extId: "sched", meta: { title: "调度" } },
      { slot: "toolbar", id: "other", extId: "sched", meta: { label: "别的功能", onClick: () => {} } },
    ],
    featureState: {},
    openPanel: () => {},
  });
  const sched = apps.filter((a) => a.label === "调度");
  assert.equal(sched.length, 1, "同扩展同名只留一张卡");
  assert.equal(sched[0].kind, "panel", "保留面板卡");
  assert.ok(apps.some((a) => a.label === "别的功能"), "不同名动作卡不受影响");
  // 位置稳定：调度卡仍在调度动作卡最初出现的位置（同扩展条目相对序保持）
  assert.ok(apps.indexOf(sched[0]) < apps.findIndex((a) => a.label === "别的功能"));
});

test("两个扩展都注册裸 id panel 时不再互相吞卡（seen 按全 id 去重）", () => {
  const apps = buildApps({
    exts: [{ id: "a1" }, { id: "a2" }],
    slotItems: [
      { slot: "rightFileDock", id: "panel", extId: "a1", meta: { title: "甲面板" } },
      { slot: "rightFileDock", id: "panel", extId: "a2", meta: { title: "乙面板" } },
    ],
    featureState: {},
    openPanel: () => {},
  });
  assert.equal(apps.filter((a) => a.kind === "panel").length, 2, "两卡都出现");
});


test("静态面板条目不进卡（声明标记打不中 dock key = 死卡）", () => {
  const apps = buildApps({
    exts: [{ id: "ed", name: "ED" }],
    slotItems: [
      { slot: "rightFileDock", id: "file", extId: "ed", static: true, meta: { title: "文件" } },
      { slot: "rightFileDock", id: "image-preview", extId: "ed", meta: { title: "图片预览" } },
    ],
    featureState: {},
    openPanel: () => {},
  });
  assert.ok(!apps.some((a) => a.label === "文件" && a.kind === "panel"), "静态死卡不出现");
  assert.ok(apps.some((a) => a.label === "图片预览"), "动态面板卡保留");
});

test("translateExtItemText：i18n: 前缀级联（当前 locale → 短码 → en → 首表）/缺键回退裸 key/无前缀透传", () => {
  const ui18n = {
    "zh-CN": { "ext.shortLabel": "扩展", "only.zh": "仅中文" },
    en: { "ext.shortLabel": "Exts", "only.en": "EN only" },
  };
  assert.equal(translateExtItemText("aiti-extman", "i18n:ext.shortLabel", ui18n, "zh-CN"), "扩展");
  assert.equal(translateExtItemText("aiti-extman", "i18n:ext.shortLabel", ui18n, "en"), "Exts");
  // zh-TW：无 zh-TW 表 → zh-CN 兜底（同为 zh 语族；扩展只发 en + zh-CN）
  assert.equal(translateExtItemText("aiti-extman", "i18n:ext.shortLabel", ui18n, "zh-TW"), "扩展");
  // 命中表里缺键 → 裸 key（en 表命中但无 only.zh）
  assert.equal(translateExtItemText("aiti-extman", "i18n:only.zh", ui18n, "en"), "only.zh");
  // en 无表时末位兜底 = 首表（zh-CN）
  const zhOnly = { "zh-CN": { "k": "只有中文" } };
  assert.equal(translateExtItemText("x", "i18n:k", zhOnly, "en"), "只有中文");
  // 短码表直接命中
  const withZh = { ...ui18n, zh: { "zh.only": "短码命中" } };
  assert.equal(translateExtItemText("x", "i18n:zh.only", withZh, "zh-TW"), "短码命中");
  assert.deepEqual(i18nTableFor(withZh, "zh"), withZh.zh);
  // 缺键 → 裸 key；缺表 → 裸 key
  assert.equal(translateExtItemText("aiti-extman", "i18n:nope", ui18n, "zh-CN"), "nope");
  assert.equal(translateExtItemText("aiti-extman", "i18n:ext.shortLabel", undefined, "zh-CN"), "ext.shortLabel");
  // 无前缀 / 无 extId / 空文案
  assert.equal(translateExtItemText("x", "普通文案", ui18n, "zh-CN"), "普通文案");
  assert.equal(translateExtItemText(undefined, "i18n:ext.shortLabel", ui18n, "zh-CN"), "i18n:ext.shortLabel");
  assert.equal(translateExtItemText("x", "", ui18n, "zh-CN"), "");
  assert.equal(translateExtItemText("x", undefined, ui18n, "zh-CN"), "");
  assert.deepEqual(i18nTableFor(undefined, "zh-CN"), {});
});

test("matchApp：拼音索引 + 连写宽松 + 错字容忍（extman 同款，2026-11-15 对齐）", () => {
  const app = { label: "服务隧道", extId: "service-tunnels", extName: "Service Tunnels", keywords: [], pinyin: "fuwusuidao fst" };
  assert.ok(matchApp(app, "fuwusuidao"), "全拼连写命中 pinyin hay");
  assert.ok(matchApp(app, "fuwu suidao"), "拼音分词连写宽松（qNorm 去空格）");
  assert.ok(matchApp(app, "fst"), "首字母命中");
  assert.ok(matchApp(app, "fuwusuida"), "拼音尾字符缺失在错字容忍内（8字允1错）");
  assert.ok(matchApp(app, "服务"), "中文词命中 label");
  assert.ok(!matchApp(app, "helloworld"), "完全无关词不命中（错字容忍不误报）");
  // cards without a pinyin field: concatenation/typo matching still applies to the rest of the hay (safe degradation)
  const noPinyin = { label: "服务隧道", extId: "service-tunnels", extName: "Service Tunnels", keywords: [] };
  assert.ok(matchApp(noPinyin, "servcie"), "错字容忍：英文 label 错字命中（无 pinyin 也可用）");
  assert.ok(matchApp(noPinyin, "tunnels service"), "双语名分词 AND 命中");
});

test("currentUiLocale：pi-locale 读取 + 非法值/缺省回退 en", () => {
  store.set("pi-locale", "zh-CN");
  assert.equal(currentUiLocale(), "zh-CN");
  store.set("pi-locale", "fr");
  assert.equal(currentUiLocale(), "en");
  store.delete("pi-locale");
  assert.equal(currentUiLocale(), "en");
});

test("buildApps：静态条目 i18n: 标签解析（label 优先 title 兜底）+ toggle feature label + locale 参数", () => {
  const exts = [
    {
      id: "extman", name: "ExtMan", category: "system",
      ui: { i18n: { "zh-CN": { "ext.shortLabel": "扩展", "ext.title": "扩展管理" }, en: { "ext.shortLabel": "Exts" } } },
    },
    { id: "plain", features: [{ id: "f.on", label: "i18n:feat.on", enabled: true }] },
  ];
  exts[1].ui = { i18n: { "zh-CN": { "feat.on": "开关甲" }, en: { "feat.on": "Toggle A" } } };
  const slotItems = [
    { slot: "sidebarFooter", id: "extman:open", extId: "extman", meta: { label: "i18n:ext.shortLabel", onClick: () => {} } },
    { slot: "toolbar", id: "extman:notitle", extId: "extman", meta: { title: "i18n:ext.title", onClick: () => {} } }, // 无 label → title 兑底
    { slot: "toolbar", id: "extman:raw", extId: "extman", meta: { label: "原文案", onClick: () => {} } }, // 无前缀透传
  ];
  const zh = buildApps({ exts, slotItems, featureState: { "plain:f.on": true }, openPanel: () => {}, locale: "zh-CN" });
  const byId = new Map(zh.map((a) => [a.id, a]));
  assert.equal(byId.get("manage:extman:open").label, "扩展");
  assert.equal(byId.get("action:extman:notitle").label, "扩展管理"); // label 缺 → title 译后兑底
  assert.equal(byId.get("action:extman:raw").label, "原文案");
  assert.equal(byId.get("toggle:plain:f.on").label, "开关甲");
  const en = buildApps({ exts, slotItems, featureState: {}, openPanel: () => {}, locale: "en" });
  const enById = new Map(en.map((a) => [a.id, a]));
  assert.equal(enById.get("manage:extman:open").label, "Exts");
  assert.equal(enById.get("action:extman:notitle").label, "ext.title"); // en 缺键 → 裸 key（与宿主同）
  // 缺 locale 参数 → 现读 pi-locale（测试桩 localStorage）
  store.set("pi-locale", "zh-CN");
  const auto = buildApps({ exts, slotItems: [slotItems[0]], featureState: {}, openPanel: () => {} });
  assert.equal(auto[0].label, "扩展");
  store.delete("pi-locale");
});

test("disableExtension：ops 请求形态 + HTTP 200 里的 body.error 也算失败", async () => {
  const calls = [];
  let next = { ok: true, status: 200, body: {} };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init, body: init && JSON.parse(init.body) });
    return { ok: next.ok, status: next.status, json: async () => next.body };
  };
  try {
    next = { ok: true, status: 200, body: { ok: true, extensions: {} } };
    assert.deepEqual(await disableExtension((p) => "/base" + p, "aiti-demo"), { ok: true });
    assert.deepEqual(calls[0], {
      url: "/base/api/extensions/aiti-extman/ops",
      init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "disable", id: "aiti-demo" }) },
      body: { action: "disable", id: "aiti-demo" },
    });
    next = { ok: true, status: 200, body: { error: "有硬依赖者：Sessions" } };
    assert.deepEqual(await disableExtension((p) => p, "aiti-demo"), { ok: false, error: "有硬依赖者：Sessions" });
    next = { ok: false, status: 500, body: {} };
    assert.deepEqual(await disableExtension((p) => p, "aiti-demo"), { ok: false, error: "HTTP 500" });
    globalThis.fetch = async () => { throw new Error("network down"); };
    assert.deepEqual(await disableExtension((p) => p, "aiti-demo"), { ok: false, error: "network down" });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("isWidgetEligible: any self-drawn entry (rev 2 — live icon wins over static)", async () => {
  assert.equal(isWidgetEligible({ render: () => {}, meta: {} }), true, "self-drawn, no onClick → widget card");
  assert.equal(isWidgetEligible({ render: () => {}, meta: { onClick: () => {} } }), true, "self-drawn WITH onClick → widget card too (live icon keeps state colors); the static action card yields at merge");
  assert.equal(isWidgetEligible({ meta: { onClick: () => {} } }), false, "declarative (no render) → action card path");
  assert.equal(isWidgetEligible(null), false);
  assert.equal(isWidgetEligible(undefined), false);
  // splitByKind routes widget cards to the entries side (they behave like action cards).
  const { splitByKind } = await import("./app-registry.ts");
  const apps = [
    { id: "widget:a:b", kind: "widget" },
    { id: "toggle:x:y", kind: "toggle" },
    { id: "action:z:w", kind: "action" },
  ];
  const split = splitByKind(apps);
  assert.equal(split.entries.length, 2);
  assert.equal(split.toggles.length, 1);
});

test("buildApps same-label dedupe is case/space-insensitive (All sessions vs All Sessions)", () => {
  // session-manager surfaces the same feature from two slots with different label casing;
  // case-sensitive keys let both through and the panel card never absorbed the action card.
  const apps = buildApps({
    exts: [{ id: "session-manager", name: "Session Manager" }],
    slotItems: [
      { slot: "toolbar", id: "session-manager:sessions", extId: "session-manager", meta: { label: "All sessions", onClick: () => {}, icon: "icons/msg.svg" } },
      { slot: "rightFileDock", id: "session-manager:panel", extId: "session-manager", meta: { title: "All Sessions" } },
    ],
    featureState: {}, openPanel: () => {},
  });
  assert.equal(apps.length, 1, "one card for the same feature");
  assert.equal(apps[0].kind, "panel", "panel semantics win");
  assert.equal(apps[0].id, "panel:session-manager:panel");
  assert.equal(apps[0].icon, "icons/msg.svg", "winner inherits the dropped card's icon");
  // Different features (different labels) are never merged.
  const two = buildApps({
    exts: [{ id: "ext-x", name: "X" }],
    slotItems: [
      { slot: "toolbar", id: "ext-x:a", extId: "ext-x", meta: { label: "Archive view", onClick: () => {} } },
      { slot: "rightFileDock", id: "ext-x:b", extId: "ext-x", meta: { title: "External Sessions" } },
    ],
    featureState: {}, openPanel: () => {},
  });
  assert.equal(two.length, 2);
});

test("filterShadowedByWidgets: same-ext same-label cards yield to the live widget card", () => {
  const widgets = [
    { id: "widget:aiti-git-trace:aiti-git-trace-watch", kind: "widget", extId: "aiti-git-trace", label: "Watch" },
    { id: "widget:aiti-pair:pair", kind: "widget", extId: "aiti-pair", label: "Device pairing" },
  ];
  const base = [
    { id: "panel:aiti-git-trace:watch", kind: "panel", extId: "aiti-git-trace", label: "Watch" },          // same ext + label → yields
    { id: "panel:aiti-git-trace:timeline", kind: "panel", extId: "aiti-git-trace", label: "Timeline" },     // different label → stays
    { id: "panel:aiti-pair:pair", kind: "panel", extId: "aiti-pair", label: "Device pairing" },             // same composite → yields
    { id: "panel:aiti-devtools:main", kind: "panel", extId: "aiti-devtools", label: "Watch" },              // different ext, same label → stays
    { id: "toggle:ext-a:f", kind: "toggle", extId: "aiti-git-trace", label: "Watch" },                      // toggles never yield
  ];
  const out = filterShadowedByWidgets(base, widgets);
  const ids = out.map((a) => a.id);
  assert.ok(!ids.includes("panel:aiti-git-trace:watch"), "same-ext same-label panel yields");
  assert.ok(!ids.includes("panel:aiti-pair:pair"), "same composite panel yields");
  assert.ok(ids.includes("panel:aiti-git-trace:timeline"), "different label stays");
  assert.ok(ids.includes("panel:aiti-devtools:main"), "cross-extension same-label stays");
  assert.ok(ids.includes("toggle:ext-a:f"), "toggle cards never yield");
  assert.equal(normLabelKey("All  Sessions "), "all sessions", "case/space-insensitive key");
});

test("movePinnedTo: drag-drop reorder within the pinned order (idempotent-safe)", () => {
  writePinned(["a", "b", "c"]);
  movePinnedTo("a", "c"); // a moves onto c's slot → b, c, a
  assert.deepEqual(readPinned(), ["b", "c", "a"]);
  movePinnedTo("a", "a"); // same position → no-op
  assert.deepEqual(readPinned(), ["b", "c", "a"]);
  movePinnedTo("ghost", "b"); // unknown id → no-op
  assert.deepEqual(readPinned(), ["b", "c", "a"]);
  movePinnedTo("b", "ghost"); // unknown target → no-op
  assert.deepEqual(readPinned(), ["b", "c", "a"]);
  writePinned([]);
});
