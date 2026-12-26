/**
 * URL expose dialog helpers + provider contract tests.
 * Pure logic (url-target.ts) is bundled with esbuild; source assertions guard the
 * msg-url-action provider wiring that msg-smart consumes.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runEsbuild } from "@aiti-ai/ext-shared/esbuild-bin";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "st-url-target-"));
const esbuildBin = join(here, "..", "..", "node_modules", "esbuild", "bin", "esbuild");
const outfile = join(tmp, "url-target.mjs");
await runEsbuild(esbuildBin, [join(here, "url-target.ts"), "--bundle", "--format=esm", "--platform=neutral",
  "--outfile=" + outfile, "--log-level=error"]);
const target = await import(pathToFileURL(outfile));

test("parseTargetUrl: scheme, port fallback, path/query/hash; rejects non-http(s)", () => {
  const a = target.parseTargetUrl("http://127.0.0.1:5173/dev/x?q=1#h");
  assert.equal(a.port, 5173);
  assert.equal(a.protocol, "http");
  assert.equal(a.pathname, "/dev/x");
  assert.equal(a.search, "?q=1");
  assert.equal(a.hash, "#h");
  assert.equal(target.parseTargetUrl("https://example.com/").port, 443);
  assert.equal(target.parseTargetUrl("http://example.com/").port, 80);
  assert.equal(target.parseTargetUrl("mailto:a@b.c"), null);
  assert.equal(target.parseTargetUrl("not a url"), null);
});

test("maskTargetUrl: password masked, everything else intact", () => {
  assert.equal(target.maskTargetUrl("http://user:secret@host:8080/x?y=1#z"), "http://user:***@host:8080/x?y=1#z");
  assert.equal(target.maskTargetUrl("http://user@host/x"), "http://user@host/x");
  assert.equal(target.maskTargetUrl("http://host/x"), "http://host/x");
  assert.equal(target.maskTargetUrl("http://:secret@host/x"), "http://:***@host/x");
});

test("suggestBasePath: own port uses deployment prefix; shared first segment; root URL", () => {
  assert.equal(target.normalizeBasePath("/dev/"), "dev");
  assert.equal(target.normalizeBasePath(""), "");
  const info = target.parseTargetUrl("http://127.0.0.1:30142/dev/chat");
  assert.equal(target.suggestBasePath(info, 30142, "/dev", "/dev/"), "dev");
  assert.equal(target.suggestBasePath(info, 9999, "", "/dev/"), "dev");
  assert.equal(target.suggestBasePath(info, 9999, "", "/chat/"), "");
  assert.equal(target.suggestBasePath(target.parseTargetUrl("http://127.0.0.1:30146/"), 9999, "", "/dev/"), "");
  // A port override (edited in the dialog) is honoured for the own-port check.
  assert.equal(target.suggestBasePath({ port: 30142, url: info.url }, 30142, "/dev", "/dev/"), "dev");
});

test("composeExposedUrl: path/query/hash preserved, Base Path never doubled", () => {
  assert.equal(
    target.composeExposedUrl("https://abc.trycloudflare.com", "http://127.0.0.1:30146/foo?a=1#h", ""),
    "https://abc.trycloudflare.com/foo?a=1#h",
  );
  assert.equal(
    target.composeExposedUrl("https://abc.trycloudflare.com", "http://127.0.0.1:30142/dev/chat", "dev"),
    "https://abc.trycloudflare.com/dev/chat",
  );
  assert.equal(
    target.composeExposedUrl("https://x.example.com/dev", "http://127.0.0.1:30142/dev/chat?q=1", "dev"),
    "https://x.example.com/dev/chat?q=1",
  );
  assert.equal(
    target.composeExposedUrl("https://x.example.com/dev", "http://127.0.0.1:30142/dev", "dev"),
    "https://x.example.com/dev/",
  );
  assert.equal(
    target.composeExposedUrl("https://x.example.com/dev", "http://127.0.0.1:30142/chat", "dev"),
    "https://x.example.com/dev/chat",
  );
  assert.equal(
    target.composeExposedUrl("https://x.example.com/?tk=abc", "http://127.0.0.1:30142/a?q=1", ""),
    "https://x.example.com/a?tk=abc&q=1",
  );
  assert.equal(target.composeExposedUrl("not a url", "http://127.0.0.1/", ""), "not a url");
  assert.equal(target.composeExposedUrl("https://x.example.com/", "not a url", ""), "https://x.example.com/");
});

test("msg-url-action provider: service-tunnels registers the topic + dialog and opens its own dialog", () => {
  const entry = readFileSync(new URL("./entry.ts", import.meta.url), "utf8");
  assert.match(entry, /registerTopicItem\?\.\([\s\S]*?"msg-url-action"/);
  assert.match(entry, /id: "service-tunnels-expose"/);
  assert.match(entry, /match: \(url: string, info\?: \{ local\?: boolean \} \| null\) =>\s*\n\s*!!info\?\.local && \/\^https\?:\\\/\\\/\/i\.test\(String\(url \|\| ""\)\)/);
  assert.match(entry, /onClick: \(url: string\) => \{ openUrlExpose\(url\); \}/);
  assert.match(entry, /registerItems\("dialogs", \[\{ id: "url-expose", render: UrlExposeDialogSlot \}\]\)/);
  assert.match(entry, /import \{ UrlExposeDialogHost, openUrlExpose \} from "\.\/UrlExposeDialog"/);
});

test("URL expose dialog reuses AuthExposeSection (single form source) and keeps URL context", () => {
  const entry = readFileSync(new URL("./entry.ts", import.meta.url), "utf8");
  const dialog = readFileSync(new URL("./UrlExposeDialog.tsx", import.meta.url), "utf8");
  const form = readFileSync(new URL("./tabs/PortsTab.tsx", import.meta.url), "utf8");
  // The dialog imports the same exported AuthExposeSection used inside PortsTab.
  assert.match(dialog, /import \{ AuthExposeSection \} from "\.\/tabs\/PortsTab"/);
  assert.match(form, /export function AuthExposeSection\(/);
  // Dialog passes URL context: base path local state, result URL composition, preferProtocol.
  assert.match(dialog, /onSetBasePath=\{\(_port, bp\) => setBasePath\(bp\)\}/);
  assert.match(dialog, /mapResultUrl=\{\(u\) => composeExposedUrl\(u, url, basePath \?\? ""\)\}/);
  assert.match(dialog, /preferProtocol=\{target\.protocol\}/);
  assert.match(dialog, /allowToolDownload=\{allowToolDownload\}/);
  // Outer-layer /status cache is handed to AuthExposeSection (no duplicate GET on mount).
  assert.match(dialog, /initialStatus=\{data\}/);
  // Compact auto-height floating dialog (no fixed tall box leaving a dead band).
  assert.match(dialog, /data-ext-float-autoh="1"/);
  // Self port guard + no-local-enroll: dialog must not call the enroll endpoint from Base Path edits.
  assert.match(dialog, /const isSelfPort = selfPort !== undefined/);
  assert.match(dialog, /t\("st.urlExpose\.selfPort"\)/);
  assert.doesNotMatch(dialog, /\/enroll/);
  // AuthExposeSection exposes the three optional hooks.
  assert.match(form, /allowToolDownload\?: boolean;/);
  assert.match(form, /mapResultUrl\?: \(url: string\) => string;/);
  assert.match(form, /preferProtocol\?: "http" \| "https";/);
  assert.match(form, /\.\.\.\(allowToolDownload \? \{ allowToolDownload: true \} : \{\}\)/);
  assert.match(form, /setProtocol\(d\.protocol === "tcp" && preferProtocol \? preferProtocol : d\.protocol\)/);
  // The collapsed upstream section title always shows the current Host value in parentheses.
  assert.match(form, /\{t\("services\.upstreamTitle"\)\} \(\{upHost\}\)/);
  assert.match(form, /initialStatus\?: any;/);
  assert.match(form, /initialStatus != null\s*\n\s*\? Promise\.resolve\(initialStatus\)/);
});

test("i18n: URL expose keys exist in both en and zh-CN tables", () => {
  const i18n = readFileSync(new URL("../../server/i18n.ts", import.meta.url), "utf8");
  for (const key of ["st.urlExpose.action", "st.urlExpose.title", "st.urlExpose.port", "st.urlExpose.selfPort", "st.urlExpose.openSelf", "st.urlExpose.badUrl"]) {
    const re = new RegExp(`"${key.replace(/\./g, "\\.")}"`, "g");
    assert.equal((i18n.match(re) || []).length, 2, key);
  }
});
