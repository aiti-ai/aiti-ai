# @aiti-ai/aiti-hotkeys

> Default keymap pack **and** the shortcut manager for Pi Web — bindings declared in `package.json` and dispatched by the host registry, plus a rebind/record/conflict/enable panel, a `mod+/` cheat sheet, and tooltips that always show the live chord

English · [简体中文](./README.zh-CN.md)

## About aiti

This package is part of the **aiti** ecosystem — a personal AI development workbench powered by
[pi](https://pi.dev): **aiti-agent** (a self-hosted web workbench built on the open-source
[pi-web](https://github.com/aiti-ai/aiti-ai)) plus debug injection into mainstream dev tools
(aiti-devtools) and a rich extension system.

- Workbench & monorepo: <https://github.com/aiti-ai/aiti-ai>
- Site: <https://aiti.pw>

Category: System tools · Tags: `shortcuts` · `keybindings` · `hotkeys` · `registry` · `chord` · `manager` · `tooltip`

## What it does

- **Shipped keys** — the default chords, declared in this package's `package.json`
  (`piWeb.keybindings`) and served with the client manifest, so they are live on the first frame,
  before any bundle is fetched.
- **The manager** — an action tree with search (by action or by key), recording (one combo, or two
  within 1.2 s for a chord), reset, per-action disable, a master switch, conflict groups, and
  import/export of the user layer with a `old → new` preview before anything is applied.
  Modifier-only gestures (Search Everywhere's double Shift) cannot be expressed as chords: they
  are shown as a dashed read-only pill on their action row, not recordable or rebindable.
- **The cheat sheet** — `mod+/` (or `?` when no text field has focus) lists the bindings that would
  fire *right now*: the host evaluates each `when` first, so a hint never promises a dead key.
- **Live tooltips** — any element carrying `data-aiti-shortkey="<command>"` gets the current chord
  appended to its `title` and follows a rebind, a disable or an extension reload.
- **A registry for every extension** — declare shortcuts in `package.json` or register them at
  runtime; the host owns matching, guards, chords, platform quirks and the user layer.

## Keys

| Key (macOS / Windows·Linux) | Action | Declared by |
| --- | --- | --- |
| `⇧⌘M` / `Ctrl+Shift+M`, or `⌥⌘M` / `Ctrl+Alt+M` | Open the model selector | this extension |
| `⌥⌘C` / `Ctrl+Alt+C` | Compact the context | this extension |
| `⌘/` / `Ctrl+/`, `?` (no text focus) | Shortcut cheat sheet | this extension |
| `⇧⌘A` / `Ctrl+Shift+A` (or `⇧⌘P` / `Ctrl+Shift+P`, not on Firefox) | Open the app center (command catalog) | this extension |
| `⌘B` / `Ctrl+B`, or `Alt+1` | Toggle the sidebar | this extension |
| `⌘J` / `Ctrl+J` (not on Firefox), or `⌥⌘J` / `Ctrl+Alt+J` | Toggle the right panel | this extension |
| ``⌘` `` / ``Ctrl+` ``, or `Alt+F12` | Open a terminal | this extension |
| `⌘,` / `Ctrl+,`, or `⌥⌘S` / `Ctrl+Alt+S` | Open settings | this extension |
| `⌘K ⌘S` / `Ctrl+K Ctrl+S`, or `⌥⌘K` / `Ctrl+Alt+K` | Keyboard shortcut settings | this extension |
| `/` (no text focus) | Focus the input box | this extension |
| `⌃⌥N` / `Ctrl+Alt+N` | New session | host defaults |
| `Esc` | Stop the running agent | host defaults |

## Declaring your own shortcuts

```json
"piWeb": {
  "protocol": "1.0",
  "extensions": [{ "id": "my-ext", "entry": "./index.ts" }],
  "keybindings": [
    { "command": "composer.openModelSelector", "key": "mod+shift+m",
      "when": "!terminalFocus && !dialogOpen", "title": "i18n:kb.selectModel" }
  ]
}
```

- `key` applies everywhere; `mac` / `win` / `linux` override it; `mod` is ⌘ on macOS and Ctrl
  elsewhere; `[KeyM]` is a physical key; two strokes separated by a space make a chord.
- `command` is a host action (`composer.*` / `core.*`) or your own `ext.<id>.*`.
- `when` is a boolean expression over context keys with comparisons (`platform == mac`,
  `dialogOpen > 0`); an unknown identifier is false.

At runtime: `ctx.actions.define({ id, title, category, run })` and
`ctx.keybindings.register({ command, key, when })`. To read or manage:
`pi-web.keybindings` (`label`, `active`, `snapshot`, `document`, `save`, `defaults`, `removalFor`)
and `pi-web.actions` (`list` / `run` / `subscribe`).

## Notes

- User overrides live in `~/.pi/agent/pi-web-bindings.json`; disabling this extension removes the
  default keys it declares but keeps your overrides.
- macOS Option turns a key into `µ` or a dead key (the physical key decides then); Windows AltGr is
  Ctrl+Alt and only the character decides, so real text is never swallowed.
- `localStorage["pi-web:keybindings-debug"] = "1"` logs every press with the candidates and the winner.

## Development

```bash
npm install
node tools/build-client.mjs   # client/src/*.tsx → dist/aiti-hotkeys.mjs
node tools/deploy.mjs         # copy into ~/.pi/web{,-dev}/extensions/aiti-hotkeys and reload
```

## Install

Bundled with **aiti-agent** (`@aiti-ai/pi-web`) — enable it in the in-app extension manager
(ExtMan / App Center).

Manual install: place this package at `~/.pi/web/extensions/aiti-hotkeys/` and reload pi-web.

## Documentation

- Documentation (English): <https://aiti.pw/en/extensions/aiti-hotkeys.html>
- 文档（中文）: <https://aiti.pw/extensions/aiti-hotkeys.html>
- Extension registry: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## License

MIT