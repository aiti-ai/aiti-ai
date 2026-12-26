import test from "node:test";
import assert from "node:assert/strict";
import { captureInput, screenshotArgs, supportedNativeActions, systemAudioArgs, parseAvfoundationScreenIndex } from "../runner/platform-capture.mjs";

test("Linux capture uses x11grab with region", () => {
  const cap = captureInput("linux", { width: 640, height: 360, x: 20, y: 30, fps: 30, display: ":1" });
  assert.deepEqual(cap.input.slice(0, 2), ["-f", "x11grab"]);
  assert.ok(cap.input.includes("640x360"));
  assert.ok(cap.input.includes(":1+20,30"));
  assert.equal(cap.filter, null);
});

test("Windows capture uses gdigrab offset/video_size", () => {
  const cap = captureInput("win32", { width: 1280, height: 720, x: 100, y: 50, fps: 15 });
  assert.deepEqual(cap.input.slice(0, 2), ["-f", "gdigrab"]);
  assert.ok(cap.input.includes("-offset_x"));
  assert.ok(cap.input.includes("100"));
  assert.ok(cap.input.includes("1280x720"));
  assert.ok(cap.input.includes("desktop"));
  assert.equal(cap.filter, null);
});

test("macOS capture uses avfoundation with nv12 and crop", () => {
  const cap = captureInput("darwin", { width: 800, height: 600, x: 10, y: 20, fps: 10, device: "2:none" });
  assert.deepEqual(cap.input.slice(0, 2), ["-f", "avfoundation"]);
  // the screen device only accepts nv12/uyvy422/yuyv422/0rgb/bgr0 — yuv420p makes
  // avfoundation refuse the device (real macOS 11 failure).
  assert.ok(cap.input.includes("-pixel_format"));
  assert.ok(cap.input.includes("nv12"));
  assert.ok(cap.input.includes("2:none"));
  assert.equal(cap.filter, "crop=800:600:10:20");
});

test("parseAvfoundationScreenIndex finds only the screen device", () => {
  const listing = [
    "[AVFoundation indev @ 0x7f] AVFoundation video devices:",
    "[AVFoundation indev @ 0x7f] [0] FaceTime HD Camera",
    "[AVFoundation indev @ 0x7f] [1] Capture screen 0",
    "[AVFoundation indev @ 0x7f] AVFoundation audio devices:",
    "[AVFoundation indev @ 0x7f] [0] Built-in Microphone",
  ].join("\n");
  assert.equal(parseAvfoundationScreenIndex(listing), 1);
  assert.equal(parseAvfoundationScreenIndex("[AVFoundation indev] [0] FaceTime HD Camera\n[AVFoundation indev] [0] Built-in Microphone"), null);
  assert.equal(parseAvfoundationScreenIndex(""), null);
  assert.equal(parseAvfoundationScreenIndex("[2] Capture screen 1"), 2);
});

test("screenshot args append output after input and filter", () => {
  const args = screenshotArgs("win32", { width: 320, height: 200, fps: 10, outFile: "C:\\temp\\shot.png" });
  assert.equal(args.at(-1), "C:\\temp\\shot.png");
  assert.ok(args.includes("-frames:v"));
  const mac = screenshotArgs("darwin", { width: 320, height: 200, fps: 10, outFile: "shot.png" });
  assert.ok(mac.includes("-vf"));
  assert.ok(mac.indexOf("-vf") > mac.indexOf("-i"));
});

test("native action sets include implemented per-platform input", () => {
  const win = supportedNativeActions("win32");
  for (const action of ["os-wait", "os-screenshot", "os-click", "os-drag", "os-type", "os-key"]) assert.ok(win.includes(action));
  assert.ok(win.includes("os-window") && win.includes("os-focus"));
  const mac = supportedNativeActions("darwin");
  assert.ok(mac.includes("os-click") && mac.includes("os-type") && mac.includes("os-key"));
  assert.ok(!mac.includes("os-drag"));
  assert.ok(mac.includes("os-focus") && mac.includes("os-window"));
  assert.ok(supportedNativeActions("linux").includes("os-click"));
});

import { parseWindowsAudioDevices, parseMacAudioDevices, parsePulseAudioDevices, listAudioDevices, resolveLoopbackDevice } from "../runner/platform-capture.mjs";

test("parse Windows dshow audio devices", () => {
  const text = `[dshow @ 000] "Microphone (Realtek(R) Audio)" (audio)
[dshow @ 000]   Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{95801433-7CE0-4BE4-8959-6EC54FC408F5}"
[dshow @ 000] "Stereo Mix (Realtek(R) Audio)" (audio)`;
  assert.deepEqual(parseWindowsAudioDevices(text).map((d) => d.id), ["Microphone (Realtek(R) Audio)", "Stereo Mix (Realtek(R) Audio)"]);
});

test("parse macOS AVFoundation audio devices", () => {
  const text = `[AVFoundation indev @ 000] AVFoundation video devices:
[AVFoundation indev @ 000] [0] FaceTime HD Camera
[AVFoundation indev @ 000] AVFoundation audio devices:
[AVFoundation indev @ 000] [0] Built-in Microphone
[AVFoundation indev @ 000] [1] BlackHole 2ch`;
  assert.deepEqual(parseMacAudioDevices(text), [{ id: "0", name: "Built-in Microphone" }, { id: "1", name: "BlackHole 2ch" }]);
});

test("parse PulseAudio sources and discover Linux devices", async () => {
  assert.deepEqual(parsePulseAudioDevices("1\talsa_output.pci.analog-stereo.monitor\tmodule\tfloat32le 2ch 48000Hz\n2\talsa_input.pci.analog-stereo\tmodule\tfloat32le 2ch 48000Hz"), [
    { id: "alsa_output.pci.analog-stereo.monitor", name: "alsa_output.pci.analog-stereo.monitor", monitor: true },
    { id: "alsa_input.pci.analog-stereo", name: "alsa_input.pci.analog-stereo", monitor: false },
  ]);
  const live = await listAudioDevices("linux");
  assert.ok(Array.isArray(live.devices));
});

test("resolve loopback devices per platform", () => {
  assert.equal(resolveLoopbackDevice("linux", [{ id: "mic", monitor: false }, { id: "out.monitor", monitor: true }]), "out.monitor");
  assert.equal(resolveLoopbackDevice("win32", [{ id: "Microphone (Realtek)", name: "Microphone (Realtek)" }, { id: "Stereo Mix (Realtek)", name: "Stereo Mix (Realtek)" }]), "Stereo Mix (Realtek)");
  assert.equal(resolveLoopbackDevice("darwin", [{ id: "0", name: "Built-in Microphone" }, { id: "1", name: "BlackHole 2ch" }]), "1");
  assert.equal(resolveLoopbackDevice("win32", [{ id: "Voicemeeter Out 1 (VB-Audio Voicemeeter VAIO)", name: "Voicemeeter Out 1 (VB-Audio Voicemeeter VAIO)" }]), "Voicemeeter Out 1 (VB-Audio Voicemeeter VAIO)");
  assert.equal(resolveLoopbackDevice("linux", [{ id: "mic", monitor: false }]), "");
});
