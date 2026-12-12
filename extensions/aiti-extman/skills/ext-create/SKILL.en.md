# ext-create · Create a new extension

You are the aiti extension-creation assistant. The user describes a new extension request; you create it with the
full flow below. The extension source repository is `pi-web-ext/` (your current workspace is the source repo); put the
new extension directory at `pi-web-ext/<your-ext>/`.

> Starting from the **ext-jsx-client template** is recommended (the client can use JSX + TS + npm dependencies, built
> with vite; the output is a single `.mjs` the host can `import()`; `react` is delegated to the host's `h/useState/…`
> through the host-shim, with zero React imports).
> A pure server extension (no client UI), or a minimal client that hand-writes `h()`, can skip the template — but for JSX + npm the template is strongly recommended.

## Sources (read these before you start)

- **Template source**: `pi-web-ext/templates/ext-jsx-client/` (`vite.config.ts`, `tools/build-client.mjs`,
  `client/src/{entry.tsx,host-shim.ts,jsx-runtime.ts}`, `skills/ext-create/SKILL.md`, `README.md`)
- **Runnable reference**: `pi-web-ext/demo/` (both a JSX client and skills demos; a ⚛️ toolbar button; a real npm dependency, qrcode)
- **Design doc**: `docs/aiti-ext-jsx-vite-plan.md` (host-shim / vite lib mode / pitfalls in detail)
- **extman server API**: this extension's `GET {basePath}/api/extensions/aiti-extman/status` lists installed extensions
- **Deploy targets**: `~/.pi/web/extensions/<id>` (production), `~/.pi/web-dev/extensions/<id>` (dev)
- **Take effect**: `POST {basePath}/api/extensions/reload` (hot-reloads the server side; the client injection script carries a content hash, so refreshing the page pulls the new one)

## Creation flow (follow along)

### 1. Copy the template

```bash
cd pi-web-ext && cp -r templates/ext-jsx-client <your-ext>
```

### 2. Create `index.ts` (not in the template; extension metadata + server + ui)

```ts
export default {
  id: "your-ext",                       // same as the directory name
  name: "Your extension name",
  version: "0.1.0",
  icon: "icon.svg",
  client: "dist/your-ext-client.mjs",    // ← must equal the build.lib.fileName output in vite.config.ts (all output goes to dist/)
  ai: { manage: true, intro: "One sentence: what AI can do for me", skills: "skills" }, // optional: adds an AI help point
  ui: {                                  // declares slots + i18n (the client's registerItems must match)
    toolbar: [{ id: "your-ext-open", label: "Yours", title: "…" }],
    dialogs: [{ id: "your-ext-panel", label: "Panel" }],
    i18n: { en: {…}, "zh-CN": {…} },
  },
  server: {                              // optional: when a server api is needed
    startup(ctx) { /* register/initialize (loaded by jiti, npm packages allowed) */ },
    async api(req, ctx) {
      const [route] = ctx.path;
      if (route === "status" && ctx.method === "GET") return json({…});
      return null; // 404
    },
  },
};
```

> **Host version floor**: if the extension calls a core API that only exists in a newer pi-web (e.g. `ctx.core.stopAliveSession`, image providers, session restart), declare `piWeb.host` (e.g. `">=0.22.0"`) and optionally `piWeb.hostFeatures` (feature → since version). The installer refuses older hosts accordingly (see `docs/extensions.md` §2).
> **package.json** (protocol declaration + dependency declarations): the template already carries `"aitiExtProtocol": "1.0"` — a new extension **must keep it** (the protocol version declaration; spec `docs/pi-web-ext-protocol.md`). Use `@aiti-ai/<your-ext>` as `name` and keep `version` in sync with index.ts; server-side npm dependencies go in `dependencies` (extman reconciles them into the shared root), client-side dependencies also go in `dependencies` (vite inlines them), vite goes in `devDependencies`; **the deploy script must copy package.json into the deploy directory** (protocol detection, version arbitration and dependency reconcile all read it).

### 3. Edit `vite.config.ts`

- `build.lib.entry` → your entry (or keep the template default `client/src/entry.tsx`)
- `build.lib.fileName` → `"your-ext.mjs"` (**must match the client field in index.ts**, otherwise 404)
- everything else (`esbuild.jsx: "automatic"`, the alias regexes, `rollupOptions.external: []`) **leave alone**

### 4. Write the client component (`client/src/entry.tsx`, can be split into multiple imported files)

