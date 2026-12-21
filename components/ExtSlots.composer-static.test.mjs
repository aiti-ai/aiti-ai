/**
 * composerTools static (declarative) entry tests.
 * Run: node --experimental-strip-types --test components/ExtSlots.composer-static.test.mjs
 *
 * composerTools is an always-mounted host slot. Lazy extensions (clientImmediately:false)
 * cannot render there before their bundle loads, so the host now draws their static
 * manifest declarations (meta.icon + meta.onClick, no render) itself: a zero-bundle
 * placeholder whose click goes through the static forwarder (materialize → the registered
 * item's meta.onClick). Only composerTools takes this path — every other slot keeps the
 * "registered items only" contract.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const extSlotsSrc = await readFile(new URL("./ExtSlots.tsx", import.meta.url), "utf8");
const registrySrc = await readFile(new URL("../lib/ext/registry.ts", import.meta.url), "utf8");
const typesSrc = await readFile(new URL("../lib/ext/types.ts", import.meta.url), "utf8");
const serviceTunnelsEntry = await readFile(new URL("../extensions/service-tunnels/index.ts", import.meta.url), "utf8");
const serviceTunnelsClient = await readFile(new URL("../extensions/service-tunnels/client/src/entry.ts", import.meta.url), "utf8");

test("ExtSlot renders declarative items for composerTools only", () => {
  assert.match(
    extSlotsSrc,
    /\.filter\(\(it\) => hasExtRender\(it\) \|\| \(name === "composerTools" && it\.meta\?\.icon != null\)\)/,
    "the declarative fallback must be scoped to composerTools + a declared icon",
  );
  assert.ok(!/hasExtRender\(it\) \|\| it\.meta\?\.icon != null/.test(extSlotsSrc), "other slots must not accept render-less items");
  // Registered items still win: the helper mounts it.render whenever a render exists.
  assert.match(extSlotsSrc, /hasExtRender\(it\)\s*\? <it\.render currentSession=\{currentSession\}/);
});

test("host-drawn placeholder button matches the registered composerTools siblings", () => {
  assert.match(extSlotsSrc, /function ExtComposerIconButton\(\{ item \}: \{ item: ExtUiItemRegistered \}\)/);
  const fn = extSlotsSrc.slice(extSlotsSrc.indexOf("function ExtComposerIconButton"));
  const body = fn.slice(0, fn.indexOf("\n}\n"));
  assert.match(body, /width: 28, height: 28/, "the compact row size, like the sibling entries");
  assert.match(body, /borderRadius: 9/, "same corner radius as the sibling entries");
  assert.match(body, /renderExtItemIcon\(icon, item\.extId, 15\)/, "declared icon rendered through the shared icon renderer");
  assert.match(body, /item\.id\)\.slice\(0, 1\)/, "label-initial fallback when a declaration carries no icon");
  // Static forwarder contract: the click calls meta.onClick (installed by registerStaticItems).
  assert.match(body, /const cb = item\.meta\?\.onClick; if \(typeof cb === "function"\) cb\(e\);/, "click forwards meta.onClick");
  // In-flight materialization: dimmed + click-guarded.
  assert.match(body, /const pending = item\.pending === true;/);
  assert.match(body, /disabled=\{pending\}/);
});

test("manifest contract: composerTools is a declarable ui slot", () => {
  assert.match(typesSrc, /composerTools\?: ExtUiItem\[\];/, "ExtUiDefinition declares composerTools");
  assert.match(registrySrc, /"composerTools"/, "UI_SLOT_KEYS lists composerTools so static declarations register");
});

test("service-tunnels ships a two-stage composer entry", () => {
  // Two-stage entry: the manifest declares a zero-bundle placeholder (same id as the client
  // registration) and the client takes over rendering once it materializes. The client is now
  // materialized eagerly (clientImmediately + prefetchOnIdle) because a lazy-only entry left the
  // panel unreachable on packaged installs — the placeholder contract itself is unchanged.
  assert.match(serviceTunnelsEntry, /clientImmediately: true/);
  assert.match(serviceTunnelsEntry, /prefetchOnIdle: true/);
  assert.match(
    serviceTunnelsEntry,
    /composerTools: \[\{ id: "ports-entry", label: "i18n:st\.ports\.label", title: "i18n:st\.ports\.title", icon: "icons\/globe\.svg" \}\]/,
    "static declaration id/icon must match the client registration",
  );
  // The registered item must reuse the exact id (otherwise a second button appears) and must
  // expose meta.onClick, which is what the static forwarder runs after materialization.
  // meta.label is the SHORT phone-sheet chip caption (st.ports.chip), not the long label.
  assert.match(serviceTunnelsClient, /ctx\.registerItems\("composerTools", \[\{\n\s+id: "ports-entry",\n\s+render: ComposerButton,/);
  assert.match(serviceTunnelsClient, /meta: \{ label: "i18n:st\.ports\.chip", title: "i18n:st\.ports\.title", onClick: \(\) => openDialog\("ports"\) \}/);
  // The real button opens the same dialog / reflects the open state.
  const composer = serviceTunnelsClient.slice(serviceTunnelsClient.indexOf("function ComposerButton"));
  const body = composer.slice(0, composer.indexOf("\n  }\n"));
  assert.match(body, /onClick: \(\) => \(isOpen \? setDialog\(false\) : openDialog\("ports"\)\)/);
  assert.match(body, /const st = usePresent\(ST_KEY\)/);
});
