import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync as fsReaddirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initJobs, startRecord, getJob } from "../server/jobs.ts";
import { initWorkspaces, addWorkspace } from "../server/workspaces.ts";

/**
 * Two record jobs run at the same time; each decision drives a different tool and
 * answers a different value. The tool bridge keys pending requests by projectId, so a
 * result must never be delivered to the other job's loop.
 */

const FIXTURE = `<!doctype html><html><body>
  <h1 id="t">%%MARK%%</h1>
  <button id="a" onclick="document.getElementById('out').textContent='A'">A</button>
  <button id="b" onclick="document.getElementById('out').textContent='B'">B</button>
  <p id="out">idle</p>
</body></html>`;

function sceneFor(url, mark, selector, expectValue) {
  return {
    name: `conc-${mark}`,
    target: { url, viewport: { width: 480, height: 300 }, headless: true },
    capture: { mode: "jpeg-stitch", fps: 10 },
    pacing: { preStepMs: 20, settleMs: 50, minStepMs: 120, holdScale: 1, postStepMs: 20 },
    vars: { r: "" },
    steps: [
      { action: "goto", url: "{{target.url}}" },
      { action: "ai-decide", id: "pick", prompt: `click ${selector} then answer`, output: "var:r", context: ["dom"], timeout: 90 },
    ],
    __expect: expectValue,
  };
}

test("concurrent decisions keep their tool traffic separate", { timeout: 180_000 }, async () => {
  const { createServer } = await import("node:http");
  const servers = [];
  const mkFixture = (mark) => new Promise((resolve) => {
    const srv = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(FIXTURE.replace("%%MARK%%", mark));
    });
    servers.push(srv);
    srv.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${srv.address().port}/`));
  });

  const urlA = await mkFixture("marker-AAA");
  const urlB = await mkFixture("marker-BBB");
  const root = mkdtempSync(join(tmpdir(), "vs-conc-"));
  const extDir = new URL("..", import.meta.url).pathname;
  let callSeq = 0;

  initJobs({
    stateDir: join(root, "state"),
    cacheDir: join(root, "cache"),
    extDir,
    configDir: join(root, "config"),
    feature: (id) => (id === "jobs.maxConcurrent" ? 2 : undefined),
    invokeAI: async ({ messages }) => {
      const text = messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
      // which page is this? the evidence carries the fixture marker
      const isA = text.includes("marker-AAA");
      const isB = text.includes("marker-BBB");
      // first turn per project: act; second: answer
      callSeq++;
      const acted = actionSeen(text);
      if (!acted) {
        const selector = isA ? "#a" : "#b";
        return { text: JSON.stringify({ tool: "page.click", args: { selector } }), provider: "mock", model: "mock" };
      }
      return { text: JSON.stringify({ value: isA ? "value-A" : isB ? "value-B" : "value-?" }), provider: "mock", model: "mock" };
    },
  });

  function actionSeen(text) {
    // the tool-result line says "You called page.click"
    return /You called page\.click/.test(text);
  }

  const make = (name, url, mark) => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    const scene = sceneFor(url, mark, mark === "AAA" ? "#a" : "#b", mark);
    delete scene.__expect;
    writeFileSync(join(dir, "scene.json"), JSON.stringify(scene, null, 2));
    return dir;
  };

  const dirA = make("demo-a", urlA, "AAA");
  const dirB = make("demo-b", urlB, "BBB");
  initWorkspaces({ configDir: join(root, "config"), stateDir: join(root, "state") });
  // one workspace root; each demo-* directory is a project inside it
  const ws = addWorkspace(root, "conc");
  const idA = `${ws.id}/demo-a`;
  const idB = `${ws.id}/demo-b`;
  try {
    const ra = startRecord(idA, { mode: "record", compose: false });
    const rb = startRecord(idB, { mode: "record", compose: false });
    assert.equal(ra.ok, true, ra.error);
    assert.equal(rb.ok, true, rb.error);
    const deadline = Date.now() + 150_000;
    const wait = async (id) => {
      while (Date.now() < deadline) {
        const job = getJob(id);
        if (job && (job.state === "done" || job.state === "error")) return job;
        await new Promise((r) => setTimeout(r, 200));
      }
      throw new Error(`job ${id} did not finish`);
    };
    const jobA = await wait(idA);
    const jobB = await wait(idB);
    assert.equal(jobA.state, "done", jobA.error);
    assert.equal(jobB.state, "done", jobB.error);

    const readLog = (dir) => {
      const rows = readFileSync(join(dir, "runs", firstRun(dir), "ai-tools.jsonl"), "utf8").trim().split("\n");
      return rows.map((l) => JSON.parse(l));
    };
    const logA = readLog(dirA);
    const logB = readLog(dirB);
    assert.equal(logA.length, 1, JSON.stringify(logA));
    assert.equal(logB.length, 1, JSON.stringify(logB));
    assert.equal(logA[0].args.selector, "#a", `A must click #a, got ${logA[0].args.selector}`);
    assert.equal(logB[0].args.selector, "#b", `B must click #b, got ${logB[0].args.selector}`);
    assert.equal(logA[0].ok, true);
    assert.equal(logB[0].ok, true);
    void callSeq;

    const statusA = JSON.parse(readFileSync(join(dirA, "runs", firstRun(dirA), "status.json"), "utf8"));
    const statusB = JSON.parse(readFileSync(join(dirB, "runs", firstRun(dirB), "status.json"), "utf8"));
    assert.equal(statusA.decisions?.pick?.value, "value-A", JSON.stringify(statusA.decisions));
    assert.equal(statusB.decisions?.pick?.value, "value-B", JSON.stringify(statusB.decisions));

  } finally {
    for (const s of servers) s.close();
  }
});

function firstRun(dir) {
  return fsReaddirSync(join(dir, "runs")).filter((d) => !d.startsWith("."))[0];
}
