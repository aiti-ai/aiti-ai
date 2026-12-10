/**
 * 外部会话「从 sidebar 移除」的可见性契约（2026-12-09 用户报告）。 // cjk-ok
 *
 * 侧栏 📦 只是视图层移除该条记录（archived=1 + archive_ref=__ext__，源文件不动）。 // cjk-ok
 * 移除后： // cjk-ok
 *   - live 桶没有它 → 侧栏 dock 立即消失； // cjk-ok
 *   - /sessions 的 archived 桶仍带 agent → All Sessions 能按「外部会话」放行； // cjk-ok
 *   - /search 仍命中且带 agent / archiveRef → All Sessions 的搜索能搜出来。 // cjk-ok
 *
 * Run: node --experimental-strip-types --test server/ext-visibility.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmRf } from "@aiti-ai/ext-shared/test-rm-rf";

function cfgOf(root) {
  const c = join(root, "config");
  mkdirSync(c, { recursive: true });
  return c;
}

const { api } = await import("./api.ts");
const { runtime } = await import("./runtime.ts");

function req(url, method = "GET", body) {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test("sidebar removal keeps the external session in All Sessions and its search", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-ext-vis-"));
  const now = new Date().toISOString();
  const file = join(dir, "qodercn-s1.jsonl");
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: now, cwd: "/w" }) + "\n");
  const core = { async listSessions() { return []; }, async getRunningSessionIds() { return []; } };
  try {
    const idx = runtime(cfgOf(dir)).index;
    idx.upsertExtParsed("qodercn", "s1", file, {
      meta: { cwd: "/w", name: "s1", created: now, modified: now, messageCount: 1, firstMessage: "hi", lastMessage: "hi" },
      messages: [{ role: "user", text: "sidebar removed but searchable", entryId: "e1", ts: now }],
      firstMessage: "hi", lastMessage: "hi", messageCount: 1, created: now, modified: now,
    });

    const hide = await api(req("http://x/", "POST", { sessionId: "qodercn:s1", hidden: true }), {
      configDir: cfgOf(dir), path: ["archive", "ext"], searchParams: new URLSearchParams(), core,
    });
    assert.equal(hide.status, 200, "sidebar removal itself must keep working");
    assert.equal(existsSync(file), true, "source file untouched");
    assert.equal(idx.extRows(["qodercn"]).length, 0, "live ext inventory drops the row (sidebar hides it)");
    assert.equal(idx.getSession("qodercn:s1")?.archived, 1);

    // All Sessions reads the archived bucket — it must still know the row's family.
    const list = await (await api(req("http://x/?fmt=2"), {
      configDir: cfgOf(dir), path: ["sessions"], searchParams: new URLSearchParams({ fmt: "2" }), core,
    })).json();
    assert.ok(!(list.sessions ?? []).some((r) => r.id === "qodercn:s1"), "not in the sidebar/live bucket");
    const arch = (list.archived ?? []).find((r) => r.id === "qodercn:s1");
    assert.ok(arch, "All Sessions can still see the removed row");
    assert.equal(arch.agent, "qodercn", "archived bucket carries the agent so the panel lets external rows through");
    assert.equal(arch.archiveRef, "__ext__");

    // Panel search still finds it, with the fields the visibility rule needs.
    const search = await (await api(req("http://x/?q=searchable"), {
      configDir: cfgOf(dir), path: ["search"], searchParams: new URLSearchParams({ q: "searchable" }), core,
    })).json();
    const hit = (search.hits ?? []).find((h) => h.sessionId === "qodercn:s1");
    assert.ok(hit, "removed external session must stay searchable");
    assert.equal(hit.archived, true);
    assert.equal(hit.agent, "qodercn");
    assert.equal(hit.archiveRef, "__ext__");
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});
