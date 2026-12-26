import test from "node:test";
import assert from "node:assert/strict";
import { isSafeVoiceId } from "../server/tts-local-service.ts";

test("isSafeVoiceId: exactly one safe path segment", () => {
  assert.equal(isSafeVoiceId("my-voice_1.0"), true);
  for (const bad of ["", ".", "..", "../x", "a/b", "a\\b", "Upper", ".hidden", "x".repeat(65)]) {
    assert.equal(isSafeVoiceId(bad), false, JSON.stringify(bad));
  }
});
