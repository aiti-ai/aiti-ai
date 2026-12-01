#!/usr/bin/env node
// pi-web-desktop — a desktop app shell for pi-web, built on aiti-desktop-widget.
// Thin assembler: resolve the target profile, wait for the service, compose the
// widget window preset, spawn the shell. All geometry/tray/icon handling lives in
// the shell binary (0.3.0+) or the pi-web page itself.
import { run } from "../src/cli.mjs";

run(process.argv.slice(2))
  .then((code) => {
    if (code !== 0) process.exit(code);
  })
  .catch((error) => {
    console.error(`pi-web-desktop: ${error.message}`);
    process.exit(2);
  });
