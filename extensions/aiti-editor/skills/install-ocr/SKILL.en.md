# install-ocr · Prepare the OCR environment on the server

The user cannot see the text-recognition (OCR) button in the image viewer, or clicking it returns empty results /
garbled Chinese — that means **the machine hosting the pi-web service has no usable OCR engine**. Your session shell
runs on the same machine as the pi-web service, so just install it locally.

## Fastest path: one-click auto-install (new)

The extract-text button in the image viewer is now **always visible**: when OCR is missing, clicking it opens
an install card; "Auto-install" runs the server-side installer, and on failure the UI automatically opens this skill
in aiti-helper and sends you the error summary.

You can call the same endpoint yourself (NDJSON progress stream; the last line is `{"type":"done","ok":...}`):

```bash
curl -N -X POST "{basePath}/api/extensions/aiti-editor/ocr/install" \
  -H 'content-type: application/json' -d '{"confirm":true}'
```

It runs a fixed command table per platform (Linux: apt/dnf/yum/pacman/apk/zypper, escalating only through passwordless
`sudo -n`; macOS: brew; Windows: winget), and when the Chinese language data is missing it downloads
`chi_sim.traineddata` into a writable tessdata directory and sets `ocr.json.tessdataDir` (no root needed).
If the endpoint still reports unavailable, fall back to the manual steps below.

## Steps

1. **Probe the current state first** (`refresh=1` bypasses the 10-minute language-pack cache):

   ```
   curl -s "{basePath}/api/extensions/aiti-editor/ocr/status?refresh=1"
   ```

   - `available: true` and `langs` contains `chi_sim` (needed to recognize Chinese) → ready: report `provider`/`bin`/`langs`, have the user **refresh the page** and try again, then stop (do not reinstall).
   - `available: true` but `chi_sim` is missing → skip the engine install and go straight to step 4 for the language pack.
   - `available: false` → go to step 2 and install the engine.

2. **Determine the platform**: `uname -s`
   - `Linux` → step 3
   - `MINGW*` / `MSYS*` / `CYGWIN*` (Windows, git-bash) → step 3b
   - `Darwin` → `brew install tesseract tesseract-lang`, then skip to step 4

3. **Linux install** (use the command matching the actual distribution; when `sudo` asks for a password **do not retry
   repeatedly** — hand the command to the user to run):

   | Distribution | Command |
   |---|---|
   | Debian / Ubuntu | `sudo apt-get install -y tesseract-ocr tesseract-ocr-chi-sim tesseract-ocr-eng` |
   | Fedora / RHEL | `sudo dnf install -y tesseract tesseract-langpack-chi_sim tesseract-langpack-eng` |
   | Arch | `sudo pacman -S --noconfirm tesseract tesseract-data-chi_sim tesseract-data-eng` |
   | Alpine | `sudo apk add tesseract-ocr tesseract-ocr-data-chi_sim tesseract-ocr-data-eng` |
   | openSUSE | `sudo zypper install -y tesseract-ocr tesseract-ocr-traineddata-chinese-simplified` |

3b. **Windows** (call winget from git-bash, about 100MB; let the command return patiently):

   ```bash
   winget install --id UB-Mannheim.TesseractOCR -e --silent --accept-source-agreements --accept-package-agreements
   ```

   Default install location `C:\Program Files\Tesseract-OCR\tesseract.exe`.
   ⚠️ On Windows pi-web is usually started by an **nssm service**: the service's `PATH` is a snapshot from before the
   install, so afterwards the service **cannot see** the new directory. Do not restart the service here — write the
   config so the extension knows the path (step 5).

4. **Add the Chinese language pack** (when `chi_sim` is missing):

   ```
   tesseract --list-langs
   ```

   No `chi_sim` → download it into the tessdata directory (usually `/usr/share/tesseract-ocr/5/tessdata/` on Linux,
   `C:\Program Files\Tesseract-OCR\tessdata\` on Windows):

   ```
   curl -L -o <tessdata>/chi_sim.traineddata \
     https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/main/chi_sim.traineddata
   ```

   (If the download fails, try `tessdata_best` or a gitee mirror; prefer the mirror when the extension host is in mainland China.)

5. **Point at the executable when PATH cannot see it** (Windows service / custom install path):

   Write `<dataDir>/aiti-editor/config/ocr.json` (prod defaults to `~/.pi/web/data/aiti-editor/config/ocr.json`, dev is
   `~/.pi/web-dev/data/...`; in a container it is `$PI_WEB_DATA_DIR/aiti-editor/config/`):

   ```json
   { "bin": "C:/Program Files/Tesseract-OCR/tesseract.exe", "langs": "chi_sim+eng" }
   ```

   The same file can also switch to the MCP engine (the result is plain text with no coordinates, so the UI degrades to
   a copyable text box):

   ```json
   { "provider": "mcp", "mcp": { "url": "http://127.0.0.1:8931/mcp", "tool": "ocr_image", "args": { "image": "{{dataUrl}}" } } }
   ```

6. **Verify** (always with `refresh=1`):

   ```
   curl -s "{basePath}/api/extensions/aiti-editor/ocr/status?refresh=1"
   curl -s -X POST "{basePath}/api/extensions/aiti-editor/ocr" \
     -H 'content-type: application/json' \
     -d '{"src":"data:image/png;base64,<base64 of a small image with Chinese and English text>"}'
   ```

   Pass criteria: `available: true`, `langs` contains `chi_sim`; the POST returns `ok: true` and a non-empty `words`
   (including Chinese words). A real image is more convincing: take a screenshot from the user's session (a `data:` URL
   or a disk path in `filePath`) and POST it directly.

7. **Report to the user**: platform → what was installed (engine / language pack / config) → verification result (`bin`,
   `langs`, number of recognized words) → next step (**refresh the page**, click the text-recognition button in the image
   viewer toolbar; recognition is manual and never runs by itself).

## Notes

- The first recognition takes a few seconds longer (large images longer; the server times out at 90s and caps at 24MB); that is not a fault.
- Results are cached in `<cacheDir>/ocr/` keyed by an image-content hash, so the same image opens instantly the second time; ↻ in the panel re-recognizes bypassing the cache.
- Clipboard text quality depends on the engine: Chinese words get no spaces, Latin words get spaces, and the extension rebuilds each line break — **no** extra post-processing is needed.
- Install the engine only, change no code: this is a pure execution task, so report the result as text, with no form backfill.
- On failure (network / permissions / disk) report the error summary and the manual command honestly; do not claim success; do not restart the production pi-web instance (that needs the user's explicit consent).
