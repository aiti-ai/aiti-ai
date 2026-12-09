import type { ProviderUsageId } from "./ids.ts";

// Console-session login registry.
//
// Many providers report quota only behind a browser/console session (QwenAI
// Token Plan, and alike). Adapters for those providers cannot ask for an API
// key: they need the user to authorize once, then refresh a short-lived token.
// This registry is the extension point:
//
//   1. a provider registers a UsageLoginProvider (status / start / poll),
//   2. its adapter throws `loginRequired(id)` when no usable token exists,
//   3. the UI turns that marker into one "log in" button, and the generic
//      /logins + /login/* APIs drive the device-flow handshake.
//
// Adding a provider therefore needs no UI work: implement the three hooks and
// call registerUsageLogin() at module load (own extension or another one —
// lib/server/index.ts re-exports the registry).

export type UsageLoginState = "ok" | "login-required";

export interface UsageLoginStatus {
  id: string;
  providerName: string;
  state: UsageLoginState;
  /** Account label reported by the provider (e.g. aliyunId). */
  user?: string;
  /** When the current token stops working, if known. */
  expiresAt?: string;
}

export interface UsageLoginStart {
  /** URL the user must open and approve (device flow / OAuth consent). */
  verificationUrl: string;
  expiresIn: number;
  intervalSeconds: number;
  /** Optional one-line instruction for the UI. */
  hint?: string;
}

export interface UsageLoginPoll {
  status: "pending" | "ok" | "none";
  user?: string;
  expiresAt?: string;
  message?: string;
}

export interface UsageLoginProvider {
  id: string;
  providerName: string;
  /** Read the current credential state without side effects. */
  status(): UsageLoginStatus | Promise<UsageLoginStatus>;
  /** Begin a handshake; returns the URL the user opens. */
  start(): Promise<UsageLoginStart>;
  /** Poll the handshake once; "ok" means the credential was persisted. */
  poll(): Promise<UsageLoginPoll>;
  /** Optional: forget the stored credential. */
  logout?(): void | Promise<void>;
}

const logins = new Map<string, UsageLoginProvider>();

export function registerUsageLogin(provider: UsageLoginProvider): void {
  if (logins.has(provider.id)) {
    console.warn(`[provider-usage] duplicate login provider for ${provider.id}; replacing previous registration`);
  }
  logins.set(provider.id, provider);
}

export function getUsageLogin(id: string): UsageLoginProvider | undefined {
  return logins.get(id);
}

export function listUsageLogins(): UsageLoginProvider[] {
  return [...logins.values()];
}

/** Adapters throw this so the UI can offer the matching login button. */
export const LOGIN_REQUIRED_PREFIX = "USAGE_LOGIN_REQUIRED:";

export function loginRequired(loginId: string): Error {
  return new Error(`${LOGIN_REQUIRED_PREFIX}${loginId}`);
}

export function loginRequiredId(message: string | undefined | null): string | undefined {
  if (!message) return undefined;
  const index = message.indexOf(LOGIN_REQUIRED_PREFIX);
  if (index < 0) return undefined;
  const id = message.slice(index + LOGIN_REQUIRED_PREFIX.length).split(/\s/u)[0]?.trim();
  return id || undefined;
}

/** Value stored in UsageReport.buckets — not used, kept for type convenience. */
export type UsageLoginProviderId = ProviderUsageId;