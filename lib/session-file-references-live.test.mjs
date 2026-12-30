import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { NextRequest } from "next/server.js";
import { createJiti } from "jiti";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-session-refs-")));
process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
const persistedId = "33333333-2222-4333-8444-555555555555";
// SessionManager.getCwd() resolves a POSIX header cwd to the current drive on Windows,
// so the synthetic home folder carries a drive letter there too.
const ALEX_HOME = process.platform === "win32" ? "C:\\Users\\alex" : "/Users/alex";
const BOB_HOME = process.platform === "win32" ? "C:\\Users\\bob" : "/Users/bob";
const alexDesktop = path.join(ALEX_HOME, "Desktop", "shot.png");
const bobDesktop = path.join(BOB_HOME, "Desktop", "shot.png");
const sessionsDir = path.join(root, "agent", "sessions", "test");
fs.mkdirSync(sessionsDir, { recursive: true });
const timestamp = "2026-09-05T00:00:00.000Z";
fs.writeFileSync(path.join(sessionsDir, `2026-09-05T00-00-00-000Z_${persistedId}.jsonl`), [
  { type: "session", version: 3, id: persistedId, timestamp, cwd: path.join(ALEX_HOME, "repo") },
  { type: "message", id: "m1", parentId: null, timestamp, message: { role: "assistant", content: [{ type: "text", text: "![shot](~/Desktop/shot.png)" }] } },
].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { isBashOutputPathReferencedBySession, isFilePathReferencedBySession } = await jiti.import("./session-file-references.ts");
const { GET, POST } = await jiti.import("../app/api/files/[...path]/route.ts");

const sessionId = "11111111-2222-4333-8444-555555555555";

function withLiveSession(t, live) {
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map([[sessionId, { isAlive: () => true, hasBashOutputPath: () => false, ...live }]]);
  t.after(() => { globalThis.__piSessions = previous; });
}

test("the reply being streamed authorizes the files it names, by the transcript's rules", async (t) => {
  withLiveSession(t, {
    cwd: path.join(ALEX_HOME, "repo"),
    streamingMessage: { role: "assistant", content: [{ type: "text", text: "![chart](/tmp/chart.png) ![shot](~/Desktop/shot.png)" }] },
  });
  assert.equal(await isFilePathReferencedBySession("/tmp/chart.png", sessionId), true);
  assert.equal(await isFilePathReferencedBySession(alexDesktop, sessionId), true);
  assert.equal(await isFilePathReferencedBySession(bobDesktop, sessionId), false);
  assert.equal(await isFilePathReferencedBySession("/tmp/other.png", sessionId), false);
  assert.equal(await isFilePathReferencedBySession("/tmp/chart.png", "22222222-2222-4333-8444-555555555555"), false);
});

test("/api/files enforces allow-list and sessionId authorization on resolved ~/x paths outside project roots", async (t) => {
  // Fork: the file sandbox is opt-in (PI_WEB_FILE_SANDBOX=1); the allow-list gate only applies when it is on.
  const previousSandbox = process.env.PI_WEB_FILE_SANDBOX;
  process.env.PI_WEB_FILE_SANDBOX = "1";
  t.after(() => {
    if (previousSandbox === undefined) delete process.env.PI_WEB_FILE_SANDBOX;
    else process.env.PI_WEB_FILE_SANDBOX = previousSandbox;
  });
  // Fork contract: file paths never travel in a URL; reads go through POST /api/files/get with the path in the body.
  const ask = (filePath, query) => {
    const params = new URLSearchParams(query);
    return POST(
      new NextRequest("http://localhost/api/files/get", {
        method: "POST",
        headers: { Host: "localhost", "Content-Type": "application/json" },
        body: JSON.stringify({
          path: filePath,
          type: params.get("type") ?? "read",
          ...(params.get("sessionId") ? { sessionId: params.get("sessionId") } : {}),
        }),
      }),
      { params: Promise.resolve({ path: ["get"] }) },
    );
  };

  // Without sessionId, with another sessionId, for type=list, for an unreferenced file, or for
  // another user's home folder, /api/files refuses with 403 before touching the filesystem.
  assert.equal((await ask(alexDesktop, "type=read")).status, 403);
  assert.equal((await ask(alexDesktop, "type=read&sessionId=22222222-2222-4333-8444-555555555555")).status, 403);
  assert.equal((await ask(alexDesktop, `type=list&sessionId=${persistedId}`)).status, 403);
  assert.equal((await ask(path.join(ALEX_HOME, ".ssh", "id_ed25519"), `type=read&sessionId=${persistedId}`)).status, 403);
  assert.equal((await ask(bobDesktop, `type=read&sessionId=${persistedId}`)).status, 403);
  // Only the exact ~/x file named in that session passes the 403 gate (404 because the home is synthetic).
  assert.equal((await ask(alexDesktop, `type=read&sessionId=${persistedId}`)).status, 404);
});

test("a streamed MCP result authorizes nothing, as in the file", async (t) => {
  withLiveSession(t, { streamingMessage: { role: "toolResult", toolName: "mcp", toolCallId: "c", content: [{ type: "text", text: "/tmp/chart.png" }] } });
  assert.equal(await isFilePathReferencedBySession("/tmp/chart.png", sessionId), false);
});

test("a ! command's output held beside a run is readable from its live session", async (t) => {
  withLiveSession(t, { hasBashOutputPath: (path) => path === "/tmp/pi-bash-1.log" });
  assert.equal(await isBashOutputPathReferencedBySession("/tmp/pi-bash-1.log", sessionId), true);
  assert.equal(await isBashOutputPathReferencedBySession("/tmp/pi-bash-2.log", sessionId), false);
});
