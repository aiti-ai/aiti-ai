# Extensions

> User guide (installing plugins, where they show up, differences from the terminal): [Using pi Plugins in Pi Web](./pi-plugins.md).

<!-- bundled-extensions: 77 -->

The extension system is this fork's largest addition over upstream pi-web. It turns the browser
UI into a host: extensions ship inside the npm package, live in `~/.pi/web/extensions`, or come
from installed pi packages, and they can add server routes, client panels, capabilities and agent
backends without forking the UI.

This page is the developer-facing contract. The host internals are described in
[ARCHITECTURE.md](../ARCHITECTURE.md) §3 and [docs/agents/extensions.md](./agents/extensions.md);
the intentional differences from upstream are listed in
[docs/fork-divergences.md](./fork-divergences.md).

## 1. Where extensions come from

| Tier | Location | Notes |
|---|---|---|
| bundled | `<pkgDir>/extensions/` | Ships inside `@aiti-ai/pi-web`; 70+ packages; the baseline. `PI_WEB_BUNDLED_EXTENSIONS_DIR` overrides the root. `extensions/demo`, `extensions/sm-demo-source`, `extensions/aiti-crash-fatal` and `_shared` are not shipped. |
| user | `~/.pi/web/extensions/` | Installed or hand-deployed extensions; `PI_WEB_EXTENSIONS_DIR` overrides. |
| extra | `PI_WEB_EXTRA_EXTENSIONS_DIRS` (comma-separated) | Ordered middle tier for shared or team roots. |
| dev | `<pkgDir>/dev-exts/` | Only when the directory exists (development checkouts). |
| pi-plugin | installed pi packages declaring `piWeb` | Discovered from pi's package locations; read-only, never installed by the host. `PI_WEB_PI_PLUGIN_TIER=off` disables the tier; `PI_WEB_PI_PLUGIN_DIRS` adds roots. |

Same-id arbitration: the higher package version wins; on equal or unreadable versions the order is
`source pin > dev priority > root priority`, with root priority `user > extra > dev > pi-plugin >
bundled`. Bundled is always the fallback, so a user copy overrides what the package ships.

Development isolation: `PI_WEB_DEV_DIST=1` switches the default roots to `~/.pi/web-dev/*`, so a
dev server never loads or mutates the production extension set. Explicit
`PI_WEB_EXTENSIONS_DIR` / `PI_WEB_DATA_DIR` always win.

## Plugins with web cards

