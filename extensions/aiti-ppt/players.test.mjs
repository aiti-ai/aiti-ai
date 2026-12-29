/**
 * aiti-ppt player library CRUD + publish integration tests.
 * Uses a temporary state directory and the repo's skills/ppt-deck player library.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
process.env.AITI_PPT_SKILL_DIR = path.resolve(HERE, "../../skills/ppt-deck");

const ext = (await import("./index.ts")).default;
const TMP = mkdtempSync(path.join(tmpdir(), "aiti-ppt-players-test-"));
const WORK = path.join(TMP, "work");
mkdirSync(WORK, { recursive: true });

function ctx(parts, method = "GET") {
  return { path: parts, searchParams: new URLSearchParams(), cacheDir: WORK, stateDir: WORK, configDir: WORK };
}
const req = (url, method = "GET", body) => new Request("http://127.0.0.1/api/extensions/aiti-ppt/" + url, {
  method,
  ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
});

test("player library: list presets, view, create, update, duplicate, delete with guards", async () => {
  const listRes = await ext.server.api(req("players"), ctx(["players"]));
  const list = await listRes.json();
  assert.equal(listRes.status, 200);
  assert.equal(list.ok, true);
  assert.equal(list.presets.length, 4);
  assert.equal(list.custom.length, 0);
  assert.ok(list.presets.some((p) => p.id === "bespoke-paper"));

  const presetRes = await ext.server.api(req("players/bespoke-midnight"), ctx(["players", "bespoke-midnight"]));
  const preset = await presetRes.json();
  assert.equal(presetRes.status, 200);
  assert.equal(preset.player.builtin, true);
  assert.match(preset.baseCss, /#ppt-stage/);
  assert.match(preset.baseJs, /Bespoke\.js|bespoke/);

  const baseCodeRes = await ext.server.api(req("players/base", "POST", {
    engine: "bespoke", theme: "neon", accent: "#ff00aa", config: { showTimer: true },
  }), ctx(["players", "base"], "POST"));
  const baseCode = await baseCodeRes.json();
  assert.equal(baseCodeRes.status, 200);
  assert.match(baseCode.css, /#ff00aa/);
  assert.ok(String(baseCode.js || "").length > 1000);
  assert.equal(String(baseCode.css || "").includes(".my-custom-mark"), false);

  const badBase = await ext.server.api(req("players/base", "POST", { engine: "nope" }), ctx(["players", "base"], "POST"));
  assert.equal(badBase.status, 400);

  const cloneRes = await ext.server.api(req("players", "POST", { cloneFrom: "bespoke-paper" }), ctx(["players"]));
  const cloned = await cloneRes.json();
  assert.equal(cloneRes.status, 200);
  assert.match(cloned.player.id, /^custom-/);
  assert.equal(cloned.player.engine, "bespoke");
  assert.equal(cloned.player.theme, "paper");
  assert.match(cloned.player.name, /副本/);

  const createdRes = await ext.server.api(req("players", "POST", {
    name: "My Neon",
    description: "custom neon player",
    engine: "bespoke",
    theme: "neon",
    accent: "#ff00aa",
    config: { autoplayMs: 4200, hudAutoHide: false, showTimer: true },
    css: ".my-custom-mark { border-color: #ff00aa; }",
    js: "window.__customPlayer = true;",
  }), ctx(["players"]));
  const created = await createdRes.json();
  assert.equal(createdRes.status, 200);
  assert.equal(created.player.name, "My Neon");
  assert.equal(created.player.accent, "#ff00aa");
  assert.equal(created.player.config.autoplayMs, 4200);

  const id = created.player.id;
  const listAfterCreate = await (await ext.server.api(req("players"), ctx(["players"]))).json();
  const listed = listAfterCreate.custom.find((p) => p.id === id);
  assert.ok(listed);
  assert.equal(listed.name, "My Neon");
  assert.equal(listed.engine, "bespoke");
  assert.equal(listed.theme, "neon");
  assert.equal(listed.config.autoplayMs, 4200);
  assert.equal("css" in listed, false, "list should omit full css");
  assert.equal("js" in listed, false, "list should omit full js");
  const detailRes = await ext.server.api(req("players/" + id), ctx(["players", id]));
  const detail = await detailRes.json();
  assert.equal(detailRes.status, 200);
  assert.equal(detail.player.css.includes("#ff00aa"), true);
  assert.equal(detail.player.css.includes("#ppt-stage"), false);
  assert.ok(String(detail.baseCss || "").includes("var(--ppt-accent"));
  assert.ok(String(detail.baseJs || "").length > 1000);

  const updRes = await ext.server.api(req("players/" + id, "PUT", {
    name: "My Neon Updated", engine: "classic", theme: "default", accent: "#123456", config: {}, css: "", js: "",
  }), ctx(["players", id]));
  const upd = await updRes.json();
  assert.equal(updRes.status, 200);
  assert.equal(upd.player.name, "My Neon Updated");
  assert.equal(upd.player.engine, "classic");
  assert.equal(upd.player.accent, "#123456");
  assert.equal(upd.player.css, "");
  assert.equal(upd.player.js, "");

  // presets are read-only and protected from delete
  const putPreset = await ext.server.api(req("players/classic", "PUT", { name: "hack" }), ctx(["players", "classic"]));
  assert.equal(putPreset.status, 400);
  const delPreset = await ext.server.api(req("players/classic", "DELETE"), ctx(["players", "classic"]));
  assert.equal(delPreset.status, 400);

  // duplicate via cloneFrom custom
  const dupRes = await ext.server.api(req("players", "POST", { cloneFrom: id }), ctx(["players"]));
  const dup = await dupRes.json();
  assert.equal(dupRes.status, 200);
  assert.notEqual(dup.player.id, id);
  assert.equal(dup.player.name, "My Neon Updated 副本");

  // invalid specs rejected
  const bad1 = await ext.server.api(req("players", "POST", { name: "bad", engine: "nope" }), ctx(["players"]));
  assert.equal(bad1.status, 400);
  const bad2 = await ext.server.api(req("players", "POST", { name: "bad", engine: "bespoke", theme: "nope" }), ctx(["players"]));
  assert.equal(bad2.status, 400);
  const bad3 = await ext.server.api(req("players", "POST", { name: "bad", engine: "classic", accent: "red;}</style>" }), ctx(["players"]));
  assert.equal(bad3.status, 400);

  // delete custom works; deleting again is 404
  const del = await ext.server.api(req("players/" + id, "DELETE"), ctx(["players", id]));
  assert.equal(del.status, 200);
  const del2 = await ext.server.api(req("players/" + id, "DELETE"), ctx(["players", id]));
  assert.equal(del2.status, 404);

  // publish with a custom player definition (CSS/JS/accent applied)
  const deckPath = path.join(WORK, "player-deck.ppt.html");
  writeFileSync(deckPath, `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8" /><title>Player Test</title><style>.slide{width:1920px;height:1080px;position:relative;overflow:hidden}</style></head><body><section class="slide"><h1>One</h1></section><section class="slide"><h1>Two</h1></section></body></html>`);
  const pubRes = await ext.server.api(req("publish", "POST", { deckPath, target: "local", voice: false, player: dup.player.id }), ctx(["publish"]));
  const pub = await pubRes.json();
  assert.equal(pubRes.status, 200);
  assert.equal(pub.ok, true);
  const siteHtml = readFileSync(path.join(pub.dir, "index.html"), "utf8");
  assert.match(siteHtml, /data-player="custom-[0-9a-f]+"/);
  assert.match(siteHtml, /--ppt-accent: #123456/);
  assert.match(siteHtml, /#ppt-stage/);
  assert.equal(siteHtml.includes("#ff00aa"), false);
  const manifest = JSON.parse(readFileSync(path.join(pub.dir, "manifest.json"), "utf8"));
  assert.equal(manifest.player.custom, true);
  assert.equal(manifest.player.id, dup.player.id);
  assert.ok(existsSync(path.join(WORK, "players.json")));
});

test.after(() => {
  try { rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});