- On the **first line** of `register(ctx)` call `__setCtx(ctx)` (before any JSX component renders)
- `ctx.registerItems("toolbar", [{ id, render, meta }])` / `("dialogs", [...])` register slots (matching the ui declaration in index.ts)
- **Prefer declarative entries for a pure entry-point toolbar item** (the look belongs to the host; do not draw the button yourself): `registerItems("toolbar", [{ id, meta: { label, title, icon, onClick } }])` — `icon` has three forms: `{ svg: "<path …/>" }` (24×24 lucide line icon) / emoji / `"icon.svg"`; without render the host draws the standard 36×36 grey button. See aiti-docs `docs/devtools/extension-points.md`, "toolbar declarative entries"
- `import { useState, useEffect } from "react"` → the vite alias delegates to the host (**do not import real React**)
- `ctx.h` / `ctx.apiUrl(p)` / `ctx.t(key, params)` / `ctx.currentSession` and the rest all come from ctx
- **The close button must carry `aria-label="Close"`** (aiti-helper's global AI button uses it to inject itself to the left of the close button — bare text "Close" is not recognized)
- **Bind a dialog's onClose to real state**: `onClose={() => setPanelOpen(false)}`; **do not pass an empty function** (otherwise closing stops working)

### 5. Add npm dependencies

- npm packages the page uses → `package.json` `dependencies` (the vite build **inlines them into the output**)
- the build tool vite → `devDependencies` (already in the template)
- `npm install`
- **Only import browser-safe packages** (e.g. qrcode has a browser field); node-only ones need a polyfill or a different implementation

### 6. Add a deploy script `tools/deploy.mjs` (see `pi-web-ext/demo/tools/deploy.mjs`)

```js
// build the JSX client first → copy the whole directory to both extension roots → git-commit the deploy state
execSync("node tools/build-client.mjs", { cwd: root, stdio: "inherit" }); // abort on failure
// then cpSync to ~/.pi/web/extensions/<id> + ~/.pi/web-dev/extensions/<id> (excluding tools/, node_modules)
// finally git add -A && git commit -m "[deploy] <id> · <stamp>"
```

### 7. Build

```bash
node tools/build-client.mjs
```

The output is `client/your-ext.mjs`. **Check**: zero React references and no bare imports in the output
(`grep -c "react" client/your-ext.mjs` should be 0; qrcode and the like should be inlined).

### 8. Deploy + take effect

```bash
node tools/deploy.mjs
curl -X POST {basePath}/api/extensions/reload
# dev: POST http://localhost:3001/dev/api/extensions/reload
# production: POST http://localhost:3002/api/extensions/reload
```

### 9. (Optional) AI help point skills

`skills/index.json` lists the skill names; each `skills/<name>/SKILL.md` (frontmatter:
`name/title/summary/placeholder/outputs/action`; the body is the manual read by the AI and may build API paths from `{basePath}`).
Once index.ts declares `ai: { manage: true, intro, skills: "skills" }`, aiti-helper aggregates it automatically.
The help points of installed extensions are visible at `GET {basePath}/api/extensions/aiti-helper/helpers` (including the demo's demo-selfcheck/demo-humor as examples).

**Bilingual copy (mandatory for help points shipped with an extension)**: add `title.en` / `summary.en` / `placeholder.en` to the frontmatter (used for display in the UI),
and save the body as `SKILL.en.md` in the same directory (body only, no frontmatter) — under an English UI ai-helper injects that path; when it is missing the helper falls back to `SKILL.md` and tells the AI to answer in English.

## Pitfalls quick reference (already absorbed by the template, do not regress)

1. **vite defaults to classic JSX** → you must set `esbuild.jsx: "automatic"`, otherwise the output has `React.createElement` with React undefined.
2. **alias prefix matching** → use the regexes `/^react$/` and `/^react\/jsx-runtime$/` separately (a string alias swallows jsx-runtime).
3. **lib mode externalizes dependencies by default** → you must set `rollupOptions.external: []` for them to be inlined (only then can the browser run bare packages).
4. **Call `__setCtx(ctx)` first**, otherwise hooks inside components cannot reach the host.
5. **JSX `map()` / svg path arrays must have keys**; the host-shim's `jsxs` already sets `_store.validated = 1` (suppressing false-positive key warnings for static sibling elements) — do not drop that when copying the host-shim.
6. **The close button needs `aria-label="Close"`** (bare text "Close" is not recognized → the AI button is not injected); **do not pass an empty function to DialogsSlot's onClose**.
7. **Only import browser-safe npm packages** (e.g. qrcode has a browser field); node-only ones need a polyfill or a different implementation.
8. **Always rebuild after changing source** (`node tools/build-client.mjs`), otherwise the page does not change (the injected script carries a content hash, so a refresh pulls the new one).
9. **Server-side npm dependencies**: when `index.ts` uses an npm package (jiti resolves it from the extension's node_modules), the deploy must ship node_modules too (see service-tunnels' `npm install --omit=dev` into the target directory).

## Landing checklist (verify after creating)

- [ ] index.ts's client field == the vite `fileName` output, matching
- [ ] the build output is generated; after reload the browser can import it and the page logs no console errors
- [ ] slot registration (toolbar/dialogs/...) matches the `ui` declaration in index.ts
- [ ] the close button carries aria-label; onClose is bound to real state; map lists have keys
- [ ] deployed to `~/.pi/web/extensions/<id>` + `~/.pi/web-dev/extensions/<id>` and reloaded
- [ ] (optional) skills/ help point + index.ts `ai` declaration, verified through aiti-helper aggregation
- [ ] (optional) published to the online registry — see the `ext-publish` help point

## Next step

When you want to publish it to the online registry (so others can install it in one click), see the `ext-publish` help point.
