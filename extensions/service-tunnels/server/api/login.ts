/**
 * api/login — generic CLI sign-in domain for tunnel types that declare a
 * login spec (TUNNEL_LOGIN in service-tunnels). No provider-specific logic
 * here: the client passes the tunnel type as `target`.
 *
 *   GET  login-status?target=<type>   → tool installed? logged in? + current login state
 *   POST login-start {target, variant?} → launch the declared login command (returns immediately)
 *   POST login-cancel {target}        → kill the in-flight login process
 *   POST login-logout {target}        → clear the cached CLI login
 *   GET  login-events?target=<type>   → SSE stream of login state/output events
 *
 * The library owns the child process and event stream; a transient HTTP/SSE
 * disconnect never drops an in-flight sign-in.
 */
import { getServiceTunnels } from "../integration.ts";
import type { ExtApiContextLike } from "../api.ts";

export interface CliLoginState {
  status: "idle" | "preparing" | "waiting" | "success" | "error" | "cancelled";
  running: boolean;
  target?: string;
  variant?: string;
  command?: string;
  output: string;
  verificationUrl?: string;
  deviceCode?: string;
  user?: string;
  detail?: string;
  error?: string;
  exitCode?: number | null;
  startedAt?: number;
  endedAt?: number;
}

interface CliLoginStatus {
  installed: boolean;
  loggedIn: boolean;
  user?: string;
  detail?: string;
  error?: string;
}

interface CliLoginTargetInfo {
  id: string;
  tool: string;
  loginArgs: string[];
  variants: string[];
  defaultVariant?: string;
}

interface LoginApi {
  targets(): CliLoginTargetInfo[];
  status(target: string): Promise<CliLoginStatus>;
  state(target: string): CliLoginState;
  start(target: string, opts?: { variant?: string }): Promise<CliLoginState>;
  cancel(target: string): Promise<CliLoginState>;
  logout(target: string): Promise<{ ok: boolean; output?: string; error?: string }>;
  subscribe(cb: (ev: { type: string; target: string; state: CliLoginState }) => void): () => void;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

const MAX_SSE = 8;
let activeSse = 0;

function loginApi(): LoginApi | null {
  const st = getServiceTunnels() as unknown as { login?: LoginApi };
  const api = st.login;
  if (!api || typeof api.start !== "function" || typeof api.status !== "function") return null;
  return api;
}

function allowDownload(): boolean {
  try {
    const st = getServiceTunnels() as unknown as { tools?: { allowDownload?: () => boolean } };
    return st.tools?.allowDownload?.() ?? true;
  } catch {
    return true;
  }
}

function present(api: LoginApi, target: unknown): target is string {
  return typeof target === "string" && target.length > 0 && api.targets().some((t) => t.id === target);
}

export async function handleLoginApi(req: Request, ctx: ExtApiContextLike): Promise<Response | null> {
  const p = ctx.path || [];
  if (p.length !== 1 || typeof p[0] !== "string" || !p[0].startsWith("login-")) return null;
  const route = p[0];
  const known = new Set(["login-status", "login-start", "login-cancel", "login-logout", "login-events"]);
  if (!known.has(route)) return null;

  if (route === "login-status" && req.method === "GET") {
    const api = loginApi();
    if (!api) return json({ error: "this service-tunnels library has no CLI login support (upgrade required)" }, 501);
    const target = ctx.searchParams.get("target");
    if (!present(api, target)) return json({ error: `unknown login target: ${String(target ?? "")}` }, 400);
    try {
      const status = await api.status(target);
      return json({ ...status, allowDownload: allowDownload(), login: api.state(target), target });
    } catch (err) {
      return json({ error: String((err as Error)?.message ?? err) }, 500);
    }
  }

  if (route === "login-start" && req.method === "POST") {
    const api = loginApi();
    if (!api) return json({ error: "this service-tunnels library has no CLI login support (upgrade required)" }, 501);
    try {
      const body = (await req.json().catch(() => ({}))) as { target?: unknown; variant?: unknown };
      if (!present(api, body.target)) return json({ error: `unknown login target: ${String(body.target ?? "")}` }, 400);
      const opts = typeof body.variant === "string" && body.variant ? { variant: body.variant } : undefined;
      return json(await api.start(body.target, opts));
    } catch (err) {
      return json({ error: String((err as Error)?.message ?? err) }, 500);
    }
  }

  if (route === "login-cancel" && req.method === "POST") {
    const api = loginApi();
    if (!api) return json({ error: "this service-tunnels library has no CLI login support (upgrade required)" }, 501);
    try {
      const body = (await req.json().catch(() => ({}))) as { target?: unknown };
      if (!present(api, body.target)) return json({ error: `unknown login target: ${String(body.target ?? "")}` }, 400);
      return json(await api.cancel(body.target));
    } catch (err) {
      return json({ error: String((err as Error)?.message ?? err) }, 500);
    }
  }

  if (route === "login-logout" && req.method === "POST") {
    const api = loginApi();
    if (!api) return json({ error: "this service-tunnels library has no CLI login support (upgrade required)" }, 501);
    try {
      const body = (await req.json().catch(() => ({}))) as { target?: unknown };
      if (!present(api, body.target)) return json({ error: `unknown login target: ${String(body.target ?? "")}` }, 400);
      const r = await api.logout(body.target);
      const status = await api.status(body.target);
      return json({ ...r, status });
    } catch (err) {
      return json({ error: String((err as Error)?.message ?? err) }, 500);
    }
  }

  if (route === "login-events" && req.method === "GET") {
    const api = loginApi();
    if (!api) return json({ error: "this service-tunnels library has no CLI login support (upgrade required)" }, 501);
    const target = ctx.searchParams.get("target");
    if (!present(api, target)) return json({ error: `unknown login target: ${String(target ?? "")}` }, 400);
    if (activeSse >= MAX_SSE) return json({ error: "too many login streams — reuse an existing connection" }, 503);
    const encoder = new TextEncoder();
    let cleanup: (() => void) | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        activeSse += 1;
        const enqueue = (chunk: string) => {
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            /* stream already closed */
          }
        };
        const send = (ev: { type: string; target: string; state: CliLoginState }) => {
          enqueue(`data: ${JSON.stringify(ev)}\n\n`);
        };
        send({ type: "state", target, state: api.state(target) });
        const unsub = api.subscribe((ev) => {
          if (ev.target === target) send(ev);
        });
        const hb = setInterval(() => enqueue(": hb\n\n"), 20_000);
        hb.unref?.();
        let closed = false;
        cleanup = () => {
          if (closed) return;
          closed = true;
          clearInterval(hb);
          try {
            unsub();
          } catch {
            /* ignore */
          }
          activeSse = Math.max(0, activeSse - 1);
        };
        req.signal.addEventListener(
          "abort",
          () => {
            cleanup?.();
            try {
              controller.close();
            } catch {
              /* already closed */
            }
          },
          { once: true },
        );
      },
      cancel() {
        cleanup?.();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream", "cache-control": "no-store", "connection": "keep-alive" },
    });
  }

  return null;
}
