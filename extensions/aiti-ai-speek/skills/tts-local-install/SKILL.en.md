# tts-local-install · Local TTS service (read-aloud mode aiti-ai-speek)

> **The first sentence to the user is always: no commands to type.** Select the "Local" engine in the settings
> panel; everything else (Python environment, dependencies, model download, start) is done by the extension
> automatically. About 300MB the first time, then it starts in a second, and it exits by itself after 30 minutes idle.

## 0. How to tell the user to turn it on (the default answer)

1. Open **Read-aloud settings** (the ⚙ on the playback bar, or the settings entry next to 🔊 in the toolbar);
2. In the **Engine** row, select "**Local**";
3. Wait for the status badge to become **● Running** (the first run shows progress: Python environment → dependencies → model download → load, about 300MB);
4. Pick a voice in the **Voice** dropdown; click it once to preview.

Want "sound right after install" → use **Hojo 40M** (17 built-in voices, 4 Chinese, faster than real time on CPU).
Want "a voice like my own" → switch to **Hojo 80M**; it has **no built-in voices**, so you must first create a cloned
voice in "Voice management" (3-30 seconds of recording + transcript). See the `tts-voice-setup` skill for details.

If the service will not start, the panel already shows the failure reason, the phase progress, the log tail and a
reproducible command — troubleshoot per §3 first; do not send the user off to the command line.

## 1. What I can do for the user (AI actions)

The panel buttons sit on exactly these endpoints (**current instance** dev 30142 / prod 20341, via the host basePath):

| Purpose | Call |
|---|---|
| See status (including prep phase / port / pid / RTF / RSS / log tail) | `GET /api/extensions/aiti-ai-speek/tts/info[?log=1&sizes=1]` |
| Engine availability snapshot | `GET /api/extensions/aiti-ai-speek/engine-status` |
| Probe → bootstrap and start if unreachable | `POST /api/extensions/aiti-ai-speek/tts/ensure` `{}` |
| Start / stop / restart (provider optional) | `POST .../tts/control` `{"action":"start"\|"stop"\|"restart","provider":"hojo-40m"}` |
| Preparation progress (SSE, no polling) | `GET .../tts/progress` |
| Synthesize one sentence directly (verify the pipeline / preview) | `GET .../tts?engine=local&text=...&voice=...` |

`POST /tts/ensure` returns `{running:true}` (already ready) or `{starting:true}` (preparing; read the progress from SSE).
Bootstrapping can take several minutes (a 240-458MB download); meanwhile do not click repeatedly and do not restart pi-web.

## 2. How to choose a provider

| provider | Dependencies | Disk | Voices | Measured on this machine's CPU | Good for |
|---|---|---|---|---|---|
| **hojo-40m** (default) | onnxruntime (installed automatically) | ~240MB model + ~1.3GB venv | 17 built-in (4 Chinese / 13 English) | RTF ≈0.31-0.34 (~1s for 3s of audio) | Everyday read-aloud, usable right after install |
| hojo-80m | + librosa/scipy | ~437MB + venv | **cloned voices only** | RTF ≈1.05, RSS ≈2.2GB | You want your own voice |
| qwen3-0.6b / 1.7b | **you install torch + qwen-tts yourself** | 2.5GB weights (downloaded on first load) | cloned voices (CustomVoice) | unverified (GPU recommended) | The quality tier on a GPU machine |
| stub | none | none | 3 test voices | instant | Troubleshooting: confirm the playback/cache path |

Switching provider restarts the service automatically (the panel says so); voice ids do not carry across providers,
so pick a voice again after switching.

## 3. Troubleshooting (symptom → action)

