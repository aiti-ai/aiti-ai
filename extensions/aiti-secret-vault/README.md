# aiti-secret-vault (pi-web extension)

Web management surface for the encrypted vault owned by the pi package
`@aiti-ai/pi-secret-vault`.

Enabling this extension declares that pi package in pi settings (`piWeb.piPlugins`), so pi installs it on the next session start; the pi TUI and Pi Web share that one install. Install it or `pi-secret-mask`, not both (the same-session handshake makes mask yield when both are present).

- Toolbar key icon → dialog with two tabs:
  - **Vault**: weak-password warning on add/rotate (dictionary/short/low-entropy), weak-entry count and per-row `⚠` badge; entries (alias / scope / description / tags / version / last use), add or rotate
    (value field is write-only), reveal (display + copy), delete (two-step), and a bottom-left icon bar for
    lock/unlock, refresh and the unlock-mode switch (keyfile ↔ OS keychain, re-encrypts with a fresh key).
    Each row prints its masked token under the alias and the search box matches alias / description / tag /
    scope / **token**, so a `rsec_<hash8>` copied from a chat leads straight to its alias.
  - **Sessions**: zero-value records written by the pi extension (session id, cwd, landing mode,
    mounted alias names). Useful to see which session currently holds a mounted alias.
- The extension talks to the same files as the pi extension:
  `~/.pi/agent/secret-vault/{global.json, vault.<cwdHash8>.json, config.json, master.key?}`.
- Values never go to the AI/model: browser → local pi-web server → encrypted vault. The API is
  same-origin behind pi-web's authentication; responses are `cache-control: no-store` and values
  are never logged.

## Pre-send check (composer gate)

Before a message leaves the composer the extension scans it with a **stricter** rule set than
auto-masking (relaxed keyword-bound values plus standalone machine-shaped tokens) and asks:

- **Mask and send** — the value is encrypted into the vault first, the message text becomes the
  stable vault placeholder (`rsec_<hash8>`); the model never sees the plaintext.
- **Send as-is** / **Cancel** (cancel keeps the composer untouched).

Details:

- `ui.clientImmediately: true` on purpose: the gate is registered by the client bundle, so a lazy
  client would only materialize when the dialog is opened and the gate would silently not exist.
- "Do not ask again this session" remembers the answer in `sessionStorage`; the dialog header has a
  persistent on/off toggle (`localStorage`).
- Wired into every send path: Enter, steer/follow-up while streaming, new-session fork, side chat.
  Cancelling never clears typed text, and text typed while the dialog is open is preserved.
- A locked vault or a failed write cancels the send — a mask that did not happen never sends
  plaintext. Messages over 20 KB skip the gate (auto-masking still applies agent-side).
- API: `POST /preflight/scan` returns masked previews only, `POST /preflight/mask` takes candidate
  indices from a deterministic re-scan. Values never travel back to the browser.

The agent side (`@aiti-ai/pi-secret-vault`) resolves those placeholders against the vault on
`input`/`context`, so tool arguments still get the real value and the unresolved-token guard
stays intact.

## Looking up a masked value

- **Search the token here**: paste the `rsec_<hash8>` from the chat (the whole line works — the search
  extracts the token) into the search box; tokens are derived from the alias, so this equals an alias search.
  Then **Reveal** for the plaintext.
- **Ask the AI to write it to a file, then open the file in your terminal** — tool writes land with the real
  value, so `cat`/an editor shows it; the masking only applies to text entering the model. ⚠️ **Delete the file
  when you are done** (plaintext on disk is another copy of the secret), and do not paste the content back into
  the chat (it gets masked again).

Session-scoped placeholders (pi-secret-mask entries, `plain`/`ephemeral` landing) are not in the vault and
cannot be found by the search — use `/secret list` in the TUI or the file method.

Server dependency: `@aiti-ai/secret-vault-core` (AES-256-GCM store, keyfile/keychain backends).
Shared-root `node_modules` is reconciled by aiti-extman from the extension's `dependencies`.

Deploy: `node tools/deploy.mjs` (or `node scripts/deploy-all.mjs --only aiti-secret-vault`).
