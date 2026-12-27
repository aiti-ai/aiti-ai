/**
 * aiti-qoder-agent — 模型身份与新建页默认项单测。
 *
 * 钉死两件事（bug：new session 的模型永远默认 auto）：
 *  1. qodercli 帧回报的是 display_name（"Qwen3.8-Flash"）而非目录 key（"qfmodel"）——
 *     persistModelState 写状态前必须归一，否则 last-used KV 是废值；
 *  2. 新建页默认项 = 宿主取静态目录 list[0]，所以 qoderStaticCatalog 必须把上次使用的
 *     模型置顶；老版本写下的 label 形态 KV 也要能命中（不再落回目录首行 auto）。
 *
 * Run: node scripts/test-web-ext.mjs --only aiti-qoder-agent
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

const stateDir = mkdtempSync(join(tmpdir(), "qoder-model-state-"));
process.env.EXT_MODEL_STATE_DIR = stateDir;
// pi 目录恒空：只测外部（qoder）目录自身的排序
process.env.PI_MODELS_CONFIG_PATH = join(stateDir, "no-models.json");

const { QoderHandle, qoderStaticCatalog, resolveCatalogEntry } = await import("./index.ts");
const {
  readExtModelState, readAgentLastUsedModel, resetAgentLastModelCacheForTests,
} = await import("@aiti-ai/ext-shared/ext-model-state");

const STATE_KEY = "qoder-cn"; // variant "cn" 的状态命名空间（见 variants.ts）

function fakeClient() {
  return {
    listModels: async () => [
      { key: "auto", display_name: "Auto", enable: true },
      { key: "qmodel_38max", display_name: "Qwen3.8-Max", enable: true },
      { key: "qfmodel", display_name: "Qwen3.8-Flash", enable: true },
      // Server-disabled (enable:false) rows are no longer filtered — keep them flagged
      // disabled, the host renders them greyed
      { key: "hidden", display_name: "Hidden", enable: false },
    ],
  };
}

function makeHandle() {
  const stdout = new PassThrough();
  // dispose() kills and waits for "exit" (1s SIGKILL fallback): the fake child must
  // emit it, or every test burns the full grace period.
  const exitListeners = [];
  let killed = false;
  const child = {
    stdout,
    stderr: { on() {} },
    stdin: { write: () => true, writable: true, on() {} },
    once(ev, cb) {
      if (ev !== "exit") return;
      if (killed) queueMicrotask(cb);
      else exitListeners.push(cb);
    },
    kill() { killed = true; for (const cb of exitListeners.splice(0)) queueMicrotask(cb); },
    exitCode: null,
  };
  return new QoderHandle(`qodercn:sess-${Math.random().toString(36).slice(2)}`, child, fakeClient(), "/tmp", "cn");
}

function writeLastModelKV(selected) {
  const dir = join(stateDir, STATE_KEY);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "_last-model.json"), JSON.stringify({ agentKey: STATE_KEY, selected }));
  resetAgentLastModelCacheForTests();
}

test("resolveCatalogEntry: id 精确优先，label 大小写兜底，未命中返 null", () => {
  const models = [
    { id: "auto", provider: "qoder", label: "Auto", source: "ext" },
    { id: "qfmodel", provider: "qoder", label: "Qwen3.8-Flash", source: "ext" },
  ];
  assert.equal(resolveCatalogEntry(models, { id: "qfmodel" })?.label, "Qwen3.8-Flash", "id 命中");
  assert.equal(resolveCatalogEntry(models, { id: "Qwen3.8-Flash" })?.id, "qfmodel", "label 命中");
  assert.equal(resolveCatalogEntry(models, { id: "qwen3.8-flash" })?.id, "qfmodel", "label 大小写不敏感");
  assert.equal(resolveCatalogEntry(models, { id: "nope" }), null);
  assert.equal(resolveCatalogEntry(models, null), null);
});

test("persistModelState: CLI 回报 display_name 也写目录 key", async () => {
  resetAgentLastModelCacheForTests();
  const h = makeHandle();
  h.model = { id: "Qwen3.8-Flash", provider: "qoder" }; // trackModel 收到的原始帧值
  await h.persistModelState();
  assert.equal(h.model.id, "qfmodel", "当前模型归一到目录 key（provider 不变）");
  assert.equal(h.model.provider, "qoder");
  const st = await readExtModelState(STATE_KEY, h.id);
  assert.equal(st?.selected?.id, "qfmodel", "会话状态文件写归一后的 key");
  assert.equal((await readAgentLastUsedModel(STATE_KEY))?.id, "qfmodel", "agent 级 last-used KV 同步归一");
});

test("persistModelState: 目录外的模型名原样保留（不猜、不合成）", async () => {
  resetAgentLastModelCacheForTests();
  const h = makeHandle();
  h.model = { id: "Some-New-Model", provider: "qoder" };
  await h.persistModelState();
  assert.equal(h.model.id, "Some-New-Model", "目录未命中时保持原值");
  assert.equal((await readAgentLastUsedModel(STATE_KEY))?.id, "Some-New-Model");
});

test("qoderStaticCatalog: 上次使用的模型置顶（新建页默认项）", async () => {
  writeLastModelKV({ id: "qfmodel", provider: "qoder" });
  const list = await qoderStaticCatalog(fakeClient(), STATE_KEY);
  assert.deepEqual(list.map((m) => m.id), ["qfmodel", "auto", "qmodel_38max", "hidden"], "last-used promoted; disabled rows stay at the catalog tail (no longer filtered)");
});

test("qoderStaticCatalog: 存量 label 形态的 KV 同样置顶（老版本写坏的状态不再退化 auto）", async () => {
  writeLastModelKV({ id: "Qwen3.8-Flash", provider: "qoder" });
  const list = await qoderStaticCatalog(fakeClient(), STATE_KEY);
  assert.equal(list[0].id, "qfmodel", "默认项 = 上次使用的模型，而不是目录首行 auto");
});

test("qoderStaticCatalog: 无 last-used 时保持目录原序", async () => {
  rmSync(join(stateDir, STATE_KEY, "_last-model.json"), { force: true });
  resetAgentLastModelCacheForTests();
  const list = await qoderStaticCatalog(fakeClient(), STATE_KEY);
  assert.deepEqual(list.map((m) => m.id), ["auto", "qmodel_38max", "qfmodel", "hidden"]);
});

test("qoderCatalog: enable:false kept as a disabled row (quota exhaustion no longer masquerades as a broken catalog)", async () => {
  rmSync(join(stateDir, STATE_KEY, "_last-model.json"), { force: true });
  resetAgentLastModelCacheForTests();
  const list = await qoderStaticCatalog(fakeClient(), STATE_KEY);
  const hidden = list.find((m) => m.id === "hidden");
  assert.equal(hidden?.disabled, true, "disabled rows carry the disabled mark");
  assert.equal(hidden?.label, "Hidden", "label preserved as-is (host renders greyed)");
  assert.equal(hidden?.source, "ext");
  const enabled = list.find((m) => m.id === "auto");
  assert.equal(enabled?.disabled, undefined, "enabled rows carry no disabled field");
});

test("catalog metadata: badges (promotion passthrough > free > new) and the discounted hint while off-peak is active", async () => {
  rmSync(join(stateDir, STATE_KEY, "_last-model.json"), { force: true });
  resetAgentLastModelCacheForTests();
  const client = {
    listModels: async () => [
      { key: "newm", display_name: "New", enable: true, tags: ["new"], price_factor: 0.4 },
      { key: "freem", display_name: "Free", enable: true, is_free: true, tags: ["new"], price_factor: 0 },
      { key: "offpeak", display_name: "OffPeak", enable: true, price_factor: 0.5, promotion: { active: false, badge: { en: "Off-Peak 60% off", zh: "错峰 4 折" }, discount_factor: 0.4 } },
      { key: "offpeak_on", display_name: "OffPeakOn", enable: true, price_factor: 0.5, promotion: { active: true, badge: { en: "Off-Peak 60% off", zh: "错峰 4 折" }, discount_factor: 0.4 } },
      { key: "plain", display_name: "Plain", enable: true },
    ],
  };
  const list = await qoderStaticCatalog(client, STATE_KEY);
  const byId = Object.fromEntries(list.map((m) => [m.id, m]));
  assert.deepEqual(byId.newm.badge, { en: "New", zh: "New" });
  assert.deepEqual(byId.freem.badge, { en: "Free", zh: "免费" }, "is_free wins over tags:new");
  assert.deepEqual(byId.offpeak.badge, { en: "Off-Peak 60% off", zh: "错峰 4 折" }, "server promo badge passes its bilingual copy through, highest priority");
  assert.equal(byId.offpeak.hint, "0.5x", "off-peak inactive → catalog factor as-is");
  assert.equal(byId.offpeak_on.hint, "0.2x", "off-peak active → discounted effective factor (0.5×0.4)");
  assert.equal(byId.plain.badge, undefined);
});

test("qoderStaticCatalog: price_factor 映射为选择器 hint（尾零裁剪；非有限数/缺失不编数据）", async () => {
  rmSync(join(stateDir, STATE_KEY, "_last-model.json"), { force: true });
  resetAgentLastModelCacheForTests();
  const client = {
    listModels: async () => [
      { key: "auto", display_name: "Auto", enable: true, price_factor: 0.5 },
      { key: "promo", display_name: "Promo", enable: true, price_factor: 0.1, original_price_factor: 0.5 },
      { key: "one", display_name: "One", enable: true, price_factor: 1 },
      { key: "nofee", display_name: "NoFee", enable: true },
      { key: "bad", display_name: "Bad", enable: true, price_factor: "x" },
    ],
  };
  const list = await qoderStaticCatalog(client, STATE_KEY);
  const byId = Object.fromEntries(list.map((m) => [m.id, m]));
  assert.equal(byId.auto.hint, "0.5x");
  assert.equal(byId.promo.hint, "0.1x→0.5x", "限时降价附原价（现价→原价）");
  assert.equal(byId.one.hint, "1x");
  assert.equal(byId.nofee.hint, undefined);
  assert.equal(byId.bad.hint, undefined);
});

test("qoderStaticCatalog: model rows expose the effective context window without changing the billing hint", async () => {
  rmSync(join(stateDir, STATE_KEY, "_last-model.json"), { force: true });
  resetAgentLastModelCacheForTests();
  const configDir = mkdtempSync(join(tmpdir(), "qoder-model-ctx-"));
  try {
    writeFileSync(join(configDir, "settings.json"), JSON.stringify({
      model: { preferences: { "qoder/ctxprev": { contextWindow: 400000 } } },
    }));
    const client = {
      listModels: async () => [
        {
          key: "ctxprev", display_name: "Pref", enable: true, price_factor: 0.5,
          context_config: {
            "200K": { token_count: 200000, is_default: true },
            "400K": { token_count: 400000 },
            "1M": { token_count: 1000000 },
          },
        },
        {
          key: "ctxdefault", display_name: "Default", enable: true,
          context_config: {
            "200K": { token_count: 200000, is_default: true },
            "1M": { token_count: 1000000 },
          },
        },
        { key: "gpt-5", display_name: "GPT-5", enable: true },
      ],
    };
    const list = await qoderStaticCatalog(client, STATE_KEY, {
      variant: "cn",
      env: { QODER_CONFIG_DIR: configDir },
    });
    const byId = Object.fromEntries(list.map((m) => [m.id, m]));
    assert.equal(byId.ctxprev.contextWindow, 400000, "saved per-model preference wins");
    assert.equal(byId.ctxprev.hint, "0.5x", "billing hint is unchanged");
    assert.equal(byId.ctxdefault.contextWindow, 200000, "catalog default when unconfigured");
    assert.equal(byId["gpt-5"].contextWindow, 272000, "model-family fallback when catalog has no window");
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});

test.after(() => {
  rmSync(stateDir, { recursive: true, force: true });
});
