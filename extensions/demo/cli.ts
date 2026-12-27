/**
 * demo CLI namespace (`pi-web demo ...`).
 *
 * Demonstrates the extension command mechanism. package.json declares
 *
 *   "piWeb": { "cli": [{ "name": "demo", "entry": "./cli.ts" }] }
 *
 * and the host dispatches `pi-web demo <args...>` here. The entry receives a
 * context object (argv = everything after the namespace) and returns an exit
 * code. It runs in the pi-web CLI process, with or without a running server.
 *
 * This is a reference sample: keep it side-effect free so tools can run it in
 * tests (see cli.test.mjs).
 */

/** Structural copy of the host contract (extensions never import pi-web internals). */
export interface DemoCliContext {
  namespace: string;
  argv: string[];
  port: number;
  basePath: string;
  webRoot: string;
  extensionsRoot: string;
  dataRoot: string;
  piWebVersion: string;
  extension: { id: string; dir: string; version: string };
  running: { url: string } | null;
}

export const HELP = `The demo extension's command namespace.

Usage:
  pi-web demo hello [name]
  pi-web demo info
  pi-web demo echo [args...]
  pi-web demo fail

The host passes everything after "demo" in ctx.argv; this file only parses it.
`;

export default async function run(ctx: DemoCliContext): Promise<number> {
  const [command = "help", ...rest] = ctx.argv;
  switch (command) {
    case "hello":
      console.log(`hello, ${rest[0] || "world"} (from ${ctx.extension.id}@${ctx.extension.version})`);
      return 0;
    case "info":
      console.log(`pi-web ${ctx.piWebVersion}${ctx.running ? ` (running: ${ctx.running.url})` : " (not running)"}`);
      console.log(`  target:     port ${ctx.port}, base path ${ctx.basePath || "/"}`);
      console.log(`  web root:   ${ctx.webRoot}`);
      console.log(`  extensions: ${ctx.extensionsRoot}`);
      console.log(`  data:       ${ctx.dataRoot}`);
      return 0;
    case "echo":
      console.log(JSON.stringify(rest));
      return 0;
    case "fail":
      console.error("demo fail: requested non-zero exit");
      return 2;
    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      return 0;
    default:
      console.error(`demo: unknown command "${command}"`);
      console.log(HELP);
      return 1;
  }
}
