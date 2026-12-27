import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");
// The model system lives in useSessionModels: its pins follow it there.
const modelsSource = await readFile(new URL("./useSessionModels.ts", import.meta.url), "utf8");
const loadSessionSource = source.slice(
  source.indexOf("const loadSession = useCallback"),
  source.indexOf("const loadContext = useCallback"),
);
const switchSource = modelsSource.slice(
  modelsSource.indexOf("const handleModelChange = useCallback"),
  modelsSource.indexOf("const applyModelsResponse = useCallback"),
);

test("existing-session model changes are optimistic and serialized", () => {
  const optimisticIndex = switchSource.indexOf("setCurrentModelOverride(target)");
  const requestIndex = switchSource.indexOf("await sendAgentCommand", optimisticIndex);

  assert.match(switchSource, /if \(!sid \|\| modelSwitchPendingRef\.current\) return/);
  assert.ok(optimisticIndex >= 0);
  assert.ok(requestIndex > optimisticIndex);
  assert.match(switchSource, /setModelSwitching\(true\)/);
  assert.match(switchSource, /setModelSwitching\(false\)/);
});

test("session reloads cannot clear an in-flight optimistic model", () => {
  // The read hands its reasoning level to the model hook, which keeps an in-flight switch's model.
  assert.match(loadSessionSource, /applySessionRead\(includeState \? undefined : d\.context\.thinkingLevel\)/);
  assert.match(
    modelsSource,
    /setCurrentModelOverride\(\(current\) => modelSwitchPendingRef\.current \? current : null\)/,
  );
});

test("a completed model switch reloads canonical session state and reports failures", () => {
  // 合并注：fork 的运行中切换走 live-state 同步分支（midRun → syncLiveState），空闲仍回放会话。
  assert.match(switchSource, /modelSwitchPendingRef\.current = false;\s*(?:if \(midRun\) \{[\s\S]{0,220}?await syncLiveState\(\);\s*\} else \{[\s\S]{0,260}?await loadSession\(sid\);[\s\S]{0,200}?\}|await loadSession\(sid\))/);
  assert.match(switchSource, /setCurrentModelOverride\(previousOverride\)[\s\S]*?await loadSession\(sid, false, true\)/);
  assert.match(switchSource, /setCurrentModelOverride\(previousOverride\)/);
  assert.match(switchSource, /Failed to switch model:/);
});
