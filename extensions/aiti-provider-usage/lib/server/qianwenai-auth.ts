import * as crypto from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import * as os from "node:os";
import { dirname, join } from "node:path";
import { loginRequired } from "./usage-login.ts";

// QwenAI Platform (platform.qianwenai.com) Token Plan access, emulating the
// official `qianwen` CLI over plain HTTP.
//
// Two credentials are involved:
//   1. access_token  — OAuth device-flow token (`usage:read` scope, ~2 days).
//   2. cliAccessToken — short-lived cs-data bearer, minted from (1) through the
//      flat gateway `ModelStudioRegional/GenerateCLIAccessToken`.
// Quota reads then POST to `cs-data.qianwenai.com/cli/api.json`.
//
// The model API key (`sk-sp-…`) authorizes inference only and never works here.

const API_BASE = "https://cli.qianwenai.com";
const CS_DATA_BASE = "https://cs-data.qianwenai.com";
const AUTH_BASE = "https://t.qianwenai.com";
const USER_AGENT = "qianwen-cli/1.14.0";

/** Login-registry id shared by the adapter, the login provider and the UI. */
export const QIANWENAI_LOGIN_ID = "qianwenai-token-plan";
const REQUEST_TIMEOUT_MS = 15_000;
const CS_TOKEN_SAFETY_MS = 5 * 60_000;
const CS_TOKEN_MAX_AGE_MS = 55 * 60_000;

export interface QwenaiAuth {
  accessToken: string;
  expiresAt?: string;
  user?: string;
  source: "store" | "cli";
}

export interface QwenaiApiResult<T> {
  ok: true;
  data: T;
}

let configDir: string | undefined;
let storeOverride: string | undefined;

/** Called from the extension's server startup with the host-provided config dir. */
export function configureQwenaiAuth(dir: string | undefined): void {
  configDir = dir?.trim() || undefined;
}

function storeFile(): string {
  if (storeOverride) return storeOverride;
  // Host-provided config dir first; PI_WEB_DATA_DIR covers hosts that omit it.
  // The temp fallback only keeps tests/old hosts functional — never hardcode ~/.pi.
  const base = configDir ?? join(process.env.PI_WEB_DATA_DIR?.trim() || os.tmpdir(), "aiti-provider-usage");
  return join(base, "qianwenai-auth.json");
}

/** Test hook: point the credential store at a temp file. */
export function setQwenaiAuthStoreForTests(file: string | undefined): void {
  storeOverride = file;
}

function readJsonFile<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function writeSecureJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // Best effort (Windows).
  }
}

// ---- CLI credential compatibility -----------------------------------------
// Reading the CLI's own encrypted store keeps an existing `qianwen auth login`
// working without a second login. Layout mirrors the CLI: AES-256-GCM with a
// PBKDF2-SHA256 key derived from a machine fingerprint.

