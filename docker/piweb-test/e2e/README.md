# e2e/ — baked-in copies of the aiti-ai cold-install e2e scripts

`build.sh` fills this directory with the live scripts from the aiti-ai
checkout before `docker build`:

- `e2e-cold-ext-panels.mjs` — extension panel render sweep (playwright)
- `e2e-cold-pi-agent-start.mjs` — real pi subprocess session probe
- `audit-isolated-dirs.mjs` — isolated directory-variable audit

They are a **fallback**: at run time the smoke orchestrator prefers a mounted
checkout (`/aiti/scripts/*`) as long as its playwright version matches the
image's (the browser revision is pinned by playwright, not by the scripts).
A plain `docker build` without `build.sh` keeps only this README and the
corresponding steps report "script not found — skipped".