These plugins draw [web cards](./integrations.md#web-cards-for-extension-tools-and-commands) in Pi Web and keep their TUI in the pi command line.

| Plugin | What it draws |
| --- | --- |
| `npm:@agegr/pi-ask-user` | The agent asks you multiple-choice questions in a card. Try `/ask-user-demo` |
| `npm:@agegr/pi-tic-tac-toe` | `/tic-tac-toe`: a board you play against the agent |
| `npm:@agegr/pi-buddy` | `/buddy`: a 3D robot in a tab on the right that follows the agent's activity |
| `npm:pi-context-view` | `/context`: context usage and the hidden system prompt, tools and injections |
| `npm:@quintinshaw/pi-dynamic-workflows` | `/workflows`: running and saved workflows in a tab on the right, with their phases and agent results |
| `npm:pi-resume-check` | `/resume-check`: messages and tool results outside the selected path, plus the latest compaction boundary |

## 2. Package shape

An extension is an ordinary npm package with a `piWeb` block:

```json
{
  "name": "@aiti-ai/aiti-example",
  "version": "0.1.0",
  "piWeb": {
    "protocol": "1.0",
    "extensions": [{ "id": "aiti-example", "entry": "./index.ts" }]
  },
  "scripts": { "build:client": "node tools/build-client.mjs" },
  "dependencies": { "@aiti-ai/ext-shared": "^0.1.37" }
}
```

- `piWeb.protocol` is the extension protocol (`1.0` today). `aitiExtProtocol` is accepted as a
  legacy fallback. With `PI_WEB_EXT_PROTOCOL_STRICT=1` the host refuses incompatible, missing,
  invalid or too-new declarations; otherwise it logs one warning and keeps a compatibility layer.
- `piWeb.host` declares which pi-web version the extension needs (a version range; optional
  `piWeb.hostFeatures` names the core features that set the floor):

  ```json
  "piWeb": {
    "protocol": "1.0",
    "host": ">=0.22.0",
    "hostFeatures": { "session-restart": "0.22.0" },
    "extensions": [{ "id": "aiti-example", "entry": "./index.ts" }]
  }
  ```

  Ranges accept `>=` `>` `<=` `<` `=` `^` `~`, partial versions (`0.22` / `0.22.x`), `*`, `||` and
  hyphen ranges. Ordering follows the fork version scheme (`0.22.1-aiti.2 > 0.22.1 > 0.22.0`),
  not npm semver prerelease order. The extension manager screens the declaration **before**
  replacing an installed version and refuses a floor above the running pi-web (an explicit
  "install anyway" override exists and is recorded in the install meta); the host warns and badges
  extensions that bypassed the installer and refuses them only with `PI_WEB_EXT_HOST_STRICT=1`.
  Publishing is blocked when the declared floor is newer than the checkout's own pi-web version.
  Undeclared = legacy: no prompt, no badge.
- String entries (`["./index.ts"]`) derive the id from the package name: the `@aiti-ai/` scope is
  dropped, other scopes are kept verbatim (`@scope/thing`). Object entries set the id explicitly.
  Ids may contain one `/`; they are URL and directory segments, so they are validated.
- The entry's default export is the `PiWebExtension` object (`lib/ext/types.ts`): an `id` that
  must equal the derived id, optional `client`, `ui`, and the server hooks.
- A package may declare several extensions; each gets its own id, data directory and client bundle.
- `piWeb.keybindings` declares default shortcuts (additive to protocol 1.0; the entry may declare
  `keybindings` instead — the entry wins):

  ```json
  "piWeb": {
    "protocol": "1.0",
    "extensions": [{ "id": "aiti-example", "entry": "./index.ts" }],
    "keybindings": [
      { "command": "composer.openModelSelector", "key": "mod+shift+m",
        "when": "!terminalFocus && !dialogOpen", "title": "i18n:kb.selectModel" }
    ]
  }
  ```

  `key` applies everywhere; `mac` / `win` / `linux` override it. `mod` is ⌘ on macOS and Ctrl
  elsewhere, `[KeyM]` names a physical key, a chord is two strokes separated by a space. `when`
  is a boolean expression over context keys with comparisons (`platform == mac`). `command` is a
  host action (`composer.openModelSelector`, `composer.focus`, `core.session.new`, …) or the
  extension's own `ext.<id>.<name>`; an extension may bind a host action because host actions are
  public, another extension's private action is refused. The keys ship with the manifest, so they
  work before the client bundle is fetched, and disabling the extension removes them. At runtime
  `ctx.keybindings.register()` adds or removes one; `ctx.actions.define()` publishes an action
  with a title, a category and its handler. The user's overrides live in
  `~/.pi/agent/pi-web-bindings.json` (managed by the `aiti-hotkeys` panel).
- `piWeb.cli` declares terminal command namespaces: `pi-web <name> …` loads the entry
  (through jiti, so TypeScript works) in the pi-web CLI process and calls its `run(ctx)` export
  (or the default export). The context carries `argv` (everything after the namespace),
  `port`, `basePath`, `webRoot`, `extensionsRoot`, `dataRoot`, `agentDir`, `piWebVersion`,
  `extension` and `running` (the answering instance, or null). Built-in command names
  (`start`, `status`, `stop`, `update`, `pi`, …) are reserved; the first declaration by root
  priority wins and a conflict is reported on stderr. The entry returns an exit code
  (`undefined` = 0). `extensions/demo/cli.ts` is the reference sample; `aiti-extman` registers
  the `ext` namespace this way.

Anatomy used by the bundled packages:

```
extensions/aiti-example/
├── index.ts            # server entry (TypeScript, loaded at runtime by jiti)
├── server/             # optional server modules imported by index.ts
├── client/src/         # client source (TSX) built to dist/
├── dist/               # built client bundle (gitignored; shipped in the npm package)
├── tools/              # build-client.mjs, deploy.mjs
├── icons/ + icon.svg   # manifest icon
├── skills/             # AI skills for the extension's helper entry points
├── AGENTS.md           # development notes for AI assistants
└── package.json
```

## 3. Server side

Server entries run under jiti inside the Next.js server process, so TypeScript is loaded directly
with no build step. Hooks (`lib/ext/types.ts`):

- `startup(ctx)` / `shutdown(ctx)` — acquire and release process-wide state.
- `api(req, ctx)` — handle `GET|POST|… /api/extensions/<id>/...`; return `undefined` to pass.
  Routing matches the longest loaded id prefix, so scoped ids work.
- `middleware(req)` — runs for every request, before the core DNS-rebinding gate.
- `onAgentSession(info)` / `onAgentSessionEnd(info)` — attach to sessions; implementations must be
  idempotent, because the host may call them again after idle GC or a hot reload.
- `subscribeEvent(listener)` — session event stream; the host reclaims the previous subscription.

The context (`ExtServerContext`) carries:

| Field | Purpose |
|---|---|
| `ctx.id`, `ctx.dir` | Extension identity and code directory (read-only assets). |
| `ctx.configDir` | Configuration and critical small state (backed up by `aiti-configs`). |
| `ctx.stateDir` | Irreplaceable data: archives, history, statistics, databases, user artifacts. |
| `ctx.cacheDir` | Regenerable data: caches, venvs, logs, large downloads. Safe to `rm -rf`. |
| `ctx.core` | `listSessions`, `getRunningSessionIds`, `getHomeDir`. |
| `ctx.services` | Cross-extension service locator (`provide`/`get`/`require`/`onChange`), keys prefixed with the owner id. |
| `ctx.features` | Feature-gate reads and change notifications. |
| `ctx.sessionProviders` | Register agent backends. |
| `ctx.usageAdapters`, `ctx.sessionAnnotations`, `ctx.invokeAI` | Usage/quota adapters, session annotations, host-side model calls. |

Data lives under `<webRoot>/data/<id>/` (`PI_WEB_DATA_DIR` overrides the root). Nested ids map to
nested directories. **Never** write databases, logs or large files at the config root: the config
tier is small, human-readable and included in config backups.

## 4. Client side

`client/src` is built to `dist/` by the package's `build:client` script (Vite through the shared
build helpers; some packages copy prebuilt `.mjs` files). The manifest serves the bundle
lazily and the host module (`ctx` on the client) provides:

