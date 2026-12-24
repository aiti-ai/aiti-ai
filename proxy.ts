import { NextResponse, type NextRequest } from "next/server";
import {
  getAuthRetryAfterMs,
  recordAuthFailure,
  retryAfterSeconds,
} from "@/lib/auth-throttle";
import {
  isApiRequestAllowed,
  isApiRequestHostAllowed,
  isHtmlPreviewRequest,
} from "@/lib/request-security";
import { pageFramingHeaders, originMayFrame, registerFrameAncestor } from "@/lib/frame-ancestors";
import { SIGNED_OUT_CODE } from "@/lib/login-destination";
import { externalOrigin } from "@/lib/request-origin";

// The service-tunnels middleware hook registers the origin of every vhost it serves through this
// global. instrumentation normally installs the persisting version at boot; a middleware hot reload
// (dev) can run before that module is reloaded, so make sure a registrar exists here too — it shares
// the same globalThis set, and the register-only fallback is enough for the running process.
{
  const g = globalThis as Record<string, unknown>;
  if (typeof g.__piWebAllowFrameAncestor !== "function") {
    g.__piWebAllowFrameAncestor = (source: string, ttlMs?: number | null) => registerFrameAncestor(source, ttlMs ?? null);
  }
}

/** The only path any origin may frame (proxy.ts relaxes frame-ancestors for it). */
const FRAME_CHECK_PATH = "/frame-check";

/** Trailing-slash-insensitive page key. `skipTrailingSlashRedirect` means Next never normalizes
 *  `/frame-check/` for us, and an exact comparison missed it: the guide page then fell through to
 *  the unauthorised-frame branch, which redirected to itself with a longer `redirect` param on every
 *  hop — an endless loop whose Location header eventually made nginx answer 502. */