| Symptom | Action |
|---|---|
| A minimal image (Docker/Alpine-like) has no python3.12 or uv | Nothing to do: bootstrap installs uv automatically and runs `uv python install 3.12` (needs curl or wget plus internet access); with several Pythons installed it prefers the one a venv can use |
| Dependency install is very slow / stuck | It speed-tests pip mirrors automatically (official → Aliyun → Tsinghua, fastest wins); you can also pin one with `AITI_TTS_PIP_INDEX=<url>` |
| First preparation sticks at `download` | Network/mirror problem. "Restart" in the panel resumes the download; if it still fails, have the user configure a proxy or change the source (see §4), **do not download the model by hand** |
| `status=error` / start failure | Read `tts/info?log=1`; if a model file is corrupt, delete `<cache>/tts-service/models` and restart (it downloads again automatically); a wrong onnxruntime version shows up here too |
| The panel stays at "Preparing" | The `prepare.json` phase is the current phase; past 10 minutes, read the log tail first, then decide about a restart |
| No sound, yet it shows ● Running | ① First check whether the voice is empty (this happens after switching to 80M) → guide the user to create a cloned voice; ② preview one sentence to verify; ③ check whether `tts/info.health.requests` is increasing |
| It says "Local speech is not ready" | The service idle-exited or crashed: clicking "Check / prepare" or reading once starts it again automatically (the extension runs ensure once) |
| Port 8768 is taken by another process | The start script moves on to 8769-8778 automatically; see `tts/info.baseUrl` and `runtime.json` for the actual port |
| No Web Speech on a phone | The extension switches to a server-side engine automatically (edge or local); usage is unaffected |
| "Text normalization" unavailable on Windows | pynini has no Windows wheel (the source build fails) → bootstrap skips it by default and records `tn-disabled`; set `AITI_TTS_TN=1` to force an attempt |
| The service fails to start / writes no log on Windows | Read `<cache>\tts-service\logs\spawn.log` (start command line / pid / exit code) and `logs\tts.log` (UTF-8); on Windows the service lives as long as pi-web |

## 4. First preparation / network (only when the AI itself is investigating)

The start script `server/tts-service/start-tts.sh start` does venv → dependencies → model internally (`snapshot_download`,
picking the source automatically: explicit `--hf-endpoint` → `HF_ENDPOINT` → probe huggingface.co → probe hf-mirror).
The user side needs none of these commands; if manual verification really is needed:

```bash
cd <extension dir>/server/tts-service
bash start-tts.sh status                 # run state + log tail
HTTPS_PROXY=http://127.0.0.1:7890 bash start-tts.sh start   # when a proxy is available
bash start-tts.sh start --hf-endpoint https://hf-mirror.com # pin a mirror
bash start-tts.sh stop
```

## 5. Environment and resource constraints

| Item | Notes |
|---|---|
| Python | **3.10-3.12** (Hojo does not support 3.13); bootstrap prefers `uv venv --python 3.12` |
| Port | 127.0.0.1:8768, loopback only; moves on to 8769-8778 when taken |
| Idle exit | 1800 seconds by default (changeable in the panel, 0 = stay resident); after exiting it starts again on next use |
| Memory | 40M ≈0.95GB, 80M ≈2.2GB (including the fp32 promotion); prefer 40M on low-spec machines |
| Disk | 40M: 241MB model + 0.98GB venv (including text normalization pynini ~0.7GB; with "Text normalization" turned off in the panel **0.26GB**) + uv/Python 0.11GB; adding 80M costs about +0.44GB more (venv shared) |
| Logs | `<cache>/tts-service/logs/tts.log` ("Show log" in the panel; also in the ⚡ Commands panel when it was started through aiti-cmd) |

## 6. Cross-extension interface (another extension wants to "say one sentence")

```js
// browser side: one-off announcement (opens the settings panel automatically on failure)
const speak = ctx.getExtService("aiti-ai-speek.speak");
await speak.speak("Build finished", { engine: "local" });
speak.follow(true);          // temporarily toggle read-aloud
speak.openSettings();        // troubleshooting entry point

// server side: synthesize into the cache (backend pipeline)
const tts = ctx.services.get("aiti-ai-speek.tts");
await tts.ensure({});
const { items } = await tts.synthesize({ texts: ["First sentence"] });
const file = await tts.readCached(items[0].key); // { buffer, ext, contentType }
```