- `ctx.registerItems(slot, items)` — slot entries for the toolbar, session rows, dock panels,
  dialogs, settings takeovers and so on. The authoritative slot union is `ExtSlotName` in
  `lib/ext/types.ts`; the mirror is pinned by
  `extensions/_shared/ext-entry-contracts.test.mjs`, so a typo fails a test instead of silently
  rendering nothing.
- Items carry `meta: { label, icon, onClick }` (the host draws the button) or `render` (the
  extension draws it), optional `feature` gating and `static` markers for the two-phase load.
- `ctx.registerExtService(...)` / `getExtService(...)` — callbacks across extensions. Slot `extra`
  props carry data only; behavior goes through services.
- `ui.provides` — capability takeover. `session-delete` hides the built-in delete button
  (`session-manager` archives first); `session-agent-source` lets `session-manager` pull external
  agent sessions; `queue-panel` makes `ChatInput` hand the queue to the extension.

The host contract for extension dialogs (floating panels, corner buttons, full-screen on small
screens) is owned by `aiti-float` and `aiti-helper`; follow it instead of reimplementing drag,
resize, persistence or the corner buttons.

## 5. Shared library and dependency reconcile

`extensions/_shared/` is the source of the published `@aiti-ai/ext-shared` package (spawn
environment, exec helpers, dock core, icons, composer contract helpers). It is not an extension
and is excluded from the bundled tier; it ships as its own npm package.

Bundled extensions do **not** carry `node_modules`. On first boot,
`bin/bundled-extensions-reconcile.js` computes the union of all bundled extensions'
`dependencies`, installs them into the shared root `<webRoot>/node_modules` (fingerprint-
idempotent) and links `extensions/node_modules` into it, so module resolution walks into the shared
root. If an extension imports a new `@aiti-ai/ext-shared` export from its **server entry**, bump
the extension's dependency floor in the same change: the runtime resolves the shared package from
the shared root, not from the repo checkout.

## 6. Build, deploy, reload

```bash
npm run build:client                       # inside an extension package (or its tools/build-client.mjs)
node tools/deploy.mjs                      # copy into ~/.pi/web{,-dev}/extensions and reload
node scripts/deploy-all.mjs --list         # repo-wide incremental deploy (see --help)
curl -X POST http://127.0.0.1:<port>/api/extensions/reload
```

- Production and development instances have separate extension and data roots; pass the ports
  explicitly when running `scripts/deploy-all.mjs` (`AITI_DEV_PORT`, `AITI_PROD_PORT`).
- `GET /api/extensions/status` reports disabled/failed entries, slots, hooks, dependencies and the
  pi-plugin candidates. `GET /api/extensions/manifest` is what the browser loads.
- Never run `next build` in a dev loop: it writes `.next/` and breaks the dev server.
- Reload does not fire `onAgentSessionEnd`; long-lived state must be rebuilt idempotently.

## 7. Tests and publishing

- Host tests: `npm test` (the Next app, `bin/`, `components/`, `hooks/`, `lib/`, `public/` and `scripts/`).
- Extension tests live beside the code (`extensions/<id>/*.test.mjs`); run one with
  `node --test <file>`.
- Every bundled extension is published as `@aiti-ai/<id>`; `tools/publish-all.mjs` decides
  "changed or not" by a content hash recorded in the published `package.json`, and
  `tools/release-audit.mjs` gates redaction, lockfiles, LICENSE and dist presence. The bundled
  tier itself ships inside the main package, so users never install these individually.
- Start from `extensions/templates/ext-jsx-client/` when creating a new extension. It carries the
  scaffold, the `piWeb` manifest and the contract test expectations.

## 8. Authoring references

- [docs/agents/extensions.md](./agents/extensions.md) — host internals, routes, capability list.
- [ARCHITECTURE.md](../ARCHITECTURE.md) §3 — anatomy, kinds, slots, loading and priority.
- [docs/integrations.md](./integrations.md#host-extensions-shipped-in-a-pi-package) — declaring
  web extensions from a pi package (`piWeb` manifest).
- [extensions/_shared/README.md](../extensions/_shared/README.md) — shared library modules.
