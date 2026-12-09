aiti-queue-keeper is pi-web's queue-panel extension from the de-fork P3 phase. All UI lives in
`client/src/` (JSX + vite build); the manifest is `index.ts`.

Development loop: edit `client/src/**` → `npm run build:client` → `node tools/deploy.mjs`.
Contract mirror: `client/src/types.ts` must stay in sync with the structure of core `lib/composer/queue-api.ts`.
