// resolveMdForUpsert skipRefresh: the fast save phase must never hit the network.
import { createRequire } from "module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Tester } from "../../../pi-plugins/pi-models-combo/test/util.mjs";

const require = createRequire(import.meta.url);
const wz = require("../core.cjs");
const { ok, finish } = Tester();

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wizard-skip-"));
const cfg = {
  modelsPath: path.join(dir, "models.json"),
  modelsStorePath: path.join(dir, "models-store.json"),
  catalog: {
    autoRefresh: true, // prove skipRefresh wins over autoRefresh
    snapshotPath: path.join(dir, "no-snapshot.json"),
    openRouter: false,
    liteLlm: false,
  },
};
const input = {
  provider: "local-unknown",
  baseUrl: "http://127.0.0.1:11434/v1",
  models: [{ id: "totally-unknown-model-xyz" }],
  existingModels: [],
  store: {},
};

// ① skipRefresh=true → no catalog download even though the model is unknown
wz.resetCatalogForceGap();
let downloads = 0;
const r1 = await wz.resolveMdForUpsert(dir, cfg, {
  ...input,
  skipRefresh: true,
  _download: async () => { downloads++; return { ok: false, error: "should not download" }; },
});
ok("① skipRefresh never downloads", downloads === 0, String(downloads));
ok("① skipRefresh reports no refresh", r1.refreshed === false && Array.isArray(r1.mdModels));

// ② without skipRefresh the unknown model triggers exactly one forced refresh
wz.resetCatalogForceGap();
downloads = 0;
const r2 = await wz.resolveMdForUpsert(dir, cfg, {
  ...input,
  _download: async () => { downloads++; return { ok: false, error: "test" }; },
});
ok("② control case downloads once", downloads === 1, String(downloads));
ok("② control case no refresh on failure", r2.refreshed === false);

finish();
