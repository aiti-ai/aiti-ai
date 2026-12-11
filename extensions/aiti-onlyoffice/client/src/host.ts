/**
 * aiti-onlyoffice · bundle-local host helpers (set once from entry.register).
 *
 * Kept in its own module so the view and the setup panel share the basePath-aware URL builder,
 * the client-service locator and the extension i18n without touching any cross-extension global
 * (the dependency-injection rules forbid inter-extension globals; this is intra-bundle state).
 */

type ApiUrlFn = (p: string) => string;
type TFn = (key: string, params?: Record<string, unknown>) => string;

let apiUrlFn: ApiUrlFn = (p) => p;
let tFn: TFn | null = null;
let ctxRef: Record<string, any> | null = null;

export function initHost(ctx: Record<string, any>): void {
  ctxRef = ctx || null;
  if (typeof ctx?.apiUrl === "function") apiUrlFn = ctx.apiUrl;
  if (typeof ctx?.t === "function") tFn = ctx.t;
}

/** basePath-aware API URL (dev instance lives behind /dev). */
export function apiUrl(p: string): string {
  try {
    return apiUrlFn(p);
  } catch {
    return p;
  }
}

/** Extension i18n (manifest ui.i18n table); absent table → the Chinese key itself. */
export function t(key: string, params?: Record<string, unknown>): string {
  try {
    return tFn ? String(tFn(key, params)) : key;
  } catch {
    return key;
  }
}

/** Cross-extension client service (soft dependency: undefined when absent). */
export function extService<T = any>(name: string): T | undefined {
  try {
    const fn = ctxRef?.getExtService as ((n: string) => unknown) | undefined;
    return typeof fn === "function" ? (fn(name) as T) : undefined;
  } catch {
    return undefined;
  }
}

/** Ensure another extension's client bundle has run register() (idempotent, host-mediated). */
export async function ensureExt(id: string): Promise<boolean> {
  try {
    const fn = ctxRef?.ensureMaterialized as ((id: string) => Promise<boolean>) | undefined;
    if (typeof fn !== "function") return false;
    await fn(id);
    return true;
  } catch {
    return false;
  }
}

/** Wait for a client service registration (event-driven; no timers). Resolves false on timeout. */
export function waitExtService<T = any>(name: string, timeoutMs = 8000): Promise<T | undefined> {
  const now = extService<T>(name);
  if (now) return Promise.resolve(now);
  return new Promise((resolve) => {
    let settled = false;
    let off: (() => void) | undefined;
    const done = (v: T | undefined) => {
      if (settled) return;
      settled = true;
      try {
        off?.();
      } catch {
        /* noop */
      }
      resolve(v);
    };
    try {
      const on = ctxRef?.onExtServiceChange as ((cb: (key: string, phase: "up" | "down") => void) => () => void) | undefined;
      if (typeof on === "function") {
        off = on((key, phase) => {
          if (phase === "up" && key === name) done(extService<T>(name));
        });
      }
    } catch {
      /* host without the subscription slot: fall through to the immediate check below */
    }
    // Hard stop for a service that never shows up. This is a single timeout, not a polling loop.
    setTimeout(() => done(extService<T>(name)), timeoutMs);
  });
}
