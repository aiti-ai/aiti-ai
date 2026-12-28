# Integration Hooks

Three hooks for code that runs alongside Pi Web: a browser event for apps that embed it (an Electron wrapper, for example), a server-side registry for pi extensions, and web cards for an extension's tools and commands. None is needed to use Pi Web.

## Downstream Session Context Menu

Electron wrappers and other downstream integrations can provide a session-row
context menu without patching `SessionSidebar`. Listen for the cancelable
`pi-web:session-row-contextmenu` browser event and call `preventDefault()`
synchronously when the integration will handle it:

```js
window.addEventListener("pi-web:session-row-contextmenu", (event) => {
  event.preventDefault();
  const { id, path, cwd, name, clientX, clientY, refresh } = event.detail;

  void openSessionMenu({ id, path, cwd, name, clientX, clientY }).then((changed) => {
    if (changed) refresh();
  });
});
```

The detail object contains `id`, `path`, `cwd`, optional `name`, pointer
coordinates, and a `refresh()` callback for actions that change the session
list. If no listener cancels the extension event, Pi Web opens its built-in
session menu (pin, rename, fork, mark read or unread, archive, insert into
chat, copy session ID, open in new tab, delete) at the pointer instead of the browser's native context menu.
The row's `⋯` button always opens the built-in menu and does not dispatch the
event. Sessions not yet saved to disk get no built-in menu, so the native one
still appears for them. This hook is browser-side and independent of Pi agent
extensions.

## Extension Session Liveness

Server-side Pi extensions with detached work can prevent automatic idle
session eviction through the versioned global registry:

```js
const liveness = globalThis[Symbol.for("@aiti-ai/pi-web/session-liveness/v1")];
const release = liveness?.version === 1
  ? liveness.register({
      name: "my-extension",
      sessionId,
      sessionFile: sessionFile || undefined,
      isActive: () => detachedJobs.size > 0,
    })
  : () => {};
```

Register once per active extension session and call the returned idempotent
`release` function on session shutdown, replacement, or reload. `isActive`
must be synchronous, cheap, and scoped to the supplied exact session id or
file. Provider errors fail safe by preserving that session. This lease only
affects automatic idle eviction; explicit shutdown and Stop fallback cleanup
still take precedence.

## Web Cards for Extension Tools and Commands

A pi extension can draw one of its tools in Pi Web's own controls instead of
the terminal panel its `ctx.ui.custom` component shows there ([ADR
0008](adr/0008-web-plugins.md)). The extension stays an ordinary pi extension:
the pi CLI loads the same file and ignores both messages below. Pi Web binds
extensions with `ctx.mode` `"tui"`, so the guard pi's docs recommend before
`custom()` (`if (ctx.mode !== "tui") …`) lets it through.

```js
export default function (pi) {
  pi.registerTool({
    name: "ask_user",
    // label, description, parameters …
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const answers = await ctx.ui.custom((tui, theme, keybindings, done) => {
        // Before the factory's first await: this request is answered by the card.
        pi.events.emit("pi-web/v1/claim-ui", { toolCallId });
        return new QuestionnaireComponent(params, theme, done); // the CLI's TUI
      });
      return { content: [{ type: "text", text: format(answers) }], details: { answers } };
    },
  });

  pi.events.emit("pi-web/v1/tool-card", { tool: "ask_user", entry: "./web/card.ts" });
}
```

[`examples/pi-ask-user`](../examples/pi-ask-user) is a complete one: a TUI
questionnaire for the CLI, the host's own dialogs in RPC mode, and its card.

The card is a module whose default export is called like a `ctx.ui.custom`
factory:

```ts
export default function askUserCard(card) {
  // card.el        the card body's element
  // card.tool      { toolCallId, name, args, status: "running" | "done" | "error", result? }
  // card.theme     the app theme's CSS variables (--bg, --text, --accent, --success, …), already applied
  // card.colorScheme, card.locale
  // card.waiting   true while a claimed request is open
  // card.done(v)   while waiting: the extension's done(v)
  // card.cancel()  while waiting: done(undefined)
  render(card.el, card.tool.args);
  return { update(next) { /* status, result, theme or waiting changed */ }, dispose() {} };
}
```

- **Where it exists.** Only where pi registered the tool from that extension:
  a disabled or filtered package, an untrusted project, Chat only and side
  chats have no card. A session read without a runtime uses the cards its
  folder's last session loaded in this server process.
- **Files.** `entry` is resolved inside the tool's own folder (its package
  root, or its extension's directory) and must end in `.js`, `.mjs`, `.ts` or
  `.mts`. TypeScript gets its types stripped as Node does (erasable syntax
  only: no `enum`, no `namespace`). The module is one self-contained file:
  imports are not resolved, so bundle anything bigger first.
- **Sandbox.** The card runs in a `sandbox="allow-scripts"` frame without
  `allow-same-origin` and with `connect-src 'none'`: no cookies, no Pi Web API,
  no network. Inline styles, `data:` and `blob:` images work. A click in the
  card may call `requestFullscreen()`.
