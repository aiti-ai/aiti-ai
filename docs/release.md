# Release process

Releases are cut by maintainers and **published only by GitHub Actions**. There is no local
`npm publish` path: the npm `release` script was removed for that reason, and every publish
workflow is `workflow_dispatch`-only — pushing a tag starts no publish by itself.

## 1. Version scheme

Fork versions are `X.Y.Z-aiti.N`:

- `X.Y.Z` is the upstream pi-web core version the build is based on.
- `N` counts fork rebuilds on that core.
- Ordering is Debian/dpkg semantics, not strict semver: the core dominates and the suffix breaks
  ties (`0.16.0-aiti.2 > 0.16.0-aiti.1 > 0.16.0`; `0.16.1 > 0.16.0-aiti.3`).
- The tag is `v<version>`, identical to the npm version and the release asset names. Bare `X.Y.Z`
  is rejected — upstream owns those tags.

`scripts/release-tag.mjs` is the only tag entry point. It refuses a version that is not
`X.Y.Z-aiti.N`, a tag that already exists locally or on `origin`, a dirty working tree, a missing
release-note file, a note without bilingual Highlights, and a note without the user-confirmation
marker.

```bash
node scripts/release-tag.mjs --suggest     # next -aiti.N for the current core version
node scripts/release-tag.mjs --dry-run     # run every guard, write nothing
node scripts/release-tag.mjs               # create the annotated tag
```

## 2. Release notes first (user-confirmed)

Write the notes **before** bumping the version:

```bash
node scripts/draft-release-notes.mjs --tag v<version> --prev v<previous>
```

`releases/v<version>.md` opens with bilingual Highlights (`### 中文` first, then `### English`),
followed by the grouped change lists in English (they are commit subjects). Add
`<!-- release-notes-confirmed-by-user -->` only after the user has explicitly confirmed the draft;
`--skip-notes` is a hotfix-only escape and prints a warning.

Public-surface rules for notes and commit messages:

- Describe user-facing capability and fixes. Never describe security incidents, leaked hosts,
  private address ranges, redaction events, rewritten history, withdrawn/unpublished builds,
  vulnerability details or CVE ids.
- `scripts/draft-release-notes.mjs` drops matching commits automatically; a release-notes gate
  fails the build on any that still reach a note.
- Notes are public forever. If one needs a correction after publication, regenerate the body with
  `scripts/assemble-release-notes.mjs --tag <tag> --prev <prev> --out <file>` and apply it with
  `gh release edit`.

## 3. Cutting a release

1. Bump `package.json` to `X.Y.Z-aiti.N` and commit it with the notes file.
2. Run the local checks (see §5), then create the tag with `scripts/release-tag.mjs` and push the
   commit and the tag.
3. Dispatch the publish workflows in this order (note the ref each one needs):

| Step | Workflow | Result |
|---|---|---|
| 1 | `publish-npm.yml` | Every `@aiti-ai/*` package on the npm registry under the **`next`** dist-tag. `latest` does not move. `--target staging` is available for pre-release verification. |
| 2 | `publish.yml` (`npm_only=true`, ref `v<version>`) | The main package on npm under **`next`**. `npm_only` skips the container job on purpose: the thin image is built `FROM aitiai/pi-web:v<version>-core`, which step 3 has not produced yet. |
| 3 | `publish-docker.yml` (`version_tag=v<version>`) | `aitiai/pi-web:v<version>-core` / `-full` plus the rolling `core` / `full` / `next` tags on Docker Hub, mirrored 1:1 to Aliyun ACR. No `latest`. Its `deps-on-registry` job waits for the main package from step 2 (via `scripts/wait-npm-visible.mjs`, ~23 min on npmjs). |
| 4 | `publish.yml` (`image_only=true`, `image_tag=v<version>`, `image_only_tags=release`, ref `v<version>`) | The thin GHCR image, tagged from the `<version>-core` base built in step 3. Omitting `image_only_tags=release` publishes only a scratch `-thinprobe` tag, and promotion then fails. |
| 5 | `release.yml` (ref `v<version>`) | GitHub Release with the universal archive (`aiti-web-v<version>-universal.tar.xz` + `.sha256`), created with `--latest=false`; the Gitee mirror job runs here. |

`scripts/release-pipeline.mjs --tag v<version>` runs steps 1–5 in exactly this order (resume with
`--from N`) — use it rather than dispatching by hand.

Workflow references matter: `publish-npm.yml` and `publish-docker.yml` run on `--ref main` (with
`-f version_tag=…` for Docker); `publish.yml` and `release.yml` must run on the `v<version>` tag
because their first job checks that the tag matches `package.json`.

## 4. Promote to latest

A verified release stays on `next` until a maintainer promotes it. `promote-release.yml` (wrapped
by `scripts/promote-release.mjs --tag v<version>`) is the only entry point:

- npm: moves the `next` version of every `@aiti-ai/*` package to `latest`.
- Docker: retags `latest` in the three registries to the `<version>-core` image.
- GitHub: marks the release as latest.
- Gitee: keeps the stable release plus the newest `next` release, pruning older ones (the Gitee
  attachment quota is small).
- Records the stable channel for the documentation site and re-syncs the npmmirror mirror.

Promotion is also the rollback path: `--pin --tag v<older>` re-points npm `latest` to a version
that still exists, and the same GitHub / Docker / mirror steps follow.

## 5. Local verification

Before tagging, a maintainer runs at least:

```bash
npm ci
npm test
npx tsc --noEmit
npm run lint
npm run build          # in a clean tree, with no dev-mode environment variables set
node scripts/build-release-archive.mjs
```

Then the release candidate is exercised on a real instance (browser, extension panels, a real
session) and, for npm releases, in a cold install. The exact instance matrix and the staging
registry used for pre-release publishes are maintainer material; the public contract is that a
release is only tagged after the checks above and the notes are confirmed.

## 6. Artifacts

| Artifact | Where |
|---|---|
| Main package `@aiti-ai/pi-web` | npmjs (`next` until promoted), GitHub Releases (archive with checksums) |
| Bundled extension packages `@aiti-ai/*` | npmjs (`next` until promoted) |
| Docker `core` / `full` | `aitiai/pi-web` on Docker Hub, mirrored to Aliyun ACR; rolling `core` / `full` / `next` tags |
| Thin GHCR image | `ghcr.io/aiti-ai/aiti-ai:<version>` and `<major>.<minor>` |
| Release archives | GitHub Release (`aiti-web-v<version>-universal.tar.xz` + `.sha256`), mirrored to Gitee |

The npm mirror (`registry.npmmirror.com`) is synced after promotion, because `latest` moved and the
mirror caches dist-tags.

## 7. Do not

- Do not run `npm publish` locally for `@aiti-ai/*`. CI owns publishing (OIDC/trusted publishing).
- Do not reuse a published version number; npm versions are immutable and burned once published.
- Do not push `--tags`; push the release tag by name.
- Do not put incident narratives into notes, commit messages or release bodies.
