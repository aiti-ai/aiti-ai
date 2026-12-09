# edge-tts-install · Install the backend voice engine for aiti-ai-speek

You are the assistant of aiti-ai-speek (the pi-web "read-aloud mode" extension). edge-tts is Microsoft Edge's
server-side speech synthesis (GitHub `rany2/edge-tts`); its voice quality is more natural than the browser's Web Speech.
This extension uses it as the high-quality tier: once installed it is **preferred by default** (engine = Auto); when it
is not installed, playback falls back to the browser's local speech.

## Read before running: conventions and detection

- The extension's server **detects** the edge-tts executable automatically, in this path order:
  1. the feature `tts.edge.bin` (the path the user/you set in the settings panel or in extman; empty = auto)
  2. `~/.local/bin/edge-tts` (common on Linux/macOS)
  3. `edge-tts` on `PATH` (`which`/`where`)
  4. `~/.local/pipx/venvs/edge-tts/bin/edge-tts` (pipx install)
- **No pi-web restart is needed** after installing: `GET /api/extensions/aiti-ai-speek/voices` re-detects; call it after installing to verify.
- On the first detection of an install → the extension turns the `tts.edge` feature on automatically (once only; if the user turns it off explicitly later, it is not overridden).
- To change the path feature: `POST /api/extensions/aiti-ai-speek/feature` `{ id: "tts.edge.bin", value: "<path>" }`.

## Determine the platform

Use `uname -s` (Linux=`Linux`, macOS=`Darwin`) or `process.platform` (Windows=`win32`).
First check whether Python/pip exists: `python3 --version`; prefer pipx (isolated environment, the least trouble), then uv, then pip.

## Install per platform

### Linux

```bash
# recommended: pipx (isolated, the entry lands in ~/.local/bin/edge-tts)
sudo apt-get install -y pipx 2>/dev/null || sudo dnf install -y pipx 2>/dev/null || true
pipx ensurepath && pipx install edge-tts

# or the uv tool
uv tool install edge-tts   # install uv first: curl -LsSf https://astral.sh/uv/install.sh | sh

# or pip (user level; note PATH must include ~/.local/bin)
python3 -m pip install --user edge-tts
```

### macOS

```bash
brew install edge-tts          # the least trouble (Homebrew has a formula)
# or
pipx install edge-tts          # requires first: brew install pipx && pipx ensurepath
```

### Windows

```bash
# PowerShell (either one)
pip install edge-tts           # installs into the current Python's Scripts directory
pipx install edge-tts          # install pipx first: python -m pip install --user pipx
```

Windows note: the Scripts directory is usually not `~/.local/bin`. After installing, use `where edge-tts` to get the
absolute path; if the extension cannot detect it, write that path into the feature:

```bash
# in a pi-web session (or let the user fill it into the extension settings panel's "edge-tts path" box)
POST /api/extensions/aiti-ai-speek/feature { "id": "tts.edge.bin", "value": "C:\\Users\\<you>\\AppData\\Local\\Programs\\Python\\Python312\\Scripts\\edge-tts.exe" }
```

## Verify (mandatory after installing)

```bash
edge-tts --version          # expected output: edge-tts 7.x.x
edge-tts --list-voices | head -20   # the zh-CN voice list shows up
curl "http://127.0.0.1:<pi-web port>/api/extensions/aiti-ai-speek/voices"   # installed:true means it is in effect
```

## Troubleshooting table

| Symptom | Cause | Action |
|---|---|---|
| `edge-tts: command not found` | not installed / PATH lacks the install directory | install per the matching platform above; reopen the shell after `pipx ensurepath` |
| Synthesis reports network / 403 / timeout | the machine cannot reach Microsoft's edge endpoint, or a proxy is needed | the browser's local speech covers it for now; set the proxy environment variables and retry |
| `GET /voices` returns `installed:false` but `edge-tts` runs | the extension cannot detect that path | write the absolute path from `which edge-tts` into the feature `tts.edge.bin` |
| Synthesis is slow / stalls | the first synthesis makes a network request | that is normal; SHA-256 caching is in place, so a repeated sentence returns instantly |

## Wrapping up

After installing and verifying, tell the user: in Read-aloud settings the "edge-tts status" row shows "● Installed", and
with the engine set to "Auto" it is used by default; every switch in the Voice dropdown reads a sample sentence aloud
("I am xxx, looking forward to serving you").
