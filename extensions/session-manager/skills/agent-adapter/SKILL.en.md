# agent-adapter · Integrate a new external agent session source

You are the session-manager assistant. The user wants the All Sessions panel to support the sessions of a new AI coding tool.
Goal: write a **contributor extension** (no change to session-manager's source) that registers through the standard slot mechanism,
so the new agent's sessions show up in the panel: viewable, searchable, and importable as a pi session in one click to continue the chat.

## Step 1: Determine the storage shape

First probe where the target agent stores its sessions on this machine (common locations `~/.<agent>/`, `~/.config/<Agent>/`,
`~/Library/Application Support/<Agent>/`). There are four classes:

| Shape | Signature | Difficulty |
|---|---|---|
| Plain-text JSONL | one .jsonl per session | ★ simplest |
| Single-file JSON | one .json per session | ★ easy |
| Plain-text SQLite | state.vscdb / *.db, session data in the tables | ★★ medium |
| Encrypted store / proprietary binary | the file header is not "SQLite format 3" | ★★★ investigate feasibility first |

Use `head -c 200 <file>` to look at the structure; for SQLite use `sqlite3 <file> ".tables"` to look at the tables.

## Step 2: Create the contributor extension (minimal skeleton)

Create a new extension directory (e.g. `pi-web-ext/sm-xxx-source/`) with two files:

**package.json**
```json
{ "name": "sm-xxx-source", "version": "0.1.0", "type": "module" }
```

**index.mjs** — the full template (replace FIXTURE with real parsing):
```js
function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status,
    headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

export default {
  id: "sm-xxx-source",
  name: "SM XXX Agent Source",
  version: "0.1.0",
  ui: { provides: ["session-agent-source"] },   // ← slot declaration; session-manager discovers you through it
  server: {
    async api(req, ctx) {
      const [section, op] = ctx.path;            // path = [agent-source, <op>]
      if (section !== "agent-source") return null;
      const p = ctx.searchParams;
      if (op === "manifest") return json({
        agents: [{ id: "xxx", label: "XXX", dependencyHint: undefined }],
      });
      if (op === "list") return json({ sessions: [
        // id = the sessionId inside that agent; artifactPath is optional (a real file path that can be stat'ed,
        // used for the incremental watermark; a purely in-memory/remote source may omit it)
        { id: "<sid>", artifactPath: "/home/u/.xxx/projects/a/b.jsonl" },
      ]});
      if (op === "session") return json(parseSession(p.get("sid")));
      return null;
    },
  },
};
```

parseSession(sid) returns the normalized structure (fields must line up):

```js
{
  meta: {
    path: "<artifact path or virtual identifier>", id: "<sid>",
    cwd: "/absolute/project/path",          // directory the pi session is written to when imported; provide it when possible
    name: "title (optional; falls back to firstMessage)",
    created: "ISO", modified: "ISO",
    messageCount: N, firstMessage: "...", lastMessage: "...",
  },
  messages: [
    { entryId: "1", role: "user"|"assistant"|"toolResult", ts: "ISO"|null,
      model?: "...", toolName?: "...", text: "message text" },
  ],
}
```

Key points:
- **tool calls degrade to pseudo-text** `🛠 name(args)` (tool semantics do not map across agents)
- **Unknown line types must be skipped**; dirty data must not drop the whole session
- Filter out injected blocks (system-reminder/environment_context etc.) so they stay out of the timeline
- Sub-agent side chains (e.g. CC's isSidechain) are not shown on the main timeline
- For a large store (SQLite), read a copy rather than the original DB (copy it to /tmp, then open it) to avoid lock conflicts

## Step 3: Deploy + verification loop

1. Copy the extension directory to `~/.pi/web-dev/extensions/<id>/`, then
   `POST /api/extensions/reload`
2. `GET /api/extensions/session-manager/sources` → the new agent appears with status=discovered
3. `POST .../sources/activate {"agent":"xxx"}` → ok:true and indexed≥1
4. `GET .../sessions` → an `xxx:<sid>` row appears; `GET .../session-ext?id=xxx%3A<sid>` shows the messages
5. `POST .../import {"id":"xxx:<sid>"}` → returns the new pi sessionId; open it in pi-web to continue the chat
6. In the panel UI: a card appears in the top source strip → click to load → the rows carry a badge → the viewer can import

## Common pitfalls

- **Do not read everything for the watermark**: the manifest only does stat/readdir-level probing and returns in milliseconds
- **Give a real file for artifactPath when possible**: incremental sync skips unchanged sessions by mtime/size; a purely virtual path
  (memory:// etc.) re-parses in full every time, which is slow at volume
- **Several sessions share one db file**: use the virtual fragment `file.db#session:<id>` as artifactPath;
  session-manager stats the real file part
- **id collision**: when the agent id matches a built-in one (claude/qoder/codex/gemini/opencode/cursor/trae/dsh),
  registration is skipped
- **Encrypted store**: when an external binary is needed, write dependencyHint in the manifest and degrade gracefully when parsing fails

## Output

A natural-language explanation: the integration result + how many sessions were discovered/activated + the import verification conclusion. On failure, state which step is stuck, the reason and the suggested fix.
