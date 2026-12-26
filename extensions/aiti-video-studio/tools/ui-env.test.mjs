import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { displayNumber, ensureVirtualDisplay, parseDisplayMode, parseMonitorRect } from "../server/ui-env.ts";

function server(handlers) {
  return new Promise((resolve) => {
    const calls = [];
    const srv = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const key = req.url.split("?")[0];
        calls.push(key);
        const h = handlers[key];
        const out = typeof h === "function" ? h(JSON.parse(body || "{}"), req) : h;
        res.writeHead(out?.status || 200, { "content-type": "application/json" });
        res.end(JSON.stringify(out?.body ?? out ?? {}));
      });
    });
    srv.listen(0, "127.0.0.1", () => resolve({ srv, calls, base: `http://127.0.0.1:${srv.address().port}` }));
  });
}

test("ui-env: starts Xvfb/VNC, resolves headless DISPLAY, filters env", async () => {
  let vncStarts = 0;
  const { srv, calls, base } = await server({
    "/api/extensions/aiti-ui-env/headless": { ok: true },
    "/api/extensions/aiti-ui-env/vnc": () => { vncStarts++; return { action: "start", message: "实例 default 就绪" }; },
    "/api/extensions/aiti-ui-env/resolve": { ok: true, target: "headless", env: { DISPLAY: ":154", XAUTHORITY: "/tmp/ui-env-154/Xauthority", HOME: "/wrong", PATH: "/wrong", WAYLAND_DISPLAY: "" }, warnings: ["w"] },
    "/api/extensions/aiti-ui-env/status": () => ({ vnc: { instances: vncStarts ? [{ id: "default", displayNum: 154 }] : [] } }),
  });
  try {
    const vd = await ensureVirtualDisplay("vnc", base);
    assert.equal(vd.display, ":154");
    assert.equal(vd.env.DISPLAY, ":154");
    assert.equal(vd.env.HOME, undefined);
    assert.equal(vd.env.PATH, undefined);
    assert.deepEqual(vd.warnings, ["w"]);
    assert.equal(vncStarts, 1);
    assert.ok(calls.includes("/api/extensions/aiti-ui-env/headless"));
  } finally { srv.close(); }
});

test("ui-env: reuses an existing VNC instance (no new instance per recording)", async () => {
  let vncStarts = 0;
  const { srv, base } = await server({
    "/api/extensions/aiti-ui-env/headless": { ok: true },
    "/api/extensions/aiti-ui-env/vnc": () => { vncStarts++; return { action: "start", message: "实例 default 就绪" }; },
    "/api/extensions/aiti-ui-env/resolve": { ok: true, target: "headless", env: { DISPLAY: ":154" } },
    "/api/extensions/aiti-ui-env/status": { vnc: { instances: [{ id: "default", displayNum: 154 }] } },
  });
  try {
    await ensureVirtualDisplay("vnc", base);
    assert.equal(vncStarts, 0);
  } finally { srv.close(); }
});

test("ui-env: fails instead of silently falling back to the desktop", async () => {
  const { srv, base } = await server({
    "/api/extensions/aiti-ui-env/headless": { ok: false, error: "no Xvfb" },
    "/api/extensions/aiti-ui-env/status": { vnc: { instances: [] } },
  });
  try {
    await assert.rejects(ensureVirtualDisplay("vnc", base), /virtual display failed.*no Xvfb/);
  } finally { srv.close(); }
});

test("ui-env: starts a VNC instance when the existing one is on another display", async () => {
  let displayNum = 154;
  let starts = 0;
  let lastBody = null;
  const { srv, base } = await server({
    "/api/extensions/aiti-ui-env/headless": { ok: true },
    "/api/extensions/aiti-ui-env/resolve": { ok: true, target: "headless", env: { DISPLAY: ":155" } },
    "/api/extensions/aiti-ui-env/vnc": (body) => { starts++; lastBody = body; displayNum = body.displayNum; return { action: "start", message: "实例 default 就绪" }; },
    "/api/extensions/aiti-ui-env/status": () => ({ vnc: { instances: [{ id: "default", displayNum }] } }),
  });
  try {
    const vd = await ensureVirtualDisplay("vnc", base);
    assert.equal(vd.display, ":155");
    assert.equal(starts, 1);
    assert.equal(lastBody.displayNum, 155);
  } finally { srv.close(); }
});

test("display modes stay backward compatible", () => {
  assert.equal(parseDisplayMode("host"), "host");
  assert.equal(parseDisplayMode("vnc"), "vnc");
  assert.equal(parseDisplayMode("vnc:200"), "vnc:200");
  assert.equal(parseDisplayMode("vnc:0"), null);
  assert.equal(parseDisplayMode("nope"), null);
  assert.equal(displayNumber("vnc:201"), 201);
  assert.equal(displayNumber("vnc"), undefined);
});

test("monitor rectangles from UI_ENV_MONITOR_RECT", () => {
  assert.deepEqual(parseMonitorRect("0,0,2160,1440"), { x: 0, y: 0, w: 2160, h: 1440 });
  assert.deepEqual(parseMonitorRect("1920,0,1920,1080"), { x: 1920, y: 0, w: 1920, h: 1080 });
  assert.equal(parseMonitorRect(""), null);
  assert.equal(parseMonitorRect("0,0,0,1080"), null);
  assert.equal(parseMonitorRect("garbage"), null);
});
