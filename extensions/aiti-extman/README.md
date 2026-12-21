# @aiti-ai/aiti-extman

> Extension manager — search / enable-disable / install / online registry

English · [简体中文](./README.zh-CN.md)

## About aiti

This package is part of the **aiti** ecosystem — a personal AI development workbench powered by [pi](https://pi.dev): **aiti-agent** (a self-hosted web workbench built on the open-source [pi-web](https://github.com/aiti-ai/aiti-ai)) plus debug injection into mainstream dev tools (aiti-devtools) and a rich extension system.

- Workbench & monorepo: <https://github.com/aiti-ai/aiti-ai>
- Site: <https://aiti.pw>

Category: System tools · Tags: `extension` · `manager` · `registry`

Screens every install/update against the extension's declared pi-web version floor (`piWeb.host`): an update that needs a newer host is refused with an explicit "install anyway" override, and the panel badges extensions that bypassed the installer.

## Command line

The manager is also the `ext` command namespace of `pi-web`:

```bash
pi-web ext list                    # installed extensions, versions, state
pi-web ext install npm:@aiti-ai/aiti-zcode-agent@next --trust
pi-web ext update --all --check
pi-web ext enable <id>
pi-web ext disable <id>
pi-web ext reload
pi-web ext reconcile               # shared dependencies + pi plugin declarations
pi-web ext plugins                 # declared pi plugins vs. settings.json
pi-web ext registry [query]        # online catalog
pi-web ext status --port 20341 --base-path /win
```

Target an instance with `--port` (default `$PORT` or 30141), `--base-path`
(default `$PI_WEB_BASE_PATH`) and `--root <webRoot>`. Commands work offline
(the server may be stopped); when an instance answers, changes end with an
automatic reload (`--no-reload` skips it).

## Install

Bundled with **aiti-agent** (`@aiti-ai/pi-web`) — enable it from the in-app extension manager (ExtMan / App Center).

Manual install: place this package at `~/.pi/web/extensions/aiti-extman/` and reload pi-web.

## Documentation

- Documentation (English): <https://aiti.pw/en/extensions/aiti-extman.html>
- 文档（中文）: <https://aiti.pw/extensions/aiti-extman.html>
- Extension registry: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## License

MIT
