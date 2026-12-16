# asr-server · ASR speech server (8767) operations manual

aiti-ai-input's realtime ASR: `voice-asr-stream.py` (FastAPI) @127.0.0.1:8767 —
`WS /ws/stream` (paraformer-zh-streaming streaming) + `POST /voice/transcribe` (**Qwen3-ASR-0.6B** 2-pass refinement + `context=` model-level hotword biasing).
Runtime environment: **`asr-venv`** (a standalone Python venv with Qwen3-ASR + CPU torch + funasr; `start-stream.sh` prefers it and falls back to `.venv` when it is absent).
Shares its lifetime with pi-web: started through an aiti-cmd PTY session (logs in the ⚡ commands panel); stop it and it just stops — the next voice-input
probe (`/asr/ensure`) starts it again automatically.

## 1. Platforms and scripts

| Platform | Start/stop script (server/ directory) | Port detection | Stop method |
|---|---|---|---|
| Linux | `start-stream.sh` (bash) | `ss -tlnp` | `kill -TERM` |
| macOS | `start-stream.sh` (the same file, branch on `uname`) | `lsof -iTCP:8767 -sTCP:LISTEN -t` | `kill -TERM` |
| Windows | `start-stream.ps1` (powershell) | `Get-NetTCPConnection` (PS7) / `netstat -ano` | `taskkill /PID <pid> /T /F` |

The extension side picks automatically by `process.platform` (win32 → .ps1, everything else → .sh); no manual switching.

## 2. Configuration (config file first; models are never exposed through env vars/command line)

`ASR_STREAM_PORT`(8767) · `ASR_MAX_SECONDS`(60). **Models always go through the config file**
`~/.pi/web/data/aiti-ai-input/asr-config.json` (the ext dataDir): `{ stream_model, offline_model, max_seconds, model_hotwords_max }`;
the service reads it at startup via `ASR_CONFIG_PATH` (**config > env > default**). Switching models goes through the popup dropdown (writes the config + restarts).

**2-pass selectable models**: `Qwen/Qwen3-ASR-0.6B` (default · `context=` hotwords) · `FunAudioLLM/Fun-ASR-Nano-2512` (`hotword=`) ·
`iic/speech_seaco_paraformer_...` (legacy). Qwen3 uses `context=`, the others use `hotword=` (`OFFLINE_IS_QWEN3` decides automatically).
**The 2-pass runs in `asr-venv`** (`start-stream.sh` picks it automatically; carries Qwen3-ASR + CPU torch, first load ~15-50s).
Extension side: `AITI_ASR_STREAM_BASE`(http://127.0.0.1:8767) · `AITI_ASR_SERVER_DIR`(the script directory, which must point at the source server/ that contains asr-venv) ·
`AITI_ASR_START_CMD`(custom start command, the platform default when unset).
Dependencies: funasr/qwen-asr/pypinyin/rapidfuzz/modelscope/torch CPU; non-wav audio needs ffmpeg on PATH.
Model cache: Linux/macOS `~/.cache/modelscope/models/`; Windows `%USERPROFILE%\.cache\modelscope\models\`.

## 3. How to run

```bash
# one-shot (idempotent; default=start)
bash <server>/start-stream.sh             # Linux/macOS
powershell -File <server>\start-stream.ps1  # Windows: start|status|stop|restart
# or through the extension API (http://<pi-web>/api/extensions/aiti-ai-input/asr/control POST {action: start|stop|restart})
# self-healing: every 🎤 press probes it, and it is started when not running (aiti-cmd PTY, live logs in the ⚡ commands panel)
```

## 4. Status check

```bash
curl -s http://127.0.0.1:8767/health    # ok / stream_loaded / offline_loaded / hotwords / hotwordWorkspaces
# through the extension: GET /api/extensions/aiti-ai-input/asr/info (includes running/starting/lastError)
#        GET /api/extensions/aiti-ai-input/asr/effective-hotwords (header x-aiti-cwd: <cwd> → the hotwords actually in effect for the current ws)
```

## 5. Common problems and fixes

| Symptom | Cause | Fix |
|---|---|---|
| Voice input falls back (no live text) | 8767 is not running | One-shot fix A (start + wait for health) |
| health 200 but `stream_loaded/offline_loaded` false | Models warming up (20-60s on first start/after a restart) | Wait; past 3 minutes check the log (downloading / disk full) |
| `hotwords: 0` (hotwords not taking effect) | Not re-pushed after a service restart / the feature is off | One-shot fix B (ensure triggers the re-push); confirm extman `asr.hotwords.count` > 0 |
| Garbled prefix in front of the recognized text (e.g. extensionsextensions) | Old text-level replacement bug (already eradicated) | Confirm voice-asr-stream.py is the current version and restart; **do not** restore funasr `postprocess_hotwords` (the pypinyin empty-string bug) |
| Port taken / orphan process after a reload | The session is gone but the process lingers | `start-stream.sh stop` (kills precisely by port); or `/asr/control {action:stop}` |
| The service will not start | Broken venv / missing dependencies / model download failed | Delete `.venv` and rebuild (the script runs pip install itself); check the tail of `logs/stream.log` |
| Hotwords of two workspaces bleed together | The old single global hotword table | Already split per ws hash; restart the service + let ensure re-push and it recovers |
| Want the log after a restart | — | The last 5 lines of `bash start-stream.sh status`; or that session's stream in the ⚡ commands panel |

## 6. One-shot fixes (the AI executes them in order)

**Fix A (service not running → start it and confirm health)**:
1. `bash <ASR_SERVER_DIR>/start-stream.sh status` (or ps1 status; look at whether 8767 is listening)
2. Not listening → `/asr/control {action:"start"}` (or run the script's start directly)
3. Poll (no infinite loop: a 2s interval, at most 30 times) `/health`: `ok:true` and `stream_loaded:true`; keep waiting for `offline_loaded:true`
4. Still failing → look at the tail of `server/logs/stream.log` to locate it (model download/memory/port conflict) → fix the root cause and repeat 2-3

**Fix B (hotwords lost → trigger a re-push and verify)**:
1. `GET /asr/info` → confirm `hotwordWorkspaces` > 0 and the service is running
2. `POST /asr/ensure` (body `{"cwd":"<target workspace>"}`, or the `x-aiti-cwd` header) → the server fetches + pushes (when hotwords are 0 it ignores the debounce and re-pushes immediately)
3. 3-5s later `GET /asr/effective-hotwords` (same cwd header) → count > 0 and the user's words come first
4. Still 0 → check extman `asr.hotwords.count` (0=off); check whether session-manager is loaded (the `services.hotwords` export; absent means it degrades to empty)

**Fix C (after updating models/upgrading the code)**: `/asr/control {action:"restart"}` → verify with steps 3-4 of fix A.

## 7. Verification criteria (OK standard)

- `/health`: `ok:true`, `stream_loaded:true`, `offline_loaded:true`
- With hotwords on: `hotwords` > 0, `hotwordWorkspaces` ≥ 1
- On a real device: holding 🎤 brings up the candidate panel; 0.6s after release the refined text is inserted with no garbled prefix
