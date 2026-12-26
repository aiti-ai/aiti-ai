import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { desktopWidgetBin } from "../runner/caption-server.mjs";

const bin = desktopWidgetBin();
const ready = Boolean(bin) && existsSync(bin);

test("desktop-widget package reports its version", { skip: !ready ? "needs @aiti-ai/aiti-desktop-widget" : false }, () => {
  const out = execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 5000 }).trim();
  assert.match(out, /aiti-desktop-widget\s+\d+\.\d+\.\d+/);
});

test("desktop-widget package exposes the URL shell capability", { skip: !ready ? "needs @aiti-ai/aiti-desktop-widget" : false }, () => {
  const help = execFileSync(bin, ["--help"], { encoding: "utf8", timeout: 5000 });
  for (const flag of ["--url", "--html", "--display", "--click-through", "--transparent", "--always-on-top"]) {
    assert.match(help, new RegExp(flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `help should include ${flag}`);
  }
});
