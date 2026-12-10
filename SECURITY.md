# Security Policy

## Reporting a vulnerability

Please do **not** report security issues through public GitHub issues.

Use GitHub's **private vulnerability reporting**: open the repository's
**Security** tab and choose **Report a vulnerability**. This keeps the details
out of the public tracker until a fix ships.

If private reporting is unavailable for some reason, open a public issue with
a minimal, non-sensitive description (no exploit details, no internal
endpoints) and note that it is a security report — we will follow up by
enabling the private channel for the discussion.

## What to include

- A minimal reproduction (steps, or a diff/patch if possible)
- Affected version(s): the npm package `@aiti-ai/pi-web`, the Docker images
  (`aitiai/pi-web` core / full), or a specific extension/plugin package
- Impact estimate, if you have one

## Supported versions

Security fixes target the current release line: the newest version published
to npm under the `latest` dist-tag and its matching Docker image tags.
Older releases are not patched retroactively; please upgrade first and
reproduce against the newest build before reporting.

## Supply-chain notes

- npm packages are published with provenance attestation from this
  repository's GitHub Actions workflows.
- Docker images are published to Docker Hub, GHCR and Aliyun ACR with
  byte-identical manifests; verify by digest, not by tag.
- Dependency updates flow through Renovate with a minimum release age
  (cooldown) before anything is picked up.
