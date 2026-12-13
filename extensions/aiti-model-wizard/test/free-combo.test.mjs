// Free-provider auto combo: detection rules, combo creation, auto marker and manual member sync.
import { createRequire } from "module";
import { Tester } from "../../../pi-plugins/pi-models-combo/test/util.mjs";

const require = createRequire(import.meta.url);
const wz = require("../core.cjs");
const { ok, finish } = Tester();

const runtime = (provider, ids, api = "openai-completions") =>
  ids.map((id) => ({ provider, id, api, baseUrl: "https://" + provider + ".example/v1", input: ["text"] }));

// --- detection -------------------------------------------------------------
{
  const providers = {
    openrouter: { baseUrl: "https://openrouter.ai/api/v1", apiKey: "sk-x", models: [{ id: "z-ai/glm-5.2:free" }] },
  };
  const rt = [
    ...runtime("freeflow", ["mimo-v2.5-free", "big-pickle", "hy3-free", "openrouter/free"]),
    ...runtime("opencode-free", ["iceman-free", "deepseek-v4.1-flash-free"]),
    ...runtime("bansos", ["iceman-free", "hy4-flash-free", "nvidia/nemotron-3-ultra-550b-a55b:free", "openrouter/free"]),
    ...runtime("qoder-local", ["dmodel", "gm51model", "qwen3.7-plus"]),
    ...runtime("openrouter", ["z-ai/glm-5.2:free", "other"]),
    ...runtime("free-coding-combo", ["free"]),
  ];
  const cands = wz.detectFreeProviders(providers, rt);
  const byPid = Object.fromEntries(cands.map((c) => [c.provider, c]));
  ok("provider-name free is detected", !!byPid["freeflow"] && byPid["freeflow"].pidFree === true);
  ok(">=50% free model ids are detected", !!byPid["bansos"] && byPid["bansos"].freeRatio >= 0.5);
  ok("models.json provider is skipped", !byPid["openrouter"]);
  ok("non-free runtime provider is skipped", !byPid["qoder-local"]);
  ok("existing *-combo provider is skipped", !byPid["free-coding-combo"]);
  ok("candidates are sorted by provider id", cands.map((c) => c.provider).join(",") === "bansos,freeflow,opencode-free");
}

// --- mixed protocols: keep the largest api group ---------------------------
{
  const rt = [
    ...runtime("mixed-free", ["a-free", "b-free"], "openai-completions"),
    ...runtime("mixed-free", ["c-free"], "anthropic-messages"),
  ];
  const [cand] = wz.detectFreeProviders({}, rt);
  ok("mixed protocol keeps the largest group", cand && cand.api === "openai-completions" && cand.models.length === 2, JSON.stringify(cand));
}

// --- creation + marker -----------------------------------------------------
{
  const rt = runtime("freeflow", ["m1-free", "m2-free"]);
  const data = { providers: {} };
  const cand = wz.detectFreeProviders({}, rt)[0];
  const r = wz.comboSaveProviderData(data, wz.buildAutoFreeComboInput(cand), null, rt);
  ok("auto combo created", r.ok === true && r.provider === "freeflow-combo" && r.modelCount === 1, JSON.stringify(r));
  const vm = data.providers["freeflow-combo"].models[0];
  ok("virtual model is named free", vm.id === "free" && data.providers["freeflow-combo"].combo === true);
  ok("members are the provider's models", vm.combo.members.map((m) => m.model).join(",") === "m1-free,m2-free");
  vm.combo.autoFree = { source: "freeflow", createdAt: "2026-12-07T00:00:00.000Z" };
  ok("auto marker is recognized", wz.isAutoFreeCombo(data.providers["freeflow-combo"]) === true);
  ok("plain combo is not auto", wz.isAutoFreeCombo({ combo: true, models: [{ id: "x", combo: { members: [] } }] }) === false);
}

// --- manual sync: add/remove, keep per-member edits -------------------------
{
  const rt = runtime("freeflow", ["m1-free", "m2-free"]);
  const data = { providers: {} };
  wz.comboSaveProviderData(data, wz.buildAutoFreeComboInput(wz.detectFreeProviders({}, rt)[0]), null, rt);
  const pcfg = data.providers["freeflow-combo"];
  const vm = pcfg.models[0];
  vm.combo.autoFree = { source: "freeflow", createdAt: "2026-12-07T00:00:00.000Z" };
  vm.combo.members[0].weight = 42;
  vm.combo.members[0].types = ["text"];

  // m2 disappears, m3 appears
  const rt2 = runtime("freeflow", ["m1-free", "m3-free"]);
  const s = wz.syncAutoFreeComboData(data, "freeflow-combo", null, rt2);
  ok("sync succeeds", s.ok === true && s.members === 2, JSON.stringify(s));
  const members = data.providers["freeflow-combo"].models[0].combo.members;
  ok("removed model leaves the member list", !members.some((m) => m.model === "m2-free"));
  ok("new model joins the member list", members.some((m) => m.model === "m3-free"));
  const kept = members.find((m) => m.model === "m1-free");
  ok("existing member keeps weight/types", kept && kept.weight === 42 && Array.isArray(kept.types) && kept.types[0] === "text", JSON.stringify(kept));
  ok("auto marker survives sync", !!data.providers["freeflow-combo"].models[0].combo.autoFree);
}

// --- sync refuses non-auto combos ------------------------------------------
{
  const rt = runtime("freeflow", ["m1-free"]);
  const data = { providers: { manual: { combo: true, models: [{ id: "free", combo: { members: [{ provider: "freeflow", model: "m1-free" }] } }] } } };
  const r = wz.syncAutoFreeComboData(data, "manual", null, rt);
  ok("manual combo is refused", r.ok === false && /autoFree/.test(r.error), JSON.stringify(r));
}

// --- member cap ------------------------------------------------------------
{
  const ids = Array.from({ length: 120 }, (_, i) => "m" + i + "-free");
  const [cand] = wz.detectFreeProviders({}, runtime("freeflow", ids));
  ok("members are capped", cand.models.length === wz.AUTO_FREE_MAX_MEMBERS, String(cand.models.length));
}

finish();