function pageKey(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

/** Longest `redirect` param the guide echoes back (a malformed or looping caller must not grow it). */
const MAX_REDIRECT_PARAM = 2048;
import {
  isValidWebSessionToken,
  isValidBasicAuthorization,
  isWebPasswordEnabled,
  PI_WEB_SESSION_COOKIE,
} from "@/lib/web-auth";

function tooManyAttempts(retryAfterMs: number): NextResponse {
  return new NextResponse("Too many failed attempts", {
    status: 429,
    headers: {
      "Cache-Control": "no-store",
      "Retry-After": String(retryAfterSeconds(retryAfterMs)),
    },
  });
}

/**
 * A request Pi Web's own page made: a fetch, its event streams, an image. A
 * Basic challenge there makes the browser ask for a username over the page,
 * which goes to the login page itself instead. Fetch Metadata is not sent to a
 * plain-http LAN address, the usual way a password is used, but the page's
 * requests name it as their Referer by default. `curl -u`, `wget --user` and
 * an /api URL opened directly send neither, and keep the challenge.
 */
function isOwnPageRequest(request: NextRequest): boolean {
  const destination = request.headers.get("sec-fetch-dest");
  if (destination && destination !== "document") return true;
  const referer = request.headers.get("referer");
  const host = request.headers.get("host");
  if (!referer || !host) return false;
  try {
    const from = new URL(referer);
    return from.host === new URL(`${from.protocol}//${host}`).host;
  } catch {
    return false;
  }
}

function isApiPath(pathname: string): boolean {
  return pathname === "/api" || pathname.startsWith("/api/");
}

/**
 * pi-web security gate (service tunnels have been extracted into an extension).
 *
 * pi-web's own traffic passes the DNS-rebinding / password gate. Service
 * virtual hosts (`<port>[-<label>].<domain>`) and the allowlocal direct-access
 * gate are handled by the service-tunnels EXTENSION's middleware hook (called
 * below, before the core gates): its vhost/proxy/auth decisions run in-process
 * against the library instance shared on globalThis (created by the extension
 * at startup). Unhandled requests fall through to the core gates here.
 */

// Extension middleware hooks (registry lives on globalThis, created by the
// app server in instrumentation — the middleware bundle never imports
// extension code). Extensions own their host/path namespaces; unhandled
// requests fall through to the core gates. A throwing hook is fail-closed.

// UI-locale passthrough: the browser syncs its i18n choice into the `pi-locale` cookie
// (hooks/useI18n). Stash the latest value server-side (below, per request) so spawned agent
// processes can follow the language the operator actually looks at — the generic PI_WEB_LOCALE
// spawn env (read by e.g. pi-subagents' dialog strings). Last browser wins: fine for the
// single-operator instances pi-web targets, and a stale value only costs spawn-time language.
const UI_LOCALE_COOKIE = "pi-locale";

export function readUiLocale(): string {
  const g = globalThis as Record<string, unknown>;
  return typeof g.__piWebUiLocale === "string" ? g.__piWebUiLocale : "";
}

export async function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;

  const uiLocale = request.cookies.get(UI_LOCALE_COOKIE)?.value;
  if (uiLocale) {
    (globalThis as Record<string, unknown>).__piWebUiLocale = uiLocale;
    // Mirror onto the server env: the in-process pi runtime reads process.env directly (there is
    // no spawned child to inherit a stash), and pi-side i18n resolves at dialog time so a
    // mid-session language switch lands on the next dialog.
    process.env.PI_WEB_LOCALE = uiLocale;
  }

  // Embedder self-service redirect: `<piWeb>/?allow=<origin>` — the link the launcher offers when
  // its AI window cannot load because frame-ancestors refuses the embedding page. Bounce it to the
  // allow endpoint in the TOP window (a framed page cannot navigate here on its own, so opening the
  // link is the user's confirmation). See lib/frame-ancestors.ts + the allow route.
  const allowOrigin = request.nextUrl.searchParams.get("allow");
  if (allowOrigin && !isApiPath(pathname)) {
    const target = request.nextUrl.clone();
    target.pathname = "/allow";
    target.search = `?origin=${encodeURIComponent(allowOrigin)}`;
    target.hash = "";
    const response = NextResponse.redirect(target);
    for (const [key, value] of pageFramingHeaders()) response.headers.set(key, value);
    return response;
  }

  // /frame-check is the ONLY page any origin may frame: it explains that the embedding page is not
  // allowed and offers the one-click confirmation link. Everything else keeps the strict policy.
  if (pageKey(pathname) === FRAME_CHECK_PATH) {
    const response = await routeRequest(request);
    response.headers.set("Content-Security-Policy", "frame-ancestors *");
    response.headers.delete("X-Frame-Options");
    return response;
  }

  // Unauthorised frame: answer with the guidance page instead of the real page, so the user sees an
  // explanation and the allow link rather than Chrome's blank frame-ancestors refusal. We do not
  // widen the policy — the real page is simply not sent to a page that may not embed Pi Web.
  //
  // A framed navigation is normally flagged by Sec-Fetch-Dest, but Pi Web's service worker
  // re-issues navigations itself and the browser drops every Sec-Fetch-* header on that request;
  // sw.js then marks the frame with x-pi-web-frame-destination. Both mean "a page is framing
  // this navigation" (a forged header only gets the guide, never the page).
  const framedNavigation = request.headers.get("sec-fetch-dest") === "iframe"
    || request.headers.get("x-pi-web-frame-destination") === "iframe";
  if (!isApiPath(pathname) && framedNavigation) {
    let embedder = "";
    try {
      const referer = request.headers.get("referer");
      embedder = referer ? new URL(referer).origin : "";
    } catch { /* opaque/invalid referer → treated as unknown, falls through to the CSP gate */ }
    const selfOrigin = externalOrigin(request.headers, request.nextUrl.origin);
    if (embedder && embedder !== selfOrigin && !originMayFrame(embedder)) {
      // The guide navigates back here once the embedder is allowed. The path is the app-relative one
      // (nextUrl.pathname already has the basePath stripped), so the guide stays inside its own
      // sub-path deployment, and a looping or oversized value is dropped instead of echoed.
      const appPath = pathname + request.nextUrl.search;
      const back = appPath.length <= MAX_REDIRECT_PARAM && pageKey(pathname) !== FRAME_CHECK_PATH
        ? appPath
        : "/";
      const target = request.nextUrl.clone();
      target.pathname = FRAME_CHECK_PATH;
      target.search = `?redirect=${encodeURIComponent(back)}&from=${encodeURIComponent(embedder)}`;
      target.hash = "";
      const response = NextResponse.redirect(target);
      // The redirect itself is a frame navigation: name the parent so it is not blocked midway.
      response.headers.set("Content-Security-Policy", "frame-ancestors *");
      return response;
    }
  }

  const response = await routeRequest(request);
  // Every page answer, the redirects and refusals included, says who may
  // frame it; see lib/frame-ancestors.ts. API answers are not pages.
  if (!isApiPath(pathname)) {
    for (const [key, value] of pageFramingHeaders()) response.headers.set(key, value);
  }
  return response;
}

