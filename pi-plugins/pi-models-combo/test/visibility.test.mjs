// models.json `disabledModels` denylist: explicit refs only (no globs), shared with pi-web.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Tester } from "./util.mjs";

const { ok, finish } = Tester();

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmc-disabled-"));
process.env.PI_CODING_AGENT_DIR = dir;
const modelsFile = path.join(dir, "models.json");
const writeModels = (disabledModels, providers = {}) =>
  fs.writeFileSync(modelsFile, JSON.stringify({ providers, disabledModels }, null, 2));
let tick = 0;
const bump = () => {
  // Monotonic future mtimes: a plain write after a bumped mtime would otherwise look older
  // than the cached value and the reader would keep the previous content.
  const now = new Date(Date.now() + (++tick) * 2000);
  fs.utimesSync(modelsFile, now, now);
};

writeModels(undefined, {
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", apiKey: "sk-x", models: [{ id: "kept" }] },
});

// Import after PI_CODING_AGENT_DIR is set: MODELS_PATH resolves at module load.
const mod = await import("../src/index.ts");
const visible = (provider, id) => mod.isVisibleModel({ provider, id });

ok("baseline: unknown runtime provider model is visible", visible("freeflow", "big-pickle") === true);
ok("baseline: models.json allowlist still filters", visible("openrouter", "other") === false && visible("openrouter", "kept") === true);

// Explicit per-model refs
writeModels(["freeflow/big-pickle"]);
bump();
ok("explicit ref disables only that model", visible("freeflow", "big-pickle") === false && visible("freeflow", "mimo-v2.5-free") === true);
ok("explicit ref does not touch other providers", visible("opencode-free", "iceman-free") === true);

// Explicit refs, one per model (a provider-wide toggle stores them expanded)
writeModels(["freeflow/big-pickle", "freeflow/hy3-free"]);
bump();
ok("multiple explicit refs disable exactly those models", visible("freeflow", "big-pickle") === false && visible("freeflow", "hy3-free") === false && visible("freeflow", "mimo-v2.5-free") === true);

// Globs are not part of the format: they are ignored (models stay visible)
writeModels(["freeflow/*", "*", "bansos"]);
bump();
ok("globs and bare provider ids are ignored", visible("freeflow", "big-pickle") === true && visible("bansos", "big-pickle") === true);

// Restore
writeModels([]);
bump();
ok("empty list restores models", visible("freeflow", "big-pickle") === true && visible("openrouter", "kept") === true);

// Wrong type -> ignored
writeModels("not-an-array");
bump();
ok("wrong type is ignored (nothing disabled)", visible("freeflow", "big-pickle") === true);

fs.rmSync(dir, { recursive: true, force: true });
finish();
