#!/usr/bin/env node
/**
 * cws-token.mjs — exchange a Chrome Web Store OAuth authorization code for a refresh token
 * and store it in ~/.aiti/store-credentials.json (the `cws` section).
 *
 * Why this exists: in Testing-mode consent screens Google expires refresh tokens after 7 days,
 * so re-authorizing is a recurring chore. Run the consent URL, copy the `code` from the
 * redirect (http://127.0.0.1:8765/?code=...) and hand it here.
 *
 * Usage:
 *   node scripts/cws-token.mjs --code "4/0A..."      # exchange and persist
 *   node scripts/cws-token.mjs --url "http://127.0.0.1:8765/?code=4/0A..."   # paste the whole redirect
 *
 * The token endpoint has no IPv4 route on some networks (DNS hands out a blackholed address);
 * the request therefore retries with --resolve against known-good edge IPs.
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

const CRED = join(homedir(), ".aiti/store-credentials.json");
const TOKEN_HOST = "oauth2.googleapis.com";
const FALLBACK_IPS = ["142.250.66.74", "172.217.163.46", "142.251.42.234"];

function arg(name) {
  const i = process.argv.indexOf("--" + name);
  return i > 0 ? process.argv[i + 1] : "";
}

let code = arg("code");
const url = arg("url");
if (!code && url) {
  try { code = new URL(url).searchParams.get("code") || ""; } catch { code = ""; }
}
if (!code) {
  console.error("missing --code (or --url with ?code=...)");
  process.exit(2);
}
if (!existsSync(CRED)) {
  console.error("missing credentials file: " + CRED);
  process.exit(2);
}

const all = JSON.parse(readFileSync(CRED, "utf8"));
const cws = all.cws;
if (!cws || !cws.client_id || !cws.client_secret) {
  console.error("cws section is missing client_id/client_secret");
  process.exit(2);
}

function curlToken(extraArgs) {
  const args = ["-s", "-X", "POST", ...extraArgs, `https://${TOKEN_HOST}/token`,
    "-d", "client_id=" + cws.client_id,
    "-d", "client_secret=" + cws.client_secret,
    "-d", "code=" + code,
    "-d", "grant_type=authorization_code",
    "-d", "redirect_uri=" + (cws.redirect_uri || "http://127.0.0.1:8765")];
  const out = execFileSync("curl", args, { encoding: "utf8", timeout: 30000 });
  try { return JSON.parse(out); } catch { return { error: "bad_response", raw: out.slice(0, 120) }; }
}

let res = null;
for (const attempt of [[], ...FALLBACK_IPS.map((ip) => ["--resolve", `${TOKEN_HOST}:443:${ip}`])]) {
  try {
    res = curlToken(attempt);
  } catch (e) {
    continue; // timeout / transport error -> try the next edge IP
  }
  if (res && !res.error) break;
  if (res && res.error && res.error !== "bad_response") break; // a real OAuth error: stop retrying
}

if (!res || res.error) {
  console.error("✗ token exchange failed: " + JSON.stringify(res || {}).slice(0, 200));
  if (res && res.error === "invalid_grant") console.error("  the code is single-use and expires in ~10 minutes — re-run the consent URL");
  process.exit(1);
}
if (!res.refresh_token) {
  console.error("✗ no refresh_token returned (the consent screen must be prompted with access_type=offline & prompt=consent)");
  process.exit(1);
}

cws.refresh_token = res.refresh_token;
cws.reauthed_at = new Date().toISOString();
all.cws = cws;
writeFileSync(CRED, JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
console.log("✓ refresh_token updated (len " + res.refresh_token.length + ", scope " + (res.scope || "").split(" ").join(",") + ")");
console.log("  written to " + CRED + " (0600)");