import test from "node:test";
import assert from "node:assert/strict";
import { errorCodeFor } from "../server/error-codes.ts";
import { API_ERROR_ZH } from "../shared/error-codes.ts";

test("API errors get stable codes", () => {
  assert.equal(errorCodeFor("project required"), "project_required");
  assert.equal(errorCodeFor("project not found: a/b"), "project_not_found");
  assert.equal(errorCodeFor("ffmpeg not found — install it or allow the portable cache download"), "ffmpeg_missing");
  assert.equal(errorCodeFor("ffmpeg download failed: timeout"), "ffmpeg_download_failed");
  assert.equal(errorCodeFor("desktop host display not found (set AITI_HOST_DISPLAY/DISPLAY + XAUTHORITY, or use VNC)"), "desktop_display_missing");
  assert.equal(errorCodeFor("window not found: Demo"), "desktop_window_missing");
  assert.equal(errorCodeFor("asset is still referenced by steps: 1, 2"), "asset_referenced");
  assert.equal(errorCodeFor("something unexpected"), null);
});

test("localized labels exist for every mapped code", () => {
  for (const code of ["project_required", "ffmpeg_missing", "desktop_capture_failed", "scene_invalid"]) {
    assert.ok(API_ERROR_ZH[code], `missing zh label for ${code}`);
  }
});