function readTrimmed(file: string): string {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

const PATH_SEPARATOR = process.platform === "win32" ? ";" : ":";

function runQuiet(command: string, args: string[], timeout = 3000, extraPath = ""): string {
  const env = extraPath ? { ...process.env, PATH: [process.env.PATH, extraPath].filter(Boolean).join(PATH_SEPARATOR) } : process.env;
  try {
    return execFileSync(command, args, { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout, env }).trim();
  } catch {
    return "";
  }
}

/**
 * Fingerprint candidates, tried in order when decrypting the CLI store.
 *
 * The CLI derives its key from whatever its own PATH resolves (a terminal
 * session), while this extension runs under systemd/launchd with a trimmed
 * PATH. Rather than guess, hash the same segments under a few plausible
 * environments and accept the first one that authenticates:
 *   1. inherited PATH      — matches a CLI launched from a normal shell here
 *   2. inherited + sbin    — macOS keeps ioreg/sysctl in /usr/sbin
 *   3. no exec sources     — hosts where every probe is unavailable
 */
export function fingerprintCandidates(): Buffer[] {
  const envs = ["", "/usr/sbin:/sbin", "/usr/sbin:/sbin:/usr/local/sbin:/usr/local/bin"];
  const seen = new Set<string>();
  const out: Buffer[] = [];
  const push = (parts: string[]): void => {
    if (!parts.length) return;
    const digest = crypto.createHash("sha256").update(parts.join("|")).digest();
    const hex = digest.toString("hex");
    if (seen.has(hex)) return;
    seen.add(hex);
    out.push(digest);
  };
  for (const extraPath of envs) {
    push(
      collectFingerprintParts({
        platform: process.platform,
        read: readTrimmed,
        exec: (command, args) => runQuiet(command, args, 3000, extraPath),
        arch: machineName,
      }),
    );
  }
  push(
    collectFingerprintParts({
      platform: process.platform,
      read: readTrimmed,
      exec: () => "",
      arch: machineName,
    }),
  );
  return out;
}

/** First non-virtual MAC address in `ifconfig` / `ipconfig /all` output. */
function firstMac(output: string): string {
  const macs = [...output.matchAll(/([0-9a-f]{2}(?::[0-9a-f]{2}){5})/gi)]
    .map((match) => match[1].toLowerCase())
    .filter((mac) => {
      const first = Number.parseInt(mac.split(":")[0], 16);
      return !(first & 1) && !(first & 2) && mac !== "00:00:00:00:00:00";
    })
    .sort();
  return macs[0] ?? "";
}

export interface FingerprintSources {
  platform: string;
  /** Reads a small text file, "" when unavailable. */
  read: (file: string) => string;
  /** Runs one fixed command (no shell), "" on failure. */
  exec: (command: string, args: string[]) => string;
  /** uname-style machine name (os.machine / arch mapping). */
  arch: () => string;
}

/**
 * Mirror the qianwen CLI's per-platform fingerprint inputs, in its exact order:
 *   linux  : machine-id, product_uuid, product_serial, board_serial, MAC, arch
 *   win32  : MachineGuid, CSProduct UUID, ProcessorId, MAC, arch
 *   darwin : IOPlatformUUID, IOPlatformSerialNumber, cpu brand, kern.uuid, MAC, arch
 * Exported for tests (the io is injected).
 */
export function collectFingerprintParts(sources: FingerprintSources): string[] {
  const parts: string[] = [];
  if (sources.platform === "linux") {
    const machineId = sources.read("/etc/machine-id") || sources.read("/var/lib/dbus/machine-id");
    if (machineId) parts.push(machineId);
    for (const key of ["product_uuid", "product_serial", "board_serial"]) {
      // dmidecode is the CLI's fallback whenever the sysfs read yields nothing.
      let value = sources.read(`/sys/class/dmi/id/${key}`);
      if (!value) value = sources.exec("dmidecode", ["-s", key.replace(/_/gu, "-")]);
      if (value) parts.push(value);
    }
    const mac = firstMac(sources.exec("ifconfig", []));
    if (mac) parts.push(mac);
  } else if (sources.platform === "win32") {
    const guid = /MachineGuid\s+REG_SZ\s+(\S+)/u.exec(
      sources.exec("reg", ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"]),
    )?.[1]?.trim();
    if (guid) parts.push(guid);
    const uuid = /UUID=(.+)/u.exec(sources.exec("wmic", ["csproduct", "get", "UUID", "/value"]))?.[1]?.trim();
    if (uuid) parts.push(uuid);
    const cpu = /ProcessorId=(.+)/u.exec(sources.exec("wmic", ["cpu", "get", "ProcessorId", "/value"]))?.[1]?.trim();
    if (cpu) parts.push(cpu);
    const mac = firstMac(sources.exec("ipconfig", ["/all"]));
    if (mac) parts.push(mac);
  } else if (sources.platform === "darwin") {
    const ioreg = sources.exec("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]);
    const uuid = /"IOPlatformUUID"\s*=\s*"([^"]+)"/u.exec(ioreg)?.[1];
    if (uuid) parts.push(uuid);
    const serial = /"IOPlatformSerialNumber"\s*=\s*"([^"]+)"/u.exec(ioreg)?.[1];
    if (serial) parts.push(serial);
    const brand = sources.exec("sysctl", ["-n", "machdep.cpu.brand_string"]);
    if (brand) parts.push(brand);
    const kern = sources.exec("sysctl", ["-n", "kern.uuid"]);
    if (kern) parts.push(kern);
    const mac = firstMac(sources.exec("ifconfig", []));
    if (mac) parts.push(mac);
  }
  const arch = sources.arch();
  if (arch) parts.push(arch);
  return parts.filter(Boolean);
}

function machineName(): string {
  try {
    const value = typeof os.machine === "function" ? os.machine() : "";
    if (value) return value;
  } catch {
    // Fall through to the arch mapping below.
  }
  const mapped: Record<string, string> = { x64: "x86_64", arm64: "aarch64", arm: "armv7l", ia32: "i686" };
  return mapped[process.arch] ?? process.arch;
}

