# @aiti-ai/aiti-search-everywhere

> One search box for **Pi Web** — commands, sessions and files from a centered palette, opened with
> `Ctrl+P` (`⌘P`) or a double `Shift`, blending IDEA's range tabs with VS Code's prefix operators.

English · [简体中文](./README.zh-CN.md)

## About aiti

This package is part of the **aiti** ecosystem — a personal AI development workbench powered by
[pi](https://pi.dev): **aiti-agent** (a self-hosted web workbench built on the open-source
[pi-web](https://github.com/aiti-ai/aiti-ai)) plus debug injection into mainstream dev tools
(aiti-devtools) and a rich extension system.

- Workbench & monorepo: <https://github.com/aiti-ai/aiti-ai>
- Site: <https://aiti.pw>

Category: Interface · Tags: `search` · `quick-open` · `command-palette` · `providers`

## What it does

- **One entry**: `Ctrl+P` / `⌘P` (host registry, rebindable in Keyboard Shortcuts) or the
  IDEA-style double `Shift` gesture; on touch devices double-tap the empty composer or
  the blank message area, or use the App Center command `Search Everywhere`.
- **Ranges and prefixes are one state**: `>` commands, `/` files, `s ` sessions, `p ` prompts, `d ` documents,
  `w ` work items (CodeHub), `?` help; the range chips and `Tab` write the same prefix.
- **Prompt history**: the `p ` range lists your own messages, newest first, with
  `Current session` / `All sessions` / `Archived` scopes. A checked **Favorites** box (the
  default) also merges the prompts saved in aiti-prompts, so old favorites stay searchable.
  `Ctrl+2` or `Ctrl+I` appends the selected prompt to the composer (a file result inserts
  `@path`), never sends it. The history icon in the composer (or `Ctrl+Shift+H`) opens it
  directly; it shares the spot with the × clear button (icon when empty, × when there is content).
- **Providers are a public service**: `aiti-search-everywhere.providers` (`register / list /
  subscribe`), so another extension adds a source without touching this bundle.
- **Recent list**: the empty state shows the last opened results whose provider can reopen them
  (`localStorage`, max 8).
- **Keyboard first**: `↑↓` select (↑ on the first row returns to the input), `PageUp`/`PageDown`
  move a page, `Home`/`End` jump to the ends, `Enter` open, `Ctrl+2`/`Ctrl+I` insert,
  `Tab`/`Shift+Tab` range, `Esc` close; the sheet at the bottom reads the live chords from the
  host registry (including the double-`Shift` gesture).
- Cancellable queries (one `AbortController` per keystroke, 200 ms debounce), per-provider failure
  isolation and stale-response rejection.

## Development

```bash
npm install
node tools/build-client.mjs   # client/src/*.tsx → dist/aiti-search-everywhere.mjs
node --experimental-strip-types --test client/src/*.test.mjs
node tools/deploy.mjs         # copy into ~/.pi/web{,-dev}/extensions/aiti-search-everywhere
```

## License

MIT
