# pi-plugin web extension tier (maintainer notes)

Files: `lib/ext/pi-plugin-tier.ts` (discovery + manifest), `lib/ext/loader.ts`
(`loadExtensionFromEntry`, shared-layer fallback), `lib/ext/registry.ts`
(candidates + version-first arbitration + `statusPayload.piPlugins`),
`lib/ext/types.ts` (`ExtensionSource` includes `"pi-plugin"`,
`LoadedExtension.packageRoot/sourceLocation/protocolDeclaration`), the extension
manager (`extensions/aiti-extman`: source chip, roots summary, read-only remove
and update semantics). The author contract is in
[docs/integrations.md](../integrations.md#host-extensions-shipped-in-a-pi-package).
Plan and decisions: the pi-plugin tier is covered in [docs/extensions.md](../extensions.md); the arbitration order is pinned by `lib/ext/registry.test.mjs`.

## Contract

- A pi package opts in with a top-level `piWeb` object in its `package.json`:
  `{ "protocol": "1.0", "extensions": ["./web/index.ts"] }`.
- String entries derive the id from the package name: the `@aiti-ai/` scope is
  dropped (`aiti-git-trace`), every other name is kept verbatim
  (`@scope/thing`). `package.json` is the authority; nothing else is rewritten.
  Object entries (`{ id, entry }`) are for multiple extensions or a different id.
- The manifest is the **single identification mechanism**: `registry.loadAll()`
  reads it for deployed extension directories and the bundled tier too, so a
  package keeps its id wherever it is loaded from. Packages without `piWeb` keep
  the historical directory-name/index fallback.
- Ids may contain `/`, so `GET /api/extensions/<id>/assets/…` and extension APIs
  are resolved by the longest loaded id prefix (`registry.matchExtensionPath`),
  and extension data lives under `dataRoot/<scope>/<name>/`.
- The entry is the ordinary `PiWebExtension` default export; the exported `id`
  must equal the derived id. `client` paths and icons resolve from the entry's
  directory; version/protocol/description metadata come from the package root.
- Discovery never imports extension code: it reads `package.json`, resolves and
  containment-checks the entry (lexical + realpath), and records diagnostics for
  malformed manifests. TUI-only packages have no `piWeb` and are ignored.

## Locations (tier-internal order, lower wins)

`project packages` > `user packages` > `project extensions[]` > `user
extensions[]` > `project .pi/extensions/*` > `~/.pi/agent/extensions/*` >
`<cwd>/pi-plugins/*` > `~/.pi/agent/pi-plugins/*` > `PI_WEB_PI_PLUGIN_DIRS`.

- `settings` packages and explicit `extensions[]` paths come from the SDK
  `DefaultPackageManager` (`resolve({onMissing: "skip"})`); missing packages are
  skipped, never installed.
- Project scope is scanned only when `getProjectTrustStatus()` says the project
  is trusted.
- `~/.pi/agent/extensions/*` and `<cwd>/.pi/extensions/*` are also enumerated
  directly so a web-only package (no pi extension resources) still qualifies.
  `pi-plugins/` dirs are enumerated directly because pi itself does not scan
  them (see `lib/pi-plugins.ts`).
- Packages dedupe by `realpath(packageRoot)`; the first (highest-priority)
  location label wins.

## Arbitration

`lib/ext/registry.ts` collects directory candidates first, then the pi-plugin
candidates from `discoverPiPluginExtensions()`, and arbitrates per id:

1. higher package version (static `package.json` read; disabled ids are never
   probed);
2. equal/unresolvable versions: `source:<id>` pin > dev-priority (dev source
   only) > root order (`user > extra > dev > pi-plugin > bundled`).

This reverses the pre-2026-12-07 order (pin > devPriority > version), per the
user decision recorded in the plan doc. Multi-source groups carry `location`
labels, and a pi-plugin winner over lower-priority sources logs one info line.

## Runtime

- `loadExtensionFromEntry(entry, { dir, packageRoot, sharedFallbackDir })` keeps
  the jiti setup (host SDK virtual module, persistent fsCache) and resolves bare
  imports from the entry; when `@aiti-ai/ext-shared` is missing from the
  package's tree, it aliases the host shared layer
  (`<webRoot>/node_modules/@aiti-ai/ext-shared`) so services/types stay
  single-instance.
- Everything downstream is unchanged except id shape: data dirs
  (`dataRoot/<id>/…`, nested for scoped names), protocol gate
  (`piWeb.protocol`; `aitiExtProtocol` is the legacy fallback), assets/API
  routing (longest id prefix), boot graph/client URLs (slashes are fine),
  disabled list, feature gates.
- In-repo `extensions/*/package.json` all carry `piWeb` (protocol + an entry
  whose id equals the directory name) and no longer carry `aitiExtProtocol`.
  `extensions/_shared/ext-entry-contracts.test.mjs` pins that.
- Disabled ids are skipped before load, so an opted-out plugin never executes.

## Management / observability

- `GET /api/extensions/status` → `piPlugins: { enabled, locations, candidates,
  diagnostics }`; each extension entry carries `source: "pi-plugin"` plus
  `packageRoot`/`location`.
- Extension manager: `pi-plugin` source chip, a roots summary row, no
  npm/registry update verdict (pi owns the install), and `remove` is refused
  server-side for any winner whose source is not `user` (a same-id user copy is
  never deleted by mistake).
- Kill switch: `PI_WEB_PI_PLUGIN_TIER=off`. Extra roots:
  `PI_WEB_PI_PLUGIN_DIRS=/path/a,/path/b`.
- Unit tests create test roots through `RegistryOptions.piPluginOptions`
  (`{ enabled, packageRoots }`), which also keeps the legacy hermetic behavior:
  any existing `*Override` test hook disables the tier unless explicitly enabled.
