# aiti-hotkeys — default keymap pack

Declares Pi Web's default keyboard shortcuts in `package.json` under
`piWeb.keybindings`. The host's shortcut registry (`lib/ext/keybindings.ts`,
`lib/ext/keybindings-runtime.ts`) reads them from the extension manifest, so a
key is live on the first frame — before this extension's own code would ever
load — and disappears the moment the extension is disabled.

## Keys

| Key (macOS / Windows·Linux) | Action | Scope |
| --- | --- | --- |
| `⌘⇧M` / `Ctrl+Shift+M` | Open the model selector (`composer.openModelSelector`) | Not in the terminal, not under a modal |

`/model` in the composer still works: this shortcut is the same action without
typing.

## How a key is declared

```json
"piWeb": {
  "protocol": "1.0",
  "extensions": [{ "id": "aiti-hotkeys", "entry": "./index.ts" }],
  "keybindings": [
    {
      "command": "composer.openModelSelector",
      "key": "mod+shift+m",
      "when": "!terminalFocus && !dialogOpen",
      "title": "i18n:kb.openModelSelector"
    }
  ]
}
```

- `key` applies to every platform; `mac` / `win` / `linux` override it.
- `mod` is Cmd on macOS and Ctrl everywhere else, so one spec covers all three.
- `[KeyM]` / `[Slash]` name a physical key for layouts that move the letter.
- A chord is two strokes separated by a space (`ctrl+k ctrl+s`).
- `when` is a boolean expression over context keys (`composerFocus`,
  `terminalFocus`, `dialogOpen`, `agentRunning`, `mobile`, `platform`, …) with
  comparisons: `platform == mac`.
- The command must be a host action (e.g. `composer.openModelSelector`) or this
  extension's own `ext.aiti-hotkeys.<name>`.

## Disabling and rebinding

- Disabling the extension in the extension manager removes its default keys.
- User overrides live in the host's binding file (`~/.pi/agent/pi-web-bindings.json`
  in the full setup) and survive disabling this pack; the management panel is
  this extension's client half.

## Notes

- Extension-agnostic: any extension can declare its own `piWeb.keybindings` or
  register a key at runtime through `ctx.keybindings.register()`.
- The registry is the only keyboard listener (plus the composer's own menu
  keys); the host's previous private listener for `Esc` / `Ctrl+Alt+N` was
  folded into it.