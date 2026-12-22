/**
 * A set_model answered without an echo (external backend replies 202/pending, or
 * a handle applies it and returns nothing) must not crash the client: the
 * requested target is kept. Regression for the reported TypeError on
 * `selected.provider`.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const hook = await readFile(new URL("../hooks/useSessionModels.ts", import.meta.url), "utf8");

test("handleModelChange tolerates a null/absent set_model echo", () => {
  assert.match(hook, /sendAgentCommand<\{ provider: string; id: string \} \| null>\(sid, \{ type: "set_model"/);
  assert.match(hook, /selected\?\.provider && selected\?\.id/);
  assert.doesNotMatch(hook, /setLiveModel\(\{ provider: selected\.provider/);
});
