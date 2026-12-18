/**
 * placeholder.ts unit tests — the full lifecycle of external session placeholder files.
 * Run: node --experimental-strip-types --test lib/session/placeholder.test.mjs
 * (or npm test at the repo root). HOME + USERPROFILE (os.homedir() reads USERPROFILE first on
 * Windows) / PI_WEB_DATA_DIR point at temp dirs for full isolation.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "ph-home-"));
const dataDir = mkdtempSync(join(tmpdir(), "ph-data-"));
process.env.HOME = home;
process.env.USERPROFILE = home; // os.homedir() reads USERPROFILE first on Windows — HOME alone leaked placeholders into the real session store
process.env.PI_WEB_DATA_DIR = dataDir;

const ph = await import("./placeholder.ts");
const { ensurePlaceholder, rebindPlaceholder, reanchorPlaceholder, aliasPlaceholder, getPlaceholder, hasPlaceholder, placeholderByUuid, removePlaceholderByUuid, stampExternalSessions, isProvisionalExtSid, resetPlaceholderCacheForTest } = ph;

function headerOf(p) {
  return JSON.parse(readFileSync(p.path, "utf8").split("\n")[0]);
}

test("ensurePlaceholder writes the placeholder file + registry, header carries the markers", () => {
  const p = ensurePlaceholder({ extId: "cursor:abc-123", agent: "cursor", cwd: "/tmp/proj" });
  assert.ok(p);
  assert.match(p.path, /\.jsonl$/);
  assert.ok(existsSync(p.path));
  const header = headerOf(p);
  assert.equal(header.type, "session");
  assert.equal(header.id, p.uuid);
  assert.equal(header.cwd, "/tmp/proj");
  assert.equal(header.agent, "cursor");
  assert.equal(header.extId, "cursor:abc-123");
  const info = JSON.parse(readFileSync(p.path, "utf8").split("\n")[1]);
  assert.equal(info.type, "session_info");
  assert.equal(info.importedFrom, "cursor:abc-123");
  assert.equal(info.external, true);
  assert.ok(getPlaceholder("cursor:abc-123"));
  assert.equal(hasPlaceholder("cursor:abc-123"), true);
  assert.equal(placeholderByUuid(p.uuid)?.extId, "cursor:abc-123");
});

test("ensurePlaceholder: uuid override (uuid-anchored backends keep the handle id as row identity)", () => {
  const uuid = "de2bf0ed-84d7-47fb-bedb-ee6ae97e7e45";
  const p = ensurePlaceholder({ extId: `omp-spawn:${uuid}`, agent: "omp-spawn", cwd: "/tmp/proj", uuid, name: "hi" });
  assert.ok(p);
  assert.equal(p.uuid, uuid);
  assert.equal(headerOf(p).id, uuid);
  assert.equal(headerOf(p).extId, `omp-spawn:${uuid}`);
  assert.match(p.path, new RegExp(`${uuid}\\.jsonl$`));
  assert.equal(placeholderByUuid(uuid)?.extId, `omp-spawn:${uuid}`);
  // invalid override never reaches the filesystem path
  const bad = ensurePlaceholder({ extId: "omp-spawn:../escape", agent: "omp-spawn", cwd: "/tmp/proj", uuid: "../escape" });
  assert.ok(bad);
  assert.match(bad.uuid, /^[0-9a-f-]{36}$/);
});

test("ensurePlaceholder self-heals a deleted anchor file (registry entry survives a cleanup)", () => {
  const uuid = "a1b2c3d4-0000-4000-8000-000000000001";
  const first = ensurePlaceholder({ extId: `omp-spawn:${uuid}`, agent: "omp-spawn", cwd: "/tmp/proj", uuid, name: "hi" });
  assert.ok(first);
  rmSync(first.path);
  assert.equal(existsSync(first.path), false);
  const again = ensurePlaceholder({ extId: `omp-spawn:${uuid}`, agent: "omp-spawn", cwd: "/tmp/proj", uuid, name: "hi" });
  assert.equal(again.uuid, uuid);
  assert.equal(existsSync(first.path), true, "missing anchor file is rewritten");
  assert.equal(headerOf(first).extId, `omp-spawn:${uuid}`);
});

test("ensurePlaceholder is idempotent: same extId does not write again, a rename rewrites", () => {
  const a = ensurePlaceholder({ extId: "cursor:abc-123", agent: "cursor", cwd: "/tmp/proj" });
  const b = ensurePlaceholder({ extId: "cursor:abc-123", agent: "cursor", cwd: "/tmp/proj", name: "自定义名" });
  assert.equal(a.uuid, b.uuid);
  assert.equal(b.name, "自定义名");
  const info = JSON.parse(readFileSync(b.path, "utf8").split("\n")[1]);
  assert.equal(info.name, "自定义名");
});

test("cwd falls back to ~/external-<agent> when absent", () => {
  const p = ensurePlaceholder({ extId: "claude:new-9", agent: "claude" });
  assert.ok(p);
  assert.ok(p.cwd.endsWith("external-claude"), p.cwd);
  assert.ok(existsSync(p.path));
});

test("rebindPlaceholder: key migration + header rebinding, uuid identity unchanged; the old key stays as an alias", () => {
  const p = ensurePlaceholder({ extId: "cursor:new-xyz", agent: "cursor", cwd: "/tmp/proj" });
  const real = "cursor:3f39cfd9-7796-420a-8793-705c3d156e3d";
  const moved = rebindPlaceholder("cursor:new-xyz", real);
  assert.equal(moved.uuid, p.uuid);
  // the old placeholder key is kept as an alias → same record (a browser's ?session=agent:new-… still resolves)
  assert.equal(hasPlaceholder("cursor:new-xyz"), true);
  assert.equal(getPlaceholder("cursor:new-xyz").extId, real);
  assert.equal(getPlaceholder("cursor:new-xyz").uuid, p.uuid);
  assert.equal(getPlaceholder(real).uuid, p.uuid);
  assert.equal(headerOf(p).extId, real);
  assert.equal(placeholderByUuid(p.uuid).extId, real);
});

test("reanchorPlaceholder: provider type prefix → session family, uuid and old key kept", () => {
  // A record written by an old build: `<provider type>:<uuid>` with the provider type as agent.
  const p = ensurePlaceholder({ extId: "omp-spawn:aaaabbbb-cccc-dddd-eeee-ffff00001111", agent: "omp-spawn", cwd: "/tmp/proj", uuid: "aaaabbbb-cccc-dddd-eeee-ffff00001111" });
  const real = "omp:01a2512b-f77e-737f-9c90-3ed463ad2cdd";
  const moved = reanchorPlaceholder(p.extId, real, { agent: "omp" });
  assert.ok(moved);
  assert.equal(moved.uuid, p.uuid);              // row identity / browser URL untouched
  assert.equal(moved.extId, real);               // canonical composite id for the cold read
  assert.equal(moved.agent, "omp");              // family, not the provider type
  assert.equal(placeholderByUuid(p.uuid)?.extId, real);
  assert.equal(placeholderByUuid(p.uuid).agent, "omp");
  // the header + session_info the host writes follow the record
  assert.equal(headerOf(p).extId, real);
  assert.equal(headerOf(p).agent, "omp");
  const info = JSON.parse(readFileSync(p.path, "utf8").split("\n")[1]);
  assert.equal(info.importedFrom, real);
  // the pre-fix key stays resolvable (old ?session= links)
  assert.equal(hasPlaceholder("omp-spawn:aaaabbbb-cccc-dddd-eeee-ffff00001111"), true);
  assert.equal(getPlaceholder("omp-spawn:aaaabbbb-cccc-dddd-eeee-ffff00001111").extId, real);
  // idempotent: same target + same family is a no-op
  const again = reanchorPlaceholder(real, real, { agent: "omp" });
  assert.equal(again.extId, real);
  // missing record → null (never invents an anchor)
  assert.equal(reanchorPlaceholder("omp:nope", "omp:other"), null);
});

test("aliasPlaceholder: fresh rebinding back-fills the alias (missing target rejected, idempotent writes)", () => {
  assert.equal(aliasPlaceholder("zcode:new-1-1788781214193", "zcode:sess_real-1"), null); // target placeholder does not exist
  const p = ensurePlaceholder({ extId: "zcode:sess_real-1", agent: "zcode", cwd: "/tmp/proj", name: "hi" });
  const aliased = aliasPlaceholder("zcode:new-1-1788781214193", "zcode:sess_real-1");
  assert.equal(aliased.uuid, p.uuid);
  assert.equal(getPlaceholder("zcode:new-1-1788781214193").extId, "zcode:sess_real-1");
  // idempotent: a repeated alias does not rewrite
  assert.equal(aliasPlaceholder("zcode:new-1-1788781214193", "zcode:sess_real-1").uuid, p.uuid);
  // ensurePlaceholder on an alias key: returns the existing record unchanged, no rename (write semantics belong to the real key only)
  const touched = ensurePlaceholder({ extId: "zcode:new-1-1788781214193", agent: "zcode", cwd: "/tmp/proj", name: "错误名" });
  assert.equal(touched.uuid, p.uuid);
  assert.equal(getPlaceholder("zcode:sess_real-1").name, "hi");
  assert.notEqual(getPlaceholder("zcode:sess_real-1").name, "错误名");
});

test("isProvisionalExtSid: new- placeholder shapes across backend extensions, real ids not misjudged", () => {
  assert.equal(isProvisionalExtSid("new-1-1788781214193"), true); // zcode/codex new-<n>-<ts>
  assert.equal(isProvisionalExtSid("1788781214193"), false);
  assert.equal(isProvisionalExtSid("sess_f5c5a318-df65-4fad-86c8-edb6a9dab4db"), false);
  assert.equal(isProvisionalExtSid("3f39cfd9-7796-420a-8793-705c3d156e3d"), false); // uuid
  assert.equal(isProvisionalExtSid(""), false);
});

test("stampExternalSessions stamps placeholder rows with the agent label", () => {
  const p = placeholderByUuid(Array.from({ length: 0 }) && "") || getPlaceholder("cursor:3f39cfd9-7796-420a-8793-705c3d156e3d");
  const rows = [{ id: "unrelated" }, { id: p.uuid }];
  stampExternalSessions(rows);
  assert.equal(rows[0].agent, undefined);
  assert.equal(rows[1].agent, "cursor");
});

test("parentSessionFile: subagent placeholder header carries parentSession; an existing placeholder can be linked later", () => {
  const created = ensurePlaceholder({ extId: "cursor:child-1", agent: "cursor", cwd: "/tmp/proj" });
  let header = JSON.parse(readFileSync(created.path, "utf8").split("\n")[0]);
  assert.equal(header.parentSession, undefined);
  // finalize back-fills the parent link (idempotent path)
  const linked = ensurePlaceholder({ extId: "cursor:child-1", agent: "cursor", cwd: "/tmp/proj", parentSessionFile: "/home/x/.pi/agent/sessions/--tmp--/a_b.jsonl" });
  assert.equal(linked.uuid, created.uuid);
  header = JSON.parse(readFileSync(linked.path, "utf8").split("\n")[0]);
  assert.equal(header.parentSession, "/home/x/.pi/agent/sessions/--tmp--/a_b.jsonl");
  assert.equal(linked.parentSessionFile, "/home/x/.pi/agent/sessions/--tmp--/a_b.jsonl");
  // created directly with the parent link
  const direct = ensurePlaceholder({ extId: "cursor:child-2", agent: "cursor", cwd: "/tmp/proj", parentSessionFile: "/p/q.jsonl" });
  assert.equal(JSON.parse(readFileSync(direct.path, "utf8").split("\n")[0]).parentSession, "/p/q.jsonl");
});

test("removePlaceholderByUuid: deletes the file + clears the registry (including alias keys), no external keys left behind", () => {
  const p = getPlaceholder("cursor:3f39cfd9-7796-420a-8793-705c3d156e3d");
  assert.equal(removePlaceholderByUuid(p.uuid), true);
  assert.equal(existsSync(p.path), false);
  assert.equal(placeholderByUuid(p.uuid), undefined);
  assert.equal(hasPlaceholder("cursor:3f39cfd9-7796-420a-8793-705c3d156e3d"), false);
  assert.equal(hasPlaceholder("cursor:new-xyz"), false); // the alias left by rebind is cleared too
  assert.equal(removePlaceholderByUuid("nonexistent"), false);
});

test("registry lost → rebuilt on demand after the process cache resets (the header-marker fallback boundary: an emptied cache means amnesia; recovery relies on routing-side header lookups)", () => {
  rmSync(join(dataDir, "external-session-placeholders.json"), { force: true });
  resetPlaceholderCacheForTest();
  assert.equal(hasPlaceholder("cursor:abc-123"), false);
  // after amnesia, writing the same extId again → a new placeholder (the old file becomes an orphan; acceptable: a lost registry is itself an abnormal state)
  const p = ensurePlaceholder({ extId: "cursor:abc-123", agent: "cursor", cwd: "/tmp/proj" });
  assert.ok(p);
});

test.after(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});