/** Diagnostic helper (first candidate fingerprint). */
export function machineFingerprint(): Buffer {
  const parts = collectFingerprintParts({ platform: process.platform, read: readTrimmed, exec: runQuiet, arch: machineName });
  if (!parts.length) throw new Error("Cannot collect machine fingerprint information.");
  return crypto.createHash("sha256").update(parts.join("|")).digest();
}

function decryptCliFile(file: string): Record<string, unknown> | undefined {
  const raw = readJsonFile<{ version?: number; salt?: string; nonce?: string; ciphertext?: string }>(file);
  if (!raw?.salt || !raw.nonce || !raw.ciphertext || raw.version !== 1) return undefined;
  const salt = Buffer.from(raw.salt, "base64");
  const nonce = Buffer.from(raw.nonce, "base64");
  const ciphertext = Buffer.from(raw.ciphertext, "base64");
  if (salt.length !== 32 || nonce.length !== 12 || ciphertext.length <= 16) return undefined;
  for (const fingerprint of fingerprintCandidates()) {
    const key = crypto.pbkdf2Sync(fingerprint, salt, 260_000, 32, "sha256");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
    try {
      const plain = Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final()]).toString("utf8");
      return JSON.parse(plain) as Record<string, unknown>;
    } catch {
      // Wrong candidate: try the next environment.
    }
  }
  return undefined;
}

