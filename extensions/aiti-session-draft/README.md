# @aiti-ai/aiti-session-draft

> Floating, dockable draft pad for the next new session: keep collecting text and screenshots while reading an old session, then send or hand the whole draft to the full new-session page.

English · [简体中文](./README.zh-CN.md)

## What it does

When a fresh composer has content and you open any old session, the draft is parked instead of disappearing. This extension shows that parked draft as a pad you can keep writing in:

- **Paste or drop screenshots and text** while the old session stays open.
- **Float, dock right, dock left (DockStack), or minimize** to a corner bar.
- **Join from other extensions**: the client service `aiti-session-draft` exposes `add / open / getState / subscribe`; `aiti-msg-smart`'s "new session" action routes here when the pad is available.
- **Send without switching**: the host runs the normal new-session pipeline (preparers, model/tool options, server checks) in the background and clears the draft on success.
- **Or open the full page**: every character and image goes back to the real new-session composer where all options are editable.

The draft itself is not a copy: it is the host's parked new-session slot (`parked-new:<cwd>`), so crash recovery, the next fresh composer and this pad all read and write the same object.

## Requirements

- pi-web with the `pi-web.newSessionDraft` client service (this repository's host).
- Optional enhancers: `aiti-float` (drag/resize/dock), `aiti-draft-keeper` (draft slots), `session-manager` (sidebar DockStack), `aiti-ai-input` (inline suggestions).

## Development

```bash
npm run build:client   # vite build -> dist/aiti-session-draft.mjs
node tools/deploy.mjs --dev
```

## License

MIT
