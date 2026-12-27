# codehub-setup · Provider setup guide

Where to configure: pi-web → the CodeHub icon in the top bar (or open CodeHub from the extension manager) → Settings → the **account tree** on the left.
Sensitive values are stored only on the local server (0600, one file per account) and the API never echoes them back; have the user fill them in on the settings page themselves, never ask for a plaintext token.

## Multiple accounts (several accounts on one platform)

One platform can hold several accounts (personal / company / bot); credentials, favorites, recents and caches are isolated per account:

1. The `+` on the right of a platform row in the left tree → fill in the **alias** (e.g. "Work Yunxiao") → "Create and configure";
2. In the form on the right fill in the PAT or go through that platform's OAuth/device code (the shared Client ID of GitHub/GitLab is one for the whole platform, so it need not be re-entered per account);
3. "Set as default" decides which account each surface opens first; the `×` in the row deletes the account (credentials/caches/favorites/recents/unfinished sign-ins are cleaned up together, with a second confirmation);
4. The alias can be changed at any time at the top of the form; **the instance id cannot be changed** (the default account = the platform id, the others = `platform~slug`);
5. After the first successful "Test connection" the alias is taken automatically from the platform account name (once the user has changed it by hand it is no longer overwritten).

Each group's selectors are grouped by platform (`Yunxiao / Personal Yunxiao / Work Yunxiao`) and flattened when there is a single account.

## Yunxiao (zero-config OAuth)

1. Settings → Yunxiao → set Auth to **OAuth** → click "OAuth sign-in".
2. The extension performs metadata discovery + dynamic client registration (DCR) + PKCE (S256) by itself; no app needs to be registered beforehand.
3. Sign in and consent in the browser → you come back to the extension's virtual landing page (`/<basePath?>/aiti-codehub/oauth/yunxiao`); the same-origin exchange completes on that page and it reports success.
4. The callback defaults to `http://127.0.0.1:30141` (the pi-web CLI's default port). **When the current instance uses a different port**, change "Default callback base" in the settings to the actual address (dev example: `http://127.0.0.1:30142/dev`).
5. Not using OAuth: PAT + organization ID. PAT scopes: organization (user read-only), project (project/work item read-only), code management (code group/repository/branch read-only, merge request read-write).

## GitHub (pick one of three: gh CLI / device code / PAT)

**gh CLI (no app registration; recommended for developers already signed in to gh)**: Settings → GitHub → set Auth to **gh CLI** → "Detect gh" → select an account (shows host/login/scopes) → "Save and use".
The token is read on demand via `gh auth token` and lives only in server memory (60s cache); it is never written to config/state. Scopes are decided by gh (may include write scopes); the extension only performs reads.

**Device code (shared app)**:

1. GitHub → Settings → Developer settings → OAuth Apps → New OAuth App → tick **Enable Device Flow**.
2. Copy the **Client ID** (no secret, no callback URL needed) → CodeHub settings → GitHub → fill in "Shared app Client ID" → Save.
3. Click "OAuth sign-in" → the page shows a device code and opens the authorization page → enter the code and consent → the settings page updates by itself.
4. GHES: fill the API base with `https://ghe.example.com` (the device-code endpoint shares the domain).

## GitLab (device code, 17.1+)

1. GitLab → user settings → Applications → create a **non-confidential** app (no secret).
2. Scopes: `read_api`, `read_user`; copy the **Application ID** → CodeHub settings → GitLab → fill in the Client ID → Save.
3. Click "OAuth sign-in" → enter the device code and consent. Self-hosted instances below 17.1 fall back to a PAT.
4. Self-hosted: fill the API base with `https://gitlab.example.com`.

## Gitee (PAT)

1. `https://gitee.com/profile/personal_access_tokens` → generate a private token, tick `projects`, `issues`.
2. Settings → Gitee → PAT → Save → Test connection.
3. Gitee OAuth is not offered this round (to avoid the impression that an app must be registered).

## Troubleshooting

- The Yunxiao callback does not open: confirm "Default callback base" is a local address the browser can reach (the port and `basePath` must be right); `127.0.0.1` does not work across devices.
- The Yunxiao landing page shows `state is invalid or has expired`: start the sign-in again (state is single-use, 10 minutes).
- GitHub/GitLab says a Client ID is required: fill in the shared app Client ID in the settings first.
- Device code expired: click sign-in again; the server-side polling stops immediately on success/cancel/expiry.
- Yunxiao 403: check the PAT scopes and the organization ID; for OAuth users check whether they signed in on the right site.
- Rate limiting: the panel reports the retry time; lists have a TTL cache, so refresh less often.