function readCliAccessToken(): QwenaiAuth | undefined {
  const file = join(os.homedir(), ".qianwen", "credentials");
  if (!existsSync(file)) return undefined;
  let payload: Record<string, unknown> | undefined;
  try {
    payload = decryptCliFile(file);
  } catch (error) {
    console.warn(`[provider-usage] qianwen CLI credential read failed (${file}): ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
  if (!payload) {
    console.warn(`[provider-usage] qianwen CLI credential could not be decrypted (${file}); machine fingerprint mismatch.`);
    return undefined;
  }
  const accessToken = typeof payload?.access_token === "string" ? payload.access_token : "";
  if (!accessToken) return undefined;
  const user = payload?.user && typeof payload.user === "object" ? String((payload.user as Record<string, unknown>).aliyunId ?? "") : "";
  return {
    accessToken,
    ...(typeof payload?.expires_at === "string" ? { expiresAt: payload.expires_at } : {}),
    ...(user ? { user } : {}),
    source: "cli",
  };
}

function tokenUsable(auth: QwenaiAuth): boolean {
  if (!auth.expiresAt) return true;
  const expiry = Date.parse(auth.expiresAt);
  return !Number.isFinite(expiry) || expiry - Date.now() > 30_000;
}

/** Stored token first (fresh only), then the CLI's encrypted store. */
export function loadQwenaiAuth(): QwenaiAuth | undefined {
  const stored = readJsonFile<{ access_token?: string; expires_at?: string; user?: string }>(storeFile());
  if (typeof stored?.access_token === "string" && stored.access_token) {
    const auth: QwenaiAuth = {
      accessToken: stored.access_token,
      ...(typeof stored.expires_at === "string" ? { expiresAt: stored.expires_at } : {}),
      ...(typeof stored.user === "string" ? { user: stored.user } : {}),
      source: "store",
    };
    if (tokenUsable(auth)) return auth;
  }
  const fromCli = readCliAccessToken();
  if (fromCli && tokenUsable(fromCli)) return fromCli;
  // Expired everywhere: report the newest known expiry so the UI can explain.
  return stored?.access_token ? { accessToken: "", expiresAt: stored.expires_at, source: "store" } : undefined;
}

export function saveQwenaiAuth(auth: { accessToken: string; expiresAt?: string; user?: string }): void {
  writeSecureJson(storeFile(), {
    access_token: auth.accessToken,
    ...(auth.expiresAt ? { expires_at: auth.expiresAt } : {}),
    ...(auth.user ? { user: auth.user } : {}),
    saved_at: new Date().toISOString(),
  });
}

// ---- cs-data bearer --------------------------------------------------------
//
// Each `GenerateCLIAccessToken` call invalidates the previous bearer (single
// console session), so dev and prod instances sharing one OAuth token would
// knock each other out. The bearer is therefore cached in a file next to the
// credential store (both instances resolve the same host data dir) and only
// re-minted when missing, stale, or explicitly rejected.

const csTokenCache = new Map<string, { token: string; at: number }>();

function csCacheFile(): string {
  return join(dirname(storeFile()), "qianwenai-cs-token.json");
}

function cacheKey(accessToken: string): string {
  return crypto.createHash("sha256").update(accessToken).digest("hex").slice(0, 32);
}

function readSharedCsToken(key: string): string | undefined {
  const raw = readJsonFile<{ key?: string; token?: string; at?: number }>(csCacheFile());
  if (raw?.key !== key || typeof raw.token !== "string" || !raw.token || typeof raw.at !== "number") return undefined;
  if (Date.now() - raw.at >= CS_TOKEN_MAX_AGE_MS - CS_TOKEN_SAFETY_MS) return undefined;
  return raw.token;
}

function dropCsToken(accessToken: string): void {
  csTokenCache.delete(accessToken);
  try {
    const raw = readJsonFile<{ key?: string }>(csCacheFile());
    if (raw?.key === cacheKey(accessToken)) rmSync(csCacheFile(), { force: true });
  } catch {
    // Cache file is best effort.
  }
}

async function mintCsToken(accessToken: string): Promise<string> {
  const response = await fetch(`${API_BASE}/data/v2/api.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}`, "User-Agent": USER_AGENT },
    body: JSON.stringify({
      product: "ModelStudioRegional",
      action: "GenerateCLIAccessToken",
      region: "cn-beijing",
      params: {},
      version: "2026-02-10",
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const payload = (await response.json().catch(() => undefined)) as Record<string, unknown> | undefined;
  const data = payload && typeof payload.data === "object" && payload.data ? (payload.data as Record<string, unknown>) : undefined;
  const token = typeof data?.cliAccessToken === "string" ? data.cliAccessToken : "";
  if (!response.ok || !token) {
    console.warn(`[provider-usage] qianwen cs-token mint failed: http=${response.status} code=${String(payload?.code ?? payload?.status ?? "-")} message=${String(payload?.message ?? payload?.error ?? "-")}`);
    throw new Error(payload?.message ? `Token issuance failed: ${String(payload.message)}` : "Token issuance failed.");
  }
  csTokenCache.set(accessToken, { token, at: Date.now() });
  try {
    writeSecureJson(csCacheFile(), { key: cacheKey(accessToken), token, at: Date.now() });
  } catch {
    // Shared cache is best effort.
  }
  return token;
}

async function csToken(accessToken: string, fresh = false): Promise<string> {
  if (!fresh) {
    const cached = csTokenCache.get(accessToken);
    if (cached && Date.now() - cached.at < CS_TOKEN_MAX_AGE_MS - CS_TOKEN_SAFETY_MS) return cached.token;
    const shared = readSharedCsToken(cacheKey(accessToken));
    if (shared) {
      csTokenCache.set(accessToken, { token: shared, at: Date.now() });
      return shared;
    }
  }
  return mintCsToken(accessToken);
}

interface Envelope {
  code?: unknown;
  successResponse?: unknown;
  data?: {
    success?: unknown;
    errorCode?: unknown;
    errorMsg?: unknown;
    DataV2?: { ret?: unknown; data?: unknown };
  };
}

/** POST one console gateway API through the cs-data endpoint. */
export async function callQwenaiApi<T>(api: string, data: Record<string, unknown>, accessToken: string): Promise<T> {
  const attempt = async (freshToken: boolean): Promise<{ retry: boolean; value?: T }> => {
    const token = await csToken(accessToken, freshToken);
    const body = new URLSearchParams({
      params: JSON.stringify({
        Api: api,
        V: "1.0",
        Data: {
          ...data,
          cornerstoneParam: {
            protocol: "V2",
            console: "ONE_CONSOLE",
            productCode: "p_efm",
            switchUserType: 3,
            consoleSite: "QIANWENAI",
          },
        },
      }),
      region: "cn-beijing",
    });
    const response = await fetch(
      `${CS_DATA_BASE}/cli/api.json?action=BroadScopeAspnGateway&product=sfm_bailian&api=${encodeURIComponent(api)}`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded", "User-Agent": USER_AGENT },
        body: body.toString(),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    const payload = (await response.json().catch(() => undefined)) as Envelope | undefined;
    if (!payload) throw new Error("The console gateway returned no JSON.");
    if (payload.successResponse !== true || String(payload.code) !== "200") {
      // A stale cs-data bearer is worth exactly one refresh.
      if (response.status === 401 || String(payload.code) === "401" || String(payload.code) === "403") return { retry: true };
      throw new Error(`The console gateway rejected the request (code ${String(payload.code ?? response.status)}).`);
    }
    const outer = payload.data;
    const errorCode = String(outer?.errorCode ?? "");
    if (errorCode === "BailianGateway.Login.NotLogined") {
      // Another instance may have re-minted the single-session bearer: drop the
      // cache and let the caller retry once.
      dropCsToken(accessToken);
      return { retry: true };
    }
    if (outer?.success !== true || (errorCode && errorCode !== "")) {
      const message = String(outer?.errorMsg ?? "").trim();
      throw new Error(message ? `Console gateway: ${message}` : "The console gateway did not confirm success.");
    }
    const ret = Array.isArray(outer?.DataV2?.ret) ? String(outer.DataV2.ret[0] ?? "") : "";
    if (ret && !ret.startsWith("SUCCESS::")) throw new Error(`Console gateway: ${ret}`);
    const business = outer?.DataV2?.data as { code?: unknown; success?: unknown; data?: unknown } | undefined;
    if (business && business.success === false) throw new Error(`Console gateway: ${String(business.code ?? "failure")}`);
    return { retry: false, value: (business?.data ?? undefined) as T };
  };

  const first = await attempt(false);
  if (first.retry) {
    const second = await attempt(true);
    if (second.retry) throw loginRequired(QIANWENAI_LOGIN_ID);
    return second.value as T;
  }
  return first.value as T;
}

// ---- device flow -----------------------------------------------------------

export interface PendingLogin {
  clientId: string;
  verifier: string;
  deviceToken: string;
  expiresAt: number;
  intervalMs: number;
}

// One handshake per login id: several console-session providers can be waiting
// for authorization at the same time without overwriting each other.
const pendingLogins = new Map<string, PendingLogin>();

/** Stable CLI-compatible device id so an existing `qianwen` install shares it. */
function deviceId(): string {
  const file = join(os.homedir(), ".qianwen", "device");
  const existing = readTrimmed(file);
  if (existing) return existing;
  const id = crypto.randomUUID();
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${id}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {
    // Best effort — a generated id still works for this process.
  }
  return id;
}

function bearer(userAgent = USER_AGENT): Record<string, string> {
  return { "User-Agent": userAgent };
}

export async function startDeviceLogin(
  loginId: string = QIANWENAI_LOGIN_ID,
): Promise<{ verificationUrl: string; expiresIn: number; intervalSeconds: number }> {
  const clientId = deviceId();
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const url = `${AUTH_BASE}/cli/device/code?client_id=${encodeURIComponent(clientId)}&code_challenge=${challenge}&code_challenge_method=S256`;
  const response = await fetch(url, { method: "POST", headers: bearer(), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const payload = (await response.json().catch(() => undefined)) as
    | { Success?: boolean; Data?: { Token?: string; ExpiresIn?: number; VerificationUrl?: string; Interval?: number } }
    | undefined;
  const data = payload?.Data;
  if (!response.ok || payload?.Success !== true || !data?.Token || !data?.VerificationUrl) {
    throw new Error("The device-flow authorization request failed.");
  }
  const expiresIn = Number(data.ExpiresIn ?? 300);
  const intervalSeconds = Math.max(2, Number(data.Interval ?? 2));
  pendingLogins.set(loginId, {
    clientId,
    verifier,
    deviceToken: data.Token,
    expiresAt: Date.now() + expiresIn * 1000,
    intervalMs: intervalSeconds * 1000,
  });
  return { verificationUrl: data.VerificationUrl, expiresIn, intervalSeconds };
}

function objectField(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** Normalize an `ExpireTime` / `expires_at` value: ISO string, epoch s or ms. */
function toIsoExpiry(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return new Date(value < 1e12 ? value * 1000 : value).toISOString();
  }
  if (typeof value !== "string" || !value.trim()) return undefined;
  const text = value.trim();
  if (/^\d+$/u.test(text)) {
    const numeric = Number(text);
    return new Date(numeric < 1e12 ? numeric * 1000 : numeric).toISOString();
  }
  const parsed = Date.parse(/^\d{4}-\d{2}-\d{2}[ T]/u.test(text) && !text.includes("T") ? text.replace(" ", "T") : text);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

/**
 * Normalize one `/cli/device/token` payload body.
 *
 * A completed handshake carries the credential under `Data.Credentials`
 * (`AccessToken` / `ExpireTime` / `User.AliyunId`), which is where the official
 * CLI reads it from; the flat spellings stay as fallbacks. Missing this shape
 * is why an authorized handshake used to look like an endless pending poll.
 */
export function parseDeviceTokenPayload(
  data: Record<string, unknown>,
): { status: "pending" } | { status: "rejected" } | { status: "complete"; accessToken?: string; expiresAt?: string; user?: string } {
  const state = String(data.Status ?? data.status ?? "").toLowerCase();
  if (state === "authorization_pending" || state === "slow_down" || state === "pending") return { status: "pending" };
  if (state === "expired_token" || state === "access_denied" || state === "denied") return { status: "rejected" };
  const credentials = objectField(data.Credentials) ?? objectField(data.credentials);
  const accessToken = String(credentials?.AccessToken ?? credentials?.access_token ?? data.access_token ?? data.accessToken ?? "").trim();
  if (state !== "complete" && !accessToken) return { status: "pending" };
  const userRecord = objectField(credentials?.User) ?? objectField(data.user);
  // The CLI falls back to `Organization` when the account has no aliyunId.
  const user =
    String(userRecord?.AliyunId ?? userRecord?.aliyunId ?? userRecord?.Organization ?? data.aliyunId ?? "") || undefined;
  const explicitExpiry = toIsoExpiry(credentials?.ExpireTime ?? credentials?.expire_time ?? data.expires_at ?? data.expiresAt);
  const expiresIn = Number(data.expires_in ?? data.expiresIn ?? 0);
  const expiresAt = explicitExpiry ?? (Number.isFinite(expiresIn) && expiresIn > 0 ? new Date(Date.now() + expiresIn * 1000).toISOString() : undefined);
  return { status: "complete", ...(accessToken ? { accessToken } : {}), ...(expiresAt ? { expiresAt } : {}), ...(user ? { user } : {}) };
}

export async function pollDeviceLogin(loginId: string = QIANWENAI_LOGIN_ID): Promise<
  | { status: "pending"; expiresIn: number }
  | { status: "ok"; user?: string; expiresAt?: string }
  | { status: "none" }
> {
  const pending = pendingLogins.get(loginId);
  if (!pending) return { status: "none" };
  if (Date.now() > pending.expiresAt) {
    pendingLogins.delete(loginId);
    return { status: "none" };
  }
  const { clientId, verifier, deviceToken } = pending;
  const url = `${AUTH_BASE}/cli/device/token?client_id=${encodeURIComponent(clientId)}&token=${encodeURIComponent(deviceToken)}&code_verifier=${encodeURIComponent(verifier)}`;
  const response = await fetch(url, { method: "POST", headers: bearer(), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const payload = (await response.json().catch(() => undefined)) as
    | { Success?: boolean; Data?: Record<string, unknown>; error?: string }
    | undefined;
  const data = payload?.Data ?? {};
  const retryIn = Math.max(0, Math.round((pending.expiresAt - Date.now()) / 1000));
  // 4xx = the device code is dead (expired/denied); an explicit Success:false is
  // terminal too. 5xx and network errors are worth another poll, so the
  // handshake stays alive.
  if (!response.ok || payload?.Success === false) {
    if (payload?.Success === false || (response.status >= 400 && response.status < 500)) {
      pendingLogins.delete(loginId);
      throw new Error("The device-flow authorization was rejected or expired.");
    }
    return { status: "pending", expiresIn: retryIn };
  }
  const result = parseDeviceTokenPayload(data);
  if (result.status === "pending") return { status: "pending", expiresIn: retryIn };
  if (result.status === "rejected") {
    pendingLogins.delete(loginId);
    throw new Error("The device-flow authorization was rejected or expired.");
  }
  const { accessToken, expiresAt, user } = result;
  if (!accessToken) {
    pendingLogins.delete(loginId);
    throw new Error("Authorization completed without an access token.");
  }
  saveQwenaiAuth({ accessToken, ...(expiresAt ? { expiresAt } : {}), ...(user ? { user } : {}) });
  pendingLogins.delete(loginId);
  return { status: "ok", ...(user ? { user } : {}), ...(expiresAt ? { expiresAt } : {}) };
}

export function loginPending(loginId: string = QIANWENAI_LOGIN_ID): boolean {
  const pending = pendingLogins.get(loginId);
  return pending !== undefined && Date.now() < pending.expiresAt;
}