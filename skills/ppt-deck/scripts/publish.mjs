#!/usr/bin/env node
/**
 * publish.mjs - turn a *.ppt.html deck into a standalone interactive presentation site.
 *
 * Output (default <deck-dir>/publish-<stem>):
 *   index.html      slides + styles inlined, narration embedded, small player (no server)
 *   assets/...      local images/audio referenced by the deck (same relative paths)
 *   manifest.json   title / slide count / duration / source
 *
 * The player shows one slide at a time, never renders the narration text, and supports
 * keyboard / wheel / touch navigation plus autoplay (narration audio > browser TTS),
 * a voice on/off toggle, 0.5x-2x playback speed, break-point pauses and per-slide
 * durations. Slides without narration get a readable, content-based default dwell.
 *
 * Publishing targets:
 *   --target local             build only (default)
 *   --target github-pages      build + print the exact git commands
 *       --push --repo <url>    actually create the branch and push (explicit consent)
 *   --target edgeone           build + print the deploy command
 *       --deploy               actually run `edgeone makers deploy <dir>`
 *
 * Usage:
 *   node scripts/publish.mjs deck.html [--out DIR] [--title T] [--keep-scripts] [--no-voice]
 *        [--player <id>] [--player-theme midnight|paper|neon] [--player-accent #rrggbb]
 *        [--player-config '<json>' | --player-config @config.json]
 *        [--target local|github-pages|edgeone] [--push --repo URL] [--branch gh-pages] [--deploy]
 *   --no-voice builds a silent site (no narration audio copied, player speech disabled)
 *   --player chooses the player library entry: classic (default) or bespoke-* themes
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { JSDOM } from "jsdom";
import { parseArgs, syncDeckHtml } from "./lib.mjs";
import { listPlayers, normalizePlayerSpec, renderPlayer, resolvePlayer } from "./players/index.mjs";

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

function fill(template, values) {
  let out = template;
  for (const [k, v] of Object.entries(values)) out = out.split(k).join(v);
  return out;
}

/** Local files referenced by the deck (img src, css url(), <ppt-narration src>), relative to its dir. */
function collectRefs(html, deckDir) {
  const refs = new Set();
  const add = (u) => {
    const s = String(u || "").trim().replace(/^['"]|['"]$/g, "");
    if (!s || /^(https?:|data:|blob:|#|\/\/)/i.test(s)) return;
    if (s.startsWith("/")) return; // absolute: leave untouched
    refs.add(s.split(/[?#]/)[0]);
  };
  for (const m of html.matchAll(/<img\b[^>]*\bsrc=["']([^"']+)["']/gi)) add(m[1]);
  for (const m of html.matchAll(/<ppt-background\b[^>]*\bimage=["']([^"']+)["']/gi)) add(m[1]);
  for (const m of html.matchAll(/<ppt-narration\b[^>]*\bsrc=["']([^"']+)["']/gi)) add(m[1]);
  for (const m of html.matchAll(/url\(([^)]+)\)/gi)) add(m[1]);
  return [...refs].filter((r) => existsSync(path.resolve(deckDir, r)));
}

const args = parseArgs(process.argv.slice(2), { booleans: ["keep-scripts", "push", "deploy", "no-voice", "inline-assets"], aliases: { o: "out" } });
const deck = args._[0];
if (!deck || !existsSync(deck)) {
  console.error("usage: node scripts/publish.mjs <deck.ppt.html> [--out DIR] [--target local|github-pages|edgeone]");
  process.exit(2);
}
const deckAbs = path.resolve(deck);
const deckDir = path.dirname(deckAbs);
const stem = path.basename(deck).replace(/\.ppt\.html$/i, "").replace(/\.[^.]+$/, "");
const outDir = path.resolve(args.out || path.join(deckDir, `publish-${stem}`));
const target = ["local", "github-pages", "edgeone"].includes(args.target) ? args.target : "local";
const branch = String(args.branch || "gh-pages");

let playerConfig = {};
if (typeof args["player-config"] === "string" && args["player-config"].trim()) {
  try {
    const rawCfg = args["player-config"].trim();
    const text = rawCfg.startsWith("@") ? readFileSync(path.resolve(rawCfg.slice(1)), "utf8") : rawCfg;
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("must be a JSON object");
    playerConfig = parsed;
  } catch (e) {
    console.error("invalid --player-config: " + String(e?.message || e));
    process.exit(2);
  }
}
let playerSpec;
if (typeof args["player-spec"] === "string" && args["player-spec"].trim()) {
  try {
    const rawSpec = args["player-spec"].trim();
    const text = rawSpec.startsWith("@") ? readFileSync(path.resolve(rawSpec.slice(1)), "utf8") : rawSpec;
    playerSpec = normalizePlayerSpec(JSON.parse(text));
  } catch (e) {
    console.error("invalid --player-spec: " + String(e?.message || e));
    process.exit(2);
  }
}
let player;
if (!playerSpec) {
  try {
    resolvePlayer(args.player || "classic", { theme: args["player-theme"], accent: args["player-accent"], config: playerConfig });
  } catch (e) {
    console.error(String(e?.message || e));
    console.error("available players: " + listPlayers().map((p) => p.id).join(", "));
    process.exit(2);
  }
}

const raw = readFileSync(deckAbs, "utf8");
const includeVoice = !args["no-voice"];
// Sync ppt-* custom elements in memory so the published site never carries stale page numbers/styles.
const syncedElements = syncDeckHtml(raw, deckAbs);
const dom = new JSDOM(syncedElements.html);
const doc = dom.window.document;
const title = String(args.title || doc.title || doc.querySelector("h1")?.textContent || stem).trim();
let styles = [...doc.querySelectorAll("style:not([data-aiti-player-style])")].map((s) => s.textContent || "").join("\n");
const allSlides = [...doc.querySelectorAll(".slide")];
if (!allSlides.length) {
  console.error("no .slide elements found in " + deck);
  process.exit(1);
}
// Narration text/timing/audio source live in each slide's <ppt-narration> element.
// Hidden slides (data-pptx-hidden="1") are skipped like in the PPTX/PDF exports.
const visibleIdx = allSlides.map((s, i) => (s.getAttribute("data-pptx-hidden") === "1" ? -1 : i)).filter((i) => i >= 0);
const hiddenSkipped = allSlides.length - visibleIdx.length;
const slides = visibleIdx.map((i) => allSlides[i]);
if (!slides.length) {
  console.error("all .slide elements are hidden (data-pptx-hidden=\"1\"); nothing to publish");
  process.exit(1);
}
for (const s of slides) {
  if (!includeVoice) for (const n of [...s.querySelectorAll("ppt-narration")]) n.remove();
  if (!args["keep-scripts"]) for (const sc of [...s.querySelectorAll("script")]) sc.remove();
}
let slidesHtml = slides.map((s) => s.outerHTML).join("\n");

mkdirSync(outDir, { recursive: true });
const inlineAssets = args["inline-assets"] === true;
let inlinedAssets = 0;
if (inlineAssets) {
  // Single-file site: inline every referenced local asset as a data URL inside index.html.
  const MIME_BY_EXT = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml",
    ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".webm": "audio/webm",
    ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
  };
  for (const ref of collectRefs(slidesHtml + styles, deckDir)) {
    const src = path.resolve(deckDir, ref);
    if (!src.startsWith(deckDir + path.sep) || !existsSync(src) || !statSync(src).isFile()) continue;
    const buf = readFileSync(src);
    const mime = MIME_BY_EXT[path.extname(ref).toLowerCase()] || "application/octet-stream";
    const dataUrl = `data:${mime};base64,${buf.toString("base64")}`;
    slidesHtml = slidesHtml.split(ref).join(dataUrl);
    styles = styles.split(ref).join(dataUrl);
    inlinedAssets++;
  }
} else {
  for (const ref of collectRefs(slidesHtml + styles, deckDir)) {
    const src = path.resolve(deckDir, ref);
    const dst = path.resolve(outDir, ref);
    if (!dst.startsWith(outDir + path.sep) || !statSync(src).isFile()) continue;
    mkdirSync(path.dirname(dst), { recursive: true });
    copyFileSync(src, dst);
  }
}

const slideNarrEls = slides.map((s) => s.querySelector("ppt-narration"));
const totalMs = slideNarrEls.reduce((n, el) => n + (Number(el?.getAttribute("duration")) || 0), 0);
const hasVoice = includeVoice && slideNarrEls.some((el) => !!el && (!!String(el.textContent || "").trim() || !!String(el.getAttribute("src") || "").trim()));
try {
  player = renderPlayer({
    player: args.player || "classic",
    spec: playerSpec,
    theme: args["player-theme"],
    accent: args["player-accent"],
    config: playerConfig,
    slidesHtml,
    slideCount: slides.length,
    hasVoice,
  });
} catch (e) {
  console.error(String(e?.message || e));
  process.exit(2);
}
const page = `<!DOCTYPE html>
<html lang="zh-CN" data-player="${escapeHtml(player.id)}" data-player-engine="${escapeHtml(player.engine)}" data-player-theme="${escapeHtml(player.theme)}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
${styles}
${String(player.css).replace(/<\/style/gi, "<\\/style")}
</style>
</head>
<body>
${player.markup}
<script type="application/json" id="aiti-player-config">${JSON.stringify(player.config).replace(/</g, "\\u003c")}</script>
<script>${String(player.js).replace(/<\/script/gi, "<\\/script")}</script>
${player.customJs ? `<script>${String(player.customJs).replace(/<\/script/gi, "<\\/script")}</script>` : ""}
</body>
</html>
`;
writeFileSync(path.join(outDir, "index.html"), page);
writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify({
  title, source: deckAbs, slides: slides.length, narrationSlides: slideNarrEls.filter((el) => !!el).length,
  hiddenSkipped, voiceIncluded: includeVoice, elementsSynced: !!syncedElements.stale, inlineAssets, inlinedAssets, totalDurationMs: totalMs, generatedAt: new Date().toISOString(),
  player: { id: player.id, engine: player.engine, theme: player.theme, accent: player.accent, ...(player.custom ? { custom: true, name: player.name || "" } : {}) },
}, null, 2));

console.log(`published bundle: ${outDir}`);
console.log(`  index.html + ${slides.length} slide(s)${hiddenSkipped ? ` (${hiddenSkipped} hidden skipped)` : ""} + narration ${slideNarrEls.filter((el) => !!el).length} page(s) · player ${player.id}${inlineAssets ? ` · inlined ${inlinedAssets} asset(s)` : ""}`);
if (totalMs) console.log(`  planned duration: ${(totalMs / 1000).toFixed(1)}s`);

if (target === "github-pages") {
  const repo = String(args.repo || "<git-remote-url>");
  const cmds = [
    `cd ${outDir}`,
    "git init -b " + branch,
    "git add -A && git commit -m 'publish: PPT deck'",
    `git remote add origin ${repo}`,
    `git push -f origin ${branch}`,
  ];
  if (args.push) {
    execFileSync("git", ["init", "-b", branch], { cwd: outDir, stdio: "inherit" });
    execFileSync("git", ["add", "-A"], { cwd: outDir, stdio: "inherit" });
    execFileSync("git", ["-c", "user.name=aiti-ppt", "-c", "user.email=aiti-ppt@localhost", "commit", "-m", "publish: PPT deck"], { cwd: outDir, stdio: "inherit" });
    execFileSync("git", ["remote", "add", "origin", repo], { cwd: outDir, stdio: "inherit" });
    execFileSync("git", ["push", "-f", "origin", branch], { cwd: outDir, stdio: "inherit" });
    console.log(`pushed to ${repo} (${branch})`);
  } else {
    console.log("GitHub Pages (nothing pushed). Run with --push --repo <url> or manually:");
    for (const c of cmds) console.log("  " + c);
  }
} else if (target === "edgeone") {
  if (args.deploy) execFileSync("edgeone", ["makers", "deploy", outDir], { stdio: "inherit" });
  else console.log(`EdgeOne (nothing deployed). Run: edgeone makers deploy ${outDir}`);
}
