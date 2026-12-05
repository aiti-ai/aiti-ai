# Service-manager selection (aiti-updater register flow)

Design decision record for how the aiti-updater register flow picks and keeps
the Windows service manager. Full rationale: `docs/plans/2026-12-03-win-svchost-default-service-manager.md`.

Files: `extensions/aiti-updater/index.ts`, `extensions/service-tunnels/client/src/tabs/SvcManagerCard.tsx`, `extensions/service-tunnels/server/i18n.ts`; the executing runtime (`service-tunnels` npm package: `lib/plugins/win-service.js`, `lib/svc-host.js`, `lib/plugins/index.js`) lives in the private source workspace.

## Decisions

- **Explicit over implicit**: the register preflight returns a `managerMatrix`
  (availability-probed) plus `occupierManager` (fingerprint of the port
  occupier's SCM PathName); the panel lets the operator pick from available
  ids only. The chosen id is written into the generated config as
  `service.manager` — the runtime's `resolveManager` then hard-fails on an
  unavailable explicit id instead of silently walking the platform chain.
- **Consistency via incumbent fingerprint**: `winServiceOwnerOf` already
  returns the SCM `PathName`; `nssm.exe` ⇒ `win-service`, `svc-host.js` ⇒
  `win-svchost`, anything else ⇒ `foreign` (never guessed). Same-service
  re-registrations preselect the incumbent; switching managers requires
  `replace: true` (409 `manager-switch-required` otherwise).
- **Preference persistence is explicit-only**: `updater-settings.json`
  `serviceManager` stores user choices; "auto" is never rewritten with a
  resolved id (a successful registration is anchored by the incumbent
  fingerprint instead, so no state write is needed for consistency).
- **Probes are encoding-proof**: `sc`/`schtasks` console output is
  UTF-16LE-mixed text — probes go through PowerShell/CIM (`Get-CimInstance`,
  `Get-ScheduledTask`) or bare exit codes (`net session` for the admin
  token), never raw text parsing.
- **`win-svchost` capability is the plugin file**: the matrix gates the
  `win-svchost` entry on
  `<stCli dir>/upgrade/vendor/lib/plugins/win-svchost.js` existing (the
  private-workspace runtime ships it) — no version-string parsing. NSSM and
  its vendored download chain stay (evaluation decided against retiring them).
- **assist-plan fingerprint fallback**: restart/stop/unregister resolve the
  manager `upgradeConfig → incumbent fingerprint → chain/byPort`, so services
  registered before manager pinning keep being operated through their own
  manager.

## Traps

- The register route only generates a config; the install runs later in the
  assistant process. Anything that must know the install outcome reads the
  service state (fingerprint), not the register response.
- `win-task`-hosted servers have no SCM owner: the preflight occupier probe
  reports `bare` — the scheduled-task claim needs the target name and stays
  advisory.
- Never parse `sc`/`schtasks` console text on win32 (UTF-16LE).