- **Fallback.** A card that fails to load, throws, or does not start within 5
  seconds falls back to the default tool card, and a request it was to answer
  shows the extension's own panel, where the TUI component answers it.
- **Answers** are JSON up to 64 KiB.
- **A call from a script.** When another tool makes the call
  (`ctx.executeTool()`, as a Code mode script does), its card shows under that
  tool's call while it waits for the answer, and goes once it has one.

### A command's card

A command's `ctx.ui.custom()` can be drawn by a card too. No tool registered it,
so the claim names the module, where it goes, and what feeds it:

```js
pi.registerCommand("tic-tac-toe", {
  handler: async (args, ctx) => {
    await ctx.ui.custom((tui, theme, keybindings, done) => {
      pi.events.emit("pi-web/v1/claim-ui", {
        entry: "./web/board.ts",           // inside this extension's folder
        placement: "panel",                // or "float", the default
        props: () => game,                 // JSON the card draws, read on each render
        onMessage: (message) => move(message), // what the card's send(message) delivers
      });
      return new BoardComponent(game, theme, done); // the CLI's TUI
    });
  },
});
```

The card gets `card.props` and `card.send(message)` instead of `card.tool`;
`card.done(value)` and `card.cancel()` are the factory's `done`, as for a tool.
Call `tui.requestRender()` when the state changes: that redraws the TUI and sends
the card its new props.

- **`"float"`** takes the extension panel's place, as the TUI component would:
  the session waits on the person until it closes, and Stop closes it.
- **`"panel"`** opens in a right-panel tab and keeps the chat free. The command's
  prompt is handed back once the card is on screen, so the session is idle
  beside it, and Stop leaves it open. Use it for a UI the agent works beside,
  such as a game it plays in turn. A side chat or subagent tab floats it.
- The claim counts only inside a command handler: `entry` is resolved inside
  that command's extension folder, as a tool's card is.

[`examples/pi-tic-tac-toe`](../examples/pi-tic-tac-toe) is a complete one.

## Host Extensions Shipped in a pi Package

A package can ship a full Pi Web **host extension** (server hooks, UI slots,
services, API routes). The same `piWeb` manifest identifies it in every source —
an installed pi package, a deployed extension directory, or the bundled tier —
so there is one identification mechanism, not a directory-name convention.
Declare the entry in the package's `package.json`:

```json
{
  "name": "@example/pi-thing",
  "version": "1.4.0",
  "keywords": ["pi-package", "pi-web"],
  "pi": { "extensions": ["./src/index.ts"] },
  "piWeb": {
    "protocol": "1.0",
    "extensions": ["./web/index.ts"]
  }
}
```

- **The extension id derives from the package name.** Our own npm scope is
  dropped (`@aiti-ai/aiti-git-trace` → `aiti-git-trace`, matching the deployed
  directory); every other name is kept exactly as declared
  (`@example/pi-thing` stays `@example/pi-thing`). Pi Web resolves request paths
  by the longest loaded id prefix, so a scoped id works in asset and API URLs,
  and its data directory nests as `data/<scope>/<name>/`. When one package ships
  several extensions, or the id must differ from the name, use the object form:
  `"extensions": [{ "id": "thing-tools", "entry": "./web/tools.ts" }]`.
- **`piWeb.protocol`** is the Pi Web extension protocol version (currently
  `1.0`). It replaces the old `aitiExtProtocol` field, which Pi Web still reads
  as a legacy fallback for packages that have not migrated yet.
- **The entry** is an ordinary Pi Web extension module: its default export is the
  extension object (`id`, `name`, `ui`, `server`, `client`, …), and the exported
  `id` must equal the derived id. Relative paths inside the entry (`client`,
  icons) resolve from the entry file's directory.
- **Discovery is read-only and static.** Pi Web reads `package.json` files; it
  never imports TUI extension code, installs packages, or runs anything during
  discovery. Any pi registration location works: `settings.json` `packages`
  (npm, git, local), explicit `extensions` paths, `~/.pi/agent/extensions/`,
  the `pi-plugins/` convention dirs, and `PI_WEB_PI_PLUGIN_DIRS`. Deployed
  extension directories and the repo/bundled tier are read through the same
  manifest. Project-scope packages load only after the project is trusted.
  `PI_WEB_PI_PLUGIN_TIER=off` disables the installed-package tier.
- **Our own extension packages all declare it.** Every `extensions/*` package in
  this repository carries a `piWeb` manifest whose entry id equals its directory
  name, so installing one with `pi` adds no second identity. Adding the manifest
  does not install anything into a pi location.
- **Arbitration.** When the same extension id exists in several places, the
  higher package version wins. Ties (or versions that cannot be compared) fall
  back to the extension manager's source pin, the dev-priority switch, then the
  root order `user > extra > dev > pi-plugin > bundled`. The extension manager
  shows every candidate and lets you pin one.
- **Dependencies and client bundles** follow the extension package rules: put
  runtime imports in `dependencies` (a missing `@aiti-ai/ext-shared` falls back
  to the host's shared layer), and ship a prebuilt, self-contained `client`
  bundle.
