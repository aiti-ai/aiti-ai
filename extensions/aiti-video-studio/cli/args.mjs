#!/usr/bin/env node
/** Command-line argument parsing for the standalone video-studio runner. */

const BOOLEAN = new Set(["json", "auto", "help", "version", "no-compose", "compose", "resynth", "force", "dry-run", "cascade", "no-checks", "web", "silent", "no-sheet", "samples", "fx", "yes", "record-includes"]);
const VALUE = new Set(["run", "ai-url", "ai-model", "ai-key", "display", "language", "until", "prompt", "gen-concurrency", "setup-cleanup", "out", "rect", "scale", "at", "tail", "window", "max-peak", "minimum", "size", "fps", "sheet-width", "start", "seconds", "bpm", "zero", "frame", "count", "port", "base-path", "root"]);

export function parseArgs(argv) {
  const out = { _: [], json: false, auto: false, compose: true, resynth: false };
  const unknown = [];
  for (let i = 0; i < argv.length; i++) {
    const raw = String(argv[i]);
    if (raw === "--") { out._.push(...argv.slice(i + 1)); break; }
    if (!raw.startsWith("-")) { out._.push(raw); continue; }
    const eq = raw.indexOf("=");
    const key = raw.slice(2, eq === -1 ? undefined : eq);
    const inline = eq === -1 ? undefined : raw.slice(eq + 1);
    if (BOOLEAN.has(key)) {
      if (inline !== undefined) throw new Error(`--${key} does not take a value`);
      if (key === "no-compose") out.compose = false;
      else if (key === "compose") out.compose = true;
      else out[key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = true;
      continue;
    }
    if (VALUE.has(key)) {
      const value = inline !== undefined ? inline : argv[++i];
      if (value === undefined || String(value).startsWith("--")) throw new Error(`--${key} requires a value`);
      out[key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(value);
      continue;
    }
    unknown.push(raw);
  }
  if (unknown.length) throw new Error(`unknown option: ${unknown.join(", ")}`);
  return out;
}

export function usage() {
  return `Video Studio CLI — run the full pipeline without opening pi-web

Usage (registered as the pi-web extension command \`pi-web vs\`):
  pi-web vs plan   <project-dir> --prompt "<goal>" --ai-url <url> [--language zh-CN] [--dry-run] [--force]
  pi-web vs record <project-dir|project-key> [options]
  pi-web vs check  <project-dir|project-key> [options]
  pi-web vs compose <project-dir|project-key> [--run <runId>] [--resynth]
  pi-web vs tts-probe
  pi-web vs voices
  pi-web vs doctor
  pi-web vs trust  <project-dir|project-key> [--yes]   # review scripts hash and allow project scripts (setup.launch / script steps)
  pi-web vs gen-run  <project> <generation-id>
  pi-web vs gen-list <project> <generation-id>
  pi-web vs gen-pick <project> <generation-id> <auto|c1..c8>
  pi-web vs gen-video-status <project> <generation-id>
  pi-web vs gen-providers list
  pi-web vs gen-providers path
  pi-web vs gen-providers check
  pi-web vs gen-providers use-vault <provider> <vault-alias>
  pi-web vs gen-providers set <file.json>
  pi-web vs setup-stop <project>     stop services kept by a previous run (stop:"keep" / cleanup never)
  pi-web vs audio-devices
  pi-web vs crop   <image> --rect x,y,w,h [--scale 2] [--out out.png]
  pi-web vs frame  <project> [--run <runId|latest>] [--at <sec|mm:ss>] [--out frame.png]
  pi-web vs still  <project> [--at <sec|mm:ss,...>] [--count <n>] [--out <dir>] [--size WxH] [--no-sheet]
                          # surface=film look-dev: render seek(t) stills + sheet.jpg (no video encode)
  pi-web vs pace   <project|video> [--run <runId|latest>] [--tail 1.2] [--window 1.4] [--samples] [--out pace.json] [--json]
  pi-web vs verify <project|video> [--run <runId|latest>] [--web] [--fps <n>] [--size WxH] [--minimum <sec>] [--max-peak <dBTP>] [--silent] [--out <dir>] [--no-sheet] [--json]
  pi-web vs beat   <project|audio|video> [--run <runId|latest>] [--start <sec>] [--seconds <sec>] [--bpm <n>] [--zero <sec>] [--fps <n>] [--fx] [--frame <n>] [--out <file|dir>] [--json]
  pi-web vs vault-list
  pi-web vs ffmpeg-status

Direct execution (without the pi-web launcher):
  node <extDir>/cli/aiti-video-studio.mjs <command> [args]
  (from the extension directory: node cli/aiti-video-studio.mjs <command> [args]; the vs / aiti-video-studio bin aliases work too)
  GET /api/extensions/aiti-video-studio/cli-info returns the deployed CLI path.

Target options (resolved by the pi-web launcher):
  --port <n>          pi-web instance port (default $PORT or 30141)
  --base-path <p>     deployed base path (default $PI_WEB_BASE_PATH, e.g. /dev or /win)
  --root <dir>        web root override (reads <dir>/extensions for the command namespace)

Options:
  --json              structured JSONL events on stdout (progress otherwise on stderr)
  --auto              non-interactive: approve confirmations, pick the first choice
  --yes               trust: skip the interactive confirmation (scripts hash is still printed)
  --no-compose        record/check without composing the final video
  --run <runId>       compose a specific run (default: latest)
  --resynth           regenerate narration from the current scene before composing
  --display <mode>    host|vnc|vnc:<n> (default: scene value)
  --language <bcp47>  override the active narration language
  --until <step>      check mode: stop after this zero-based step
  --setup-cleanup <p> setup cleanup policy override: default|always|never (never keeps services running for inspection)
  --no-checks         skip all guard/expect gates for this run (implicit and explicit; runtime exception)
  --record-includes   check mode: record record:true include sub-scenes first (fresh source archives)
  --ai-url <url>      OpenAI-compatible chat completions endpoint
  --ai-model <model>  model name for --ai-url (default: gpt-4o-mini)
  --ai-key <key>      bearer token (or AITI_VS_AI_KEY)
  -h, --help
  -V, --version`;
}
