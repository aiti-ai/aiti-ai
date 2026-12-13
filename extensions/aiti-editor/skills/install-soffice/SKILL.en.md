# install-soffice · Install LibreOffice on the server

When the user opens a legacy format such as .doc/.xls/.ppt in pi-web, it reports "Converting this file requires LibreOffice (soffice)" — the server running pi-web has no LibreOffice installed. Your (the AI's) session shell runs on the same machine as the pi-web service, so just run the install locally.

## Steps

1. **Probe the current state first** (avoid reinstalling):

   ```
   curl -s "{basePath}/api/extensions/aiti-editor/soffice-status?refresh=1"
   ```

   `available: true` → already usable; report `path`/`version`, tell the user to refresh the page and retry the conversion, and stop (do not reinstall).

2. **Determine the platform** (the system the pi-web service runs on): `uname -s`:
   - `Linux` → go to step 3
   - `MINGW*` / `MSYS*` / `CYGWIN*` (Windows, git-bash) → go to step 4
   - `Darwin` → `brew install --cask libreoffice`, then jump to step 5

3. **Linux**: prefer the one-shot script deployed with the extension (it already handles root/sudo elevation, distro adaptation and CJK fonts):

   ```bash
   ls ~/.pi/web/extensions/aiti-editor/tools/install-soffice.sh ~/.pi/web-dev/extensions/aiti-editor/tools/install-soffice.sh 2>/dev/null
   ```

   If it exists, run `bash <that script>`. A trailing line `SOFFICE_INSTALL_RESULT ok …` = success; `already` = it was already installed; `exit 32` = sudo needs a password → **do not retry repeatedly**; hand the matching distro command to the user to run manually (apt family: `sudo apt install -y libreoffice fonts-noto-cjk`). Script missing (an older deployment) → install bare per distro: apt-get / dnf / pacman / apk / zypper (see the implementation inside the script for package names), and always include the CJK fonts (fonts-noto-cjk, to prevent garbled Chinese text in PDFs).

4. **Windows** (call winget from git-bash):

   ```bash
   winget install --id TheDocumentFoundation.LibreOffice -e --silent --accept-source-agreements --accept-package-agreements
   ```

   About 350MB; wait patiently for the command to return (do not declare it dead midway). It installs to `C:\Program Files\LibreOffice\program\soffice.exe`.

5. **Verify** (must include `refresh=1`; the located result is cached for 60s):

   ```
   curl -s "{basePath}/api/extensions/aiti-editor/soffice-status?refresh=1"
   ```

   `available: true` → report the version and path, and tell the user to **refresh the page** and then reopen the file / click "Retry conversion".
   Still `false` (the older locator has no support for the common Windows paths) → guide the user: Extension Manager → aiti-editor → Features → "soffice path (LibreOffice)": fill in the actual path from above, save, then refresh the page; or upgrade and redeploy this extension first.

## Notes

- This skill is a **pure execution task**: the whole install/verify run happens in the shell, with no form backfill; report the result as text.
- Report format: platform → what was executed → install result (version/path) → verification status → the user's next action (refresh the page and retry).
- On failure (network/disk/permissions), report the error summary and the manual install command truthfully; do not claim success.
- Conversion coverage: aiti-editor (.doc/.ppt→PDF/.docx/.pptx) and aiti-sheet-univer (.xls/.ods→xlsx) share the local soffice, so one install serves both.
