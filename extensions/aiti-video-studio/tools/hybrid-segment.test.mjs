import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const hasDisplay = (() => { try { execFileSync("xdpyinfo", [], { stdio: "ignore" }); return true; } catch { return false; } })();
const hasFfmpeg = (() => { try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); return true; } catch { return false; } })();
const hasXdotool = (() => { try { execFileSync("which", ["xdotool"], { stdio: "ignore" }); return true; } catch { return false; } })();

test("hybrid browser steps produce page-captured segments", { skip: !hasDisplay || !hasFfmpeg || !hasXdotool ? "needs DISPLAY + ffmpeg + xdotool" : false, timeout: 120000 }, () => {
  const root = mkdtempSync(join(tmpdir(), "vs-hybrid-seg-"));
  try {
    const runDir = join(root, "run");
    mkdirSync(join(runDir, "shots"), { recursive: true });
    const html = "<html><body style='margin:0;background:%23101828;color:white;font:20px sans-serif'><h1>SEGMENT PROBE</h1><input id='name'><button id='go' onclick=\"document.getElementById('out').textContent='hello '+document.getElementById('name').value\">Go</button><div id='out'></div></body></html>";
    const url = "data:text/html;base64," + Buffer.from(html).toString("base64");
    const job = join(root, "job.json");
    writeFileSync(job, JSON.stringify({
      mode: "record", record: true,
      scene: {
        name: "Hybrid Segment", surface: "desktop",
        system: { driver: "native", capture: { region: { x: 0, y: 0, width: 640, height: 480 }, fps: 10 } },
        browser: { url, width: 640, height: 480, captureSegments: true },
        target: { display: "host", viewport: { width: 640, height: 480 } },
        steps: [
          { action: "browser-open", name: "open" },
          { action: "browser-type", selector: "#name", text: "segment", name: "type" },
          { action: "browser-click", selector: "#go", name: "click" },
          { action: "os-wait", ms: 200, name: "desktop" },
        ],
      },
      runDir, shotsDir: join(runDir, "shots"), projectDir: root,
      viewport: { width: 640, height: 480 }, headless: true, display: "host",
      narrations: [{ index: 0, text: "open", durMs: 700 }, { index: 1, text: "type", durMs: 700 }, { index: 2, text: "click", durMs: 700 }],
    }, null, 2));
    const runner = join(import.meta.dirname, "..", "runner", "system-runner.mjs");
    const r = spawnSync(process.execPath, [runner, "--job", job], { timeout: 90000, encoding: "utf8" });
    assert.equal(r.status, 0, `runner failed: ${r.stderr?.slice(-800) || r.stdout?.slice(-800)}`);
    const events = r.stdout.trim().split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const segs = events.filter((e) => e.t === "browser-segment");
    assert.ok(segs.length >= 2, `expected browser segments, got ${segs.length}`);
    for (const s of segs) {
      const file = join(runDir, s.file);
      assert.ok(existsSync(file), `segment exists: ${s.file}`);
      const probe = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { encoding: "utf8" });
      assert.ok(Number(probe) > 0.2, `segment duration ${probe}`);
    }
    assert.ok(existsSync(join(runDir, "raw.mp4")), "desktop raw still recorded");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
