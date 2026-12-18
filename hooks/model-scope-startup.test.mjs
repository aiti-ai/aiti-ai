import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");
// The model system lives in useSessionModels: its pins follow it there.
const modelsSource = await readFile(new URL("./useSessionModels.ts", import.meta.url), "utf8");

test("new-session startup sends only explicit browser overrides", () => {
  // Upstream 0.17 extracts the new-session model/thinking adoption into
  // applyNewSessionStartState (called by ensureNewSession); the slice covers the helper.
  const ensureSource = source.slice(
    source.indexOf("const ensureNewSession = useCallback"),
    source.indexOf("const loadSlashCommands"),
  );

  assert.match(ensureSource, /const selectedModel = newSessionModelOverrideRef\.current;/);
  assert.doesNotMatch(ensureSource, /newSessionModel \?\? newSessionDefaultModel/);
  assert.match(ensureSource, /const selectedThinkingLevel = thinkingLevelOverrideRef\.current;/);
  assert.doesNotMatch(ensureSource, /thinkingLevel !== "auto"/);
});

test("new-session startup adopts server state only while explicit overrides are unchanged", () => {
  // Upstream 0.17 extracts the adoption logic into applyNewSessionStartState; slice covers it.
  const ensureSource = modelsSource.slice(
    modelsSource.indexOf("const applyNewSessionStartState"),
    modelsSource.indexOf("const handleModelChange"),
  );

  assert.match(
    ensureSource,
    /state\.model && newSessionModelOverrideRef\.current === selectedModel/,
  );
  assert.match(ensureSource, /setPendingModel\(state\.model\)/);
  assert.match(ensureSource, /setNewSessionDefaultModel\(state\.model\)/);
  assert.match(
    ensureSource,
    /thinkingLevelOverrideRef\.current === selectedThinkingLevel/,
  );
  assert.match(ensureSource, /setLiveThinkingLevel\(asConcreteThinkingLevel\(state\.thinkingLevel\)\)/);
  // Merge note (#1986): the default level goes through the ref-aware setter, so a
  // switch back to automatic can send it to a session that already started.
  assert.match(ensureSource, /setDefaultThinkingLevel\(asConcreteThinkingLevel\(state\.thinkingLevel\)\)/);
});

test("model-list refresh does not overwrite a live session or explicit thinking override", () => {
  // Applying the pinned thinking level has been extracted into applyModelsResponse (cache replay and
  // network results share the same mapping); the contract assertions cover the whole applyModelsResponse → loadModels span.
  const loadModelsSource = modelsSource.slice(
    modelsSource.indexOf("const applyModelsResponse = useCallback"),
    modelsSource.indexOf("const refreshModels = useCallback"),
  );

  assert.match(loadModelsSource, /if \(isNew && !sessionIdRef\.current\)/);
  assert.match(
    loadModelsSource,
    /thinkingLevelOverrideRef\.current === null/,
  );
  assert.match(loadModelsSource, /setDefaultThinkingLevel\(/);
  assert.doesNotMatch(loadModelsSource, /setThinkingLevel\(/);
});
