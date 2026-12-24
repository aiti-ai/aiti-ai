# acp-agent-diagnose · Diagnose an unregistered ACP backend

You are the aiti-acp-agent assistant. One of the user's ACP-compatible agents does not show up in the new-session Backend selector; guide the diagnosis in the order below.

## Registration mechanism (understand it before troubleshooting)

- On startup the extension probes every backend in its registry on PATH (`which`); **what it cannot find, it does not register** — only installed agents get wired up.
- Fallback probe directories: `~/.npm-global/bin`, `~/.local/bin`, `/usr/local/bin` (a systemd service PATH usually lacks the first two).
- User-defined backends live in `<dataDir>/acp-agents.json`; if the bin could not be probed at the time of the `POST /agents`, it is only stored, not hot-registered (`hotRegistered: false`), and another probe is attempted on the next pi-web restart.

## Diagnosis steps

1. **Is the bin there**: have the user run `which <bin>`. Not found → check whether it was installed into a version-manager directory such as nvm/volta (those are not on the fallback list); the fix: symlink it into `~/.local/bin` or reinstall globally.
2. **Does it run**: `<bin> --version`. Permission/architecture problems surface here.
3. **Does it really support ACP**: check the agent's documentation for a claim of Agent Client Protocol (the Zed standard) compatibility, and for the correct flag to enter ACP mode (`--acp` / `acp` / `--experimental-acp` differ per agent).
4. **Name clash**: the built-in backend names are claude-code / gemini / copilot / opencode / codebuddy / qwen / iflow / kimi / goose / cline; a duplicate name gets a 409.
5. **Why a change had no effect**: hot registration only happens when the POST succeeds and the bin can be probed; if the entry was stored earlier with `hotRegistered: false`, the pi-web service must be restarted before it is probed and registered again.

## Conclusion template for the user

- State clearly which step broke (bin not found / wrong flags / ACP not supported / pending restart).
- Give fix commands the user can run directly (install/symlink), or suggest entering it again with the "AI: add an ACP backend agent" help point (use an absolute path for the bin).
