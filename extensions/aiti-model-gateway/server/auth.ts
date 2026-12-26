/**
 * Gateway token store: `<configDir>/tokens.json`.
 *
 * Security properties
 *   - only `sha256(salt:token)` is persisted; the plaintext is shown exactly once
 *     (on creation) and is unrecoverable afterwards,
 *   - comparison is constant-time (hash both sides, then timingSafeEqual),
 *   - revocation is immediate (no token cache beyond file mtime).
 *
 * Posture
 *   - no token at all and `requireToken` unset → open (local convenience, logged),
 *   - any token present, or `AITI_MODEL_GATEWAY_TOKEN`, or `requireToken:true` → mandatory.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type TokenSubject = "agent" | "external";

export interface TokenRow {
  id: string;
  name: string;
  prefix: string;
  hash: string;
  salt: string;
  /** Usage classification: "agent" = the client keeps its own token stats (claude/zcode/…
   *  JSONL) so gateway traffic must NOT be double-counted into the usage totals;
   *  "external" = no own stats (curl / SDK / token-less CLIs) → count into totals.
   *  Absent on legacy rows = "external". */
  subject?: TokenSubject;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

interface TokensFile {
  version: 1;
  tokens: TokenRow[];
}

export interface AuthState {
  /** A token must be presented for this request. */
  requireToken: boolean;
  /** Where the requirement comes from. */
  source: "env" | "file" | "config" | "open";
  tokens: TokenRow[];
}

const ENV_TOKEN_NAME = "AITI_MODEL_GATEWAY_TOKEN";
export const TOKEN_PREFIX = "aigw_";

function tokensPath(configDir: string): string {
  return join(configDir, "tokens.json");
}

// CodeQL js/insufficient-password-hash: key the token digest with a server-side HMAC
// key instead of bare salted SHA-256. Hashes written by older builds no longer verify
// — tokens must be re-created once after this change.
const TOKEN_HMAC_KEY = "aiti-model-gateway:tokens:v2";
function hashToken(token: string, salt: string): string {
  return createHmac("sha256", TOKEN_HMAC_KEY).update(`${salt}:${token}`).digest("hex");
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

let cache: { path: string; mtimeMs: number; data: TokensFile } | null = null;

function readTokens(configDir: string): TokensFile {
  const path = tokensPath(configDir);
  if (!existsSync(path)) return { version: 1, tokens: [] };
  try {
    const mtimeMs = statSync(path).mtimeMs;
    if (cache && cache.path === path && cache.mtimeMs === mtimeMs) return cache.data;
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<TokensFile>;
    const data: TokensFile = {
      version: 1,
      tokens: Array.isArray(raw.tokens) ? (raw.tokens as TokenRow[]).filter((t) => t && typeof t.hash === "string") : [],
    };
    cache = { path, mtimeMs, data };
    return data;
  } catch {
    return { version: 1, tokens: [] };
  }
}

function writeTokens(configDir: string, data: TokensFile): void {
  mkdirSync(configDir, { recursive: true });
  const path = tokensPath(configDir);
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, tokens: data.tokens }, null, 2) + "\n", "utf8");
  renameSync(tmp, path);
  cache = null;
}

function activeTokens(data: TokensFile): TokenRow[] {
  return data.tokens.filter((t) => !t.revokedAt);
}

export function authState(configDir: string, requireTokenFlag: boolean | undefined): AuthState {
  const envToken = process.env[ENV_TOKEN_NAME] || "";
  const data = readTokens(configDir);
  const active = activeTokens(data);
  if (envToken) {
    return {
      requireToken: true,
      source: "env",
      tokens: [
        { id: "env", name: "env", prefix: envToken.slice(0, 6), hash: "", salt: "", createdAt: 0, lastUsedAt: null, revokedAt: null },
        ...active,
      ],
    };
  }
  if (active.length > 0) return { requireToken: true, source: "file", tokens: active };
  // A token file with only revoked rows still means "this deployment uses auth":
  // revoking the last token must not silently reopen the endpoint. Delete the
  // file to go back to open mode.
  if (data.tokens.length > 0) return { requireToken: true, source: "file", tokens: active };
  if (requireTokenFlag === true) return { requireToken: true, source: "config", tokens: [] };
  return { requireToken: false, source: "open", tokens: [] };
}

/** Verify a presented token; returns the matching row (env token uses a synthetic row). */
export function verifyToken(configDir: string, raw: string): TokenRow | null {
  const token = String(raw || "").trim();
  if (!token) return null;

  const envToken = process.env[ENV_TOKEN_NAME] || "";
  if (envToken && safeEqual(hashToken(token, "env"), hashToken(envToken, "env"))) {
    return { id: "env", name: "env", prefix: token.slice(0, 6), hash: "", salt: "", createdAt: 0, lastUsedAt: null, revokedAt: null };
  }

  const data = readTokens(configDir);
  for (const row of data.tokens) {
    if (row.revokedAt) continue;
    if (!row.salt) continue;
    if (safeEqual(hashToken(token, row.salt), row.hash)) {
      void touchToken(configDir, row.id);
      return row;
    }
  }
  return null;
}

const lastTouch = new Map<string, number>();

/** Persist lastUsedAt at most once a minute per token (avoids a write per request). */
function touchToken(configDir: string, id: string): void {
  if (id === "env") return;
  const now = Date.now();
  const previous = lastTouch.get(id) ?? 0;
  if (now - previous < 60_000) return;
  lastTouch.set(id, now);
  try {
    const data = readTokens(configDir);
    const row = data.tokens.find((t) => t.id === id);
    if (!row) return;
    row.lastUsedAt = now;
    writeTokens(configDir, data);
  } catch {
    /* best-effort metadata only */
  }
}

/** True when the tokens file holds ANY record (including revoked ones). Bootstrap requires a never-used store. */
export function hasTokenRecords(configDir: string): boolean {
  return readTokens(configDir).tokens.length > 0;
}

export function createToken(configDir: string, name: string, subject?: string): { token: string; row: TokenRow } {
  const token = TOKEN_PREFIX + randomBytes(24).toString("base64url");
  const salt = randomBytes(8).toString("hex");
  const now = Date.now();
  const row: TokenRow = {
    id: `tk_${randomBytes(4).toString("hex")}`,
    // Control characters would inject fake log lines; fold them to spaces.
    name: String(name || "unnamed").replace(/[\r\n\t\f\v]/g, " ").trim().slice(0, 64) || "unnamed",
    subject: subject === "agent" ? "agent" : "external",
    prefix: token.slice(0, 12),
    hash: hashToken(token, salt),
    salt,
    createdAt: now,
    lastUsedAt: null,
    revokedAt: null,
  };
  const data = readTokens(configDir);
  data.tokens.push(row);
  writeTokens(configDir, data);
  return { token, row };
}

export function revokeToken(configDir: string, id: string): boolean {
  const data = readTokens(configDir);
  const row = data.tokens.find((t) => t.id === id);
  if (!row || row.revokedAt) return false;
  row.revokedAt = Date.now();
  writeTokens(configDir, data);
  return true;
}

/** Public view: no hash / salt ever leaves the process. */
export function listTokens(configDir: string): Array<Pick<TokenRow, "id" | "name" | "prefix" | "subject" | "createdAt" | "lastUsedAt" | "revokedAt">> {
  return readTokens(configDir).tokens.map(({ id, name, prefix, subject, createdAt, lastUsedAt, revokedAt }) => ({
    id, name, prefix, subject: subject === "agent" ? "agent" : "external", createdAt, lastUsedAt, revokedAt,
  }));
}
