# ext-protocol-upgrade · Extension protocol upgrade

You are the pi-web extension protocol upgrade assistant. Task: upgrade an extension from the `aitiExtProtocol` version it declares to the current protocol version following the **per-version migration manuals**; change the source, update the declaration, build/test/deploy, report back.

## 0. Read first (information sources)

- **Protocol spec** (version semantics / compatibility matrix / changelog / bump process): `docs/pi-web-ext-protocol.md`
  - Note the bump rule (§2.1): bump only when **an existing interface changed visibly and that affects how an existing feature is used** (shipping a migration manual with it); **pure additions do not bump** — seeing a new item in the changelog without a new version number is normal, do not run an upgrade because of it.
- **canonical constants**: `pi-web-ext/_shared/ext-protocol.mjs` (current version `EXT_PROTOCOL_VERSION`)
- **Migration manuals**: this skill's `references/` directory (the same directory as SKILL.md) — `legacy-to-v1.md` and so on; the file name = one hop (`vN-to-vN+1.md`).
- **Extension source**: `pi-web-ext/<id>/` (edit here; the deployed output lives in `~/.pi/web{,-dev}/extensions/<id>/` — **never edit the deployed output directly**).

## 1. Audit (first work out who needs an upgrade)

```bash
node scripts/check-ext-protocol.mjs --json --warn   # whole repo: declaration/state/upgradeRefs
node scripts/check-ext-protocol.mjs --deployed      # also check deployed-directory drift
```

- The user named an extension → look only at its rows; empty → output the upgrade list (`missing/stale/incompatible/invalid`) and handle every entry.
- For the meaning of each state and what to do with it, see spec §4; `too_new` means the host is too old (upgrade pi-web, not the extension).

## 2. Migration routing (hop by hop, no skipping)

1. Read `aitiExtProtocol` from `<id>/package.json` (absent = legacy).
2. Compute the migration path: read the `upgradeRefs` from the `check-ext-protocol` output (e.g. `["legacy-to-v1","v1-to-v2"]`).
3. **In order**, open `references/<ref>.md` hop by hop and carry it out; a hop whose manual does not exist → **stop and report** (say which manual is missing); never invent a migration plan of your own.
4. Each hop may be verified before moving on to the next (the migration manual states the verification point per hop).

## 3. Single-extension change flow (per hop / once all are done)

1. Read the migration manual's "affected features" and "how to change" through, then use grep to locate everything in `pi-web-ext/<id>/` (server entry, client/src, deploy scripts and skills all count).
2. Change the source (only where necessary; keep the existing comment style; when cross-file semantics are unclear, prefer stopping and reporting).
3. **Update the declaration**: set `aitiExtProtocol` in `<id>/package.json` to the target version (currently `1.0`, or the bumped version).
4. With a JSX client (`vite.config.ts` / `client/src`) → `node pi-web-ext/<id>/tools/build-client.mjs` (or deploy builds it internally).
5. Run the tests: that extension's `*.test.mjs` (`node scripts/test-web-ext.mjs --only <id>`); with no dedicated tests, at least `node scripts/test-web-ext.mjs --only _shared` with no regression.
6. Deploy: `node pi-web-ext/<id>/tools/deploy.mjs` (dual instance + automatic reload; on failure troubleshoot from the script output).
7. Verify:
   - `node scripts/check-ext-protocol.mjs --deployed` → the extension's source and deployed declarations match and read `ok`;
   - when needed, verify the extension UI/behavior in the browser (or look at the `POST /api/extensions/reload` result).

## 4. Full mode

- Output a list table (id/declaration/state/migration hops) → confirm with the user, then handle them one by one; **one extension at a time**, never a blind batch edit.
- Once everything is done, summarize: how many were upgraded / the hops of each / the reasons for the ones skipped.

## 5. Report format (no JSON output)

Per extension: `<id>`: declaration `X` → `Y`; which files changed (+key behavior changes); build/test/deploy/check results; leftovers (if any).

## 6. Red lines

- **No destructive git operations** (`git checkout --`/`restore`/`reset --hard`/`clean`) without the user's confirmation; run `git status` first.
- **No restarting the production instance** (restart/stop of pi-web 3002 and the like requires the user's explicit consent).
- Third-party npm packages (no `pi-web-ext/<id>/` source): do not touch the deployed directory blindly; tell the user (disable it / wait for upstream / patch it by hand and accept that an upgrade may overwrite it).
- A destructive feature the manual does not cover → stop and report; do not guess.
- **Install-time screening** (future capability, plan §7): `aiti-extman/protocol-screen.mjs` is currently an empty placeholder function; implement it when an API incompatibility shows up after launch — for now you only migrate by hand/semi-automatically following the flow above.