async function routeRequest(request: NextRequest): Promise<Response> {
  // Extension middleware hooks: extensions (service-tunnels service vhosts +
  // allowlocal gate, aiti-ui-env VNC/RDP-on-web rewrites, …) own their
  // host/path namespaces. Run before the core security gates below; unhandled
  // requests fall through. A throwing hook is fail-closed.
  // NOTE: restored after the 2026-10-10 v0.11.0 merge (888e29d0) dropped this
  // aiti-fork hook — without it extension middleware (VNC/RDP-on-web proxy,
  // tunnel vhosts) silently no-ops and their paths 404.
  const extRegistry = globalThis.__piWebExt;
  if (extRegistry) {
    try {
      const extRes = await extRegistry.middleware(request);
      if (extRes.handled) return extRes.response;
    } catch (err) {
      console.error("[pi-web] extension middleware failed:", err);
      return new NextResponse("extension middleware error", {
        status: 403,
        headers: { "cache-control": "no-store" },
      });
    }
  }

  // The HTML preview's page and files: its token, not the origin or the
  // cookie, authorizes them. The Host check still guards against rebinding.
  if (isHtmlPreviewRequest(request)) {
    return isApiRequestHostAllowed(request)
      ? NextResponse.next()
      : NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }

  const isApiRequest = isApiPath(request.nextUrl.pathname);

  // Public, side-effect-free surface for the embed guide: the page any origin may frame and the
  // boolean status it polls. Neither carries data, and both must work WITHOUT a session — a
  // cross-site iframe may not carry the session cookie, and showing a login form inside the guide
  // would hide the explanation the user needs. Everything else (including /allow and the allow
  // POST) keeps the normal authentication gate.
  if (pageKey(request.nextUrl.pathname) === FRAME_CHECK_PATH || request.nextUrl.pathname === "/api/frame-ancestors/status") {
    return NextResponse.next();
  }
  // Extension static assets (/api/extensions/<id>/<file>.<js|html|...>): script/img tags
  // load them no-cors; with no Origin (or Origin: null) the default gate would 403 —
  // static assets are public build artifacts (no sensitive data), so allow them;
  // extension APIs (claim/sse/mcp etc., data-bearing) keep the gate (allowed via the
  // API_ALLOW_ORIGINS config + secret credentials).
  // Public APIs declared by extensions (publicApi, such as the suffix-less
  // meter-version endpoint exposed by the service-tunnels extension) are allowed too.
  const extApiMatch = isApiRequest
    ? request.nextUrl.pathname.match(/^\/api\/extensions\/([^/]+)\/(.+)$/)
    : null;
  const isPublicApi = !!(extApiMatch
    && typeof (globalThis as unknown as { __piWebExtIsPublicApi?: (extId: string, apiPath: string) => boolean }).__piWebExtIsPublicApi === "function"
    && (globalThis as unknown as { __piWebExtIsPublicApi: (extId: string, apiPath: string) => boolean }).__piWebExtIsPublicApi(extApiMatch[1], extApiMatch[2]));
  const isStaticAsset = isApiRequest
    && (/^\/api\/extensions\/[^/]+\/[^/]+\.(js|mjs|html|css|json|map)$/.test(request.nextUrl.pathname)
      || isPublicApi);
  const isTrustedRequest = isApiRequest
    ? (isStaticAsset || isApiRequestAllowed(request))
    : isApiRequestHostAllowed(request);

  if (!isTrustedRequest) {
    if (!isApiRequest) {
      return new NextResponse("Untrusted request", { status: 403 });
    }
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }

  // basePath awareness: middleware's nextUrl.pathname already has the basePath stripped
  // (e.g. under a /dev deployment pathname=/login, basePath=/dev), so redirect targets
  // must manually re-add the prefix — otherwise subpath deployments would 404.
  const base = request.nextUrl.basePath || "";
  const password = process.env.PI_WEB_PASSWORD;
  if (!isWebPasswordEnabled(password)) {
    if (request.nextUrl.pathname === "/login") {
      return NextResponse.redirect(new URL(`${base}/`, request.url));
    }
    return NextResponse.next();
  }

  let authenticated = isValidWebSessionToken(request.cookies.get(PI_WEB_SESSION_COOKIE)?.value, password);
  const authorization = isApiRequest ? request.headers.get("authorization") : null;
  if (!authenticated && authorization && /^Basic\s/i.test(authorization)) {
    // Every Basic header is a password guess, so it shares the login form's
    // throttle; otherwise any API path (or GET /api/web-auth) answers guesses
    // at full speed. While blocked even the right password is refused, or the
    // answer would leak. A success does not reset the counter: Basic clients
    // authenticate on every request, and each reset would hand an interleaved
    // guesser a fresh short block.
    const retryAfterMs = getAuthRetryAfterMs();
    if (retryAfterMs > 0) return tooManyAttempts(retryAfterMs);
    authenticated = isValidBasicAuthorization(authorization, password);
    if (!authenticated) recordAuthFailure();
  }
  if (request.nextUrl.pathname === "/login") {
    return authenticated
      ? NextResponse.redirect(new URL(`${base}/`, request.url))
      : NextResponse.next();
  }
  if (request.nextUrl.pathname === "/api/web-auth") return NextResponse.next();

  if (!authenticated) {
    if (!isApiRequest) {
      const loginUrl = new URL(`${base}/login`, request.url);
      if (request.nextUrl.search) {
        loginUrl.searchParams.set("next", `${request.nextUrl.pathname}${request.nextUrl.search}`);
      }
      return NextResponse.redirect(loginUrl);
    }
    // The code tells the page that Pi Web itself, not a proxy in front of
    // it, refused: the request reached no route, and the page signs in again.
    return NextResponse.json({ error: "Authentication required", code: SIGNED_OUT_CODE }, {
      status: 401,
      headers: {
        "Cache-Control": "no-store",
        ...(isOwnPageRequest(request) ? {} : { "WWW-Authenticate": 'Basic realm="Pi Web", charset="UTF-8"' }),
      },
    });
  }

  return NextResponse.next();
}

// No matcher: the proxy must see every request so extension middleware hooks
// (service vhosts, tunnel-domain mapping) are intercepted before the gates.
// Non-matching hosts return NextResponse.next() immediately from the ext hook
// chain, so pi-web's own traffic is unaffected apart from the security gate.
