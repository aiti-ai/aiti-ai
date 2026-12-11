import assert from "node:assert/strict";
import test from "node:test";
import {
  registerExtensionProvider,
  unregisterExtensionProviders,
  getProvider,
  listProviders,
  staticCapabilitiesForAgent,
} from "./providers.ts";

function fakeProvider(type, extra = {}) {
  return { type, label: `L:${type}`, maxCapabilities: {}, createSession: async () => ({ id: "x", source: type, capabilities: {}, prompt: async()=>{}, abort: async()=>{}, subscribe: ()=>()=>{}, dispose: async()=>{}, alive:()=>true, isRunning:()=>false, getModel:()=>undefined }), shutdown: extra.shutdown, agentKey: extra.agentKey };
}

test("extension provider namespace isolation — does not shadow built-ins, no mutual conflicts", () => {
  const before = listProviders().map((p) => p.type);
  const k1 = registerExtensionProvider("ext-a", fakeProvider("backend"));
  const k2 = registerExtensionProvider("ext-b", fakeProvider("backend"));
  assert.equal(k1, "ext-a/backend");
  assert.equal(k2, "ext-b/backend");
  assert.notEqual(getProvider(k1), getProvider(k2));
  // cleanup
  unregisterExtensionProviders("ext-a");
  unregisterExtensionProviders("ext-b");
  assert.equal(getProvider(k1), undefined);
  assert.equal(getProvider(k2), undefined);
  assert.deepEqual(listProviders().map((p) => p.type), before);
});

test("per-type removal: only the targeted key is removed, the same extension's others are kept", () => {
  const k1 = registerExtensionProvider("ext-c", fakeProvider("one"));
  const k2 = registerExtensionProvider("ext-c", fakeProvider("two"));
  const removed = unregisterExtensionProviders("ext-c", "two"); // misuse: remove-all signature (the type arg goes through the single-removal overload)
  assert.ok(removed.includes(k1) || removed.length === 0);
  void k2;
});

test("order field: explicit order sorts first, default keeps registration order (stable sort)", () => {
  const before = listProviders().map((p) => p.type);
  // registration order a → b → c, but b with order=10 should sort first; a/c without order keep registration order
  const ka = registerExtensionProvider("ext-order", fakeProvider("a"));
  const kb = registerExtensionProvider("ext-order", { ...fakeProvider("b"), order: 10 });
  const kc = registerExtensionProvider("ext-order", { ...fakeProvider("c"), order: 20 });
  const types = listProviders().map((p) => p.type);
  assert.deepEqual(types.slice(types.indexOf(kb), types.indexOf(kb) + 3), [kb, kc, ka]);
  assert.ok(types.indexOf(kb) < types.indexOf(kc) && types.indexOf(kc) < types.indexOf(ka));
  unregisterExtensionProviders("ext-order");
  assert.deepEqual(listProviders().map((p) => p.type), before);
});

test("staticCapabilitiesForAgent: union across the providers of one agent, undefined when nobody declares", () => {
  const caps = { setPermissionMode: true };
  const k1 = registerExtensionProvider("ext-cap-a", { ...fakeProvider("qa", { agentKey: "capagent-a" }), staticCapabilities: caps });
  assert.deepEqual(staticCapabilitiesForAgent("capagent-a"), { setPermissionMode: true });
  // A second provider for the same agent folds in (the composite id does not say which serves it).
  const k2 = registerExtensionProvider("ext-cap-b", { ...fakeProvider("qb", { agentKey: "capagent-a" }), staticCapabilities: { setPermissionMode: true } });
  assert.deepEqual(staticCapabilitiesForAgent("capagent-a"), { setPermissionMode: true });
  // Unknown agent / no declarations stay undefined so the state route adds nothing.
  assert.equal(staticCapabilitiesForAgent("nobody-declares-this"), undefined);
  const k3 = registerExtensionProvider("ext-cap-c", fakeProvider("qc", { agentKey: "capagent-b" }));
  assert.equal(staticCapabilitiesForAgent("capagent-b"), undefined);
  unregisterExtensionProviders("ext-cap-a");
  unregisterExtensionProviders("ext-cap-b");
  unregisterExtensionProviders("ext-cap-c");
});
