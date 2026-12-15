import type { Metadata, Viewport } from "next";
import { ConnGuard } from "@/components/ConnGuard";
import { NetworkStatusMonitor } from "@/components/NetworkStatusMonitor";
import { BootReconcileGate } from "@/components/BootReconcileGate";
import { PwaRegistration } from "@/components/PwaRegistration";
import { withBasePath } from "@/lib/base-path";
import { THEME_INIT_SCRIPT } from "@/lib/theme";
import "katex/dist/katex.min.css";
import "./globals.css";
import "./settings.css";
import "./sidebar.css";
import "./sidebar-menu.css";
import "./debug-panel.css";
import "./system-panels.css";
import "./session-info.css";

// No webfont here on purpose: next/font/google fetches from Google Fonts at build time,
// which a CN network cannot reach, so --font-mono (app/globals.css) is a system stack.
// A size-adjusted webfont shim is what made Windows columns drift: text came from one
// face and box drawing from another at 109% of it.

export const metadata: Metadata = {
  title: "Pi Web",
  description: "Pi Web interface for the pi coding agent",
  applicationName: "Pi Web",
  manifest: withBasePath("/manifest.webmanifest"),
  icons: {
    icon: [
      {
        url: withBasePath("/icons/icon-192.png"),
        sizes: "192x192",
        type: "image/png",
      },
    ],
    apple: [
      {
        url: withBasePath("/icons/apple-touch-icon.png"),
        sizes: "180x180",
        type: "image/png",
      },
    ],
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: "Pi Web",
  },
  formatDetection: {
    telephone: false,
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  interactiveWidget: "resizes-content",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#1f1f1f" },
  ],
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" translate="no" className="notranslate" suppressHydrationWarning>
      <head>
        <link rel="manifest" href={withBasePath("/manifest.webmanifest")} crossOrigin="use-credentials" />
        <meta name="google" content="notranslate" />
        <script
          dangerouslySetInnerHTML={{
            __html: THEME_INIT_SCRIPT,
          }}
        />
        <script
          dangerouslySetInnerHTML={{
            // Probe the UI language synchronously before React hydrates and write
            // window.__PI_LOCALE__ for I18nProvider's lazy init; also set a cookie
            // so the next SSR hit matches, and persist to localStorage so extension
            // clients (manifest i18n tables, dock labels) resolve the same locale on
            // the very first load instead of falling back to en.
            // Note: the try block must wrap the assignment below and must not close
            // early (otherwise the catch is orphaned → the whole inline script fails to parse).
            __html: `(function(){try{var l=localStorage.getItem("pi-locale");if(l!=="en"&&l!=="zh-CN"&&l!=="zh-TW"){var langs=navigator.languages&&navigator.languages.length?navigator.languages:[navigator.language];for(var i=0;i<langs.length;i++){var n=langs[i].toLowerCase();if(n.startsWith("zh-hant")||n==="zh-tw"||n.startsWith("zh-tw-")||n==="zh-hk"||n.startsWith("zh-hk-")||n==="zh-mo"||n.startsWith("zh-mo-")){l="zh-TW";break}if(n==="zh"||n.startsWith("zh-")){l="zh-CN";break}if(n==="en"||n.startsWith("en-")){l="en";break}}if(!l)l="en"}window.__PI_LOCALE__=l;document.documentElement.lang=l;document.cookie="pi-locale="+l+";path=/;max-age=31536000;SameSite=Lax";try{localStorage.setItem("pi-locale",l)}catch(e2){}}catch(e){window.__PI_LOCALE__="en"}})();`,
          }}
        />
        <script
          dangerouslySetInnerHTML={{
            // Globally silence benign "ResizeObserver loop" errors (layout churns
            // repeatedly within one frame, notifications arrive late, and the browser
            // dispatches them as uncaught errors; the page has many ResizeObservers, so
            // this happens occasionally during streaming output / window dragging — not
            // a functional bug).
            // Must be inlined in the head: Next app-globals registers its own window
            // error listener at startup without checking defaultPrevented; only a
            // listener registered earlier that calls stopImmediatePropagation can stop
            // the dev overlay popup.
            __html: `(function(){window.addEventListener("error",function(e){try{var m=e.message||"";if(m.indexOf("ResizeObserver loop")===0){e.stopImmediatePropagation();e.preventDefault()}}catch(err){}})})();`,
          }}
        />
      </head>
      <body translate="no" className="notranslate" suppressHydrationWarning>
        {children}
        <ConnGuard />
        <NetworkStatusMonitor />
        <BootReconcileGate />
        <PwaRegistration />
        {/* crash-rescue scenario ③ (compile-time errors): dev overlay Build Error → guide the
            user to /rescue.html (a public/ static page outside the compile graph, still
            reachable when the module graph is broken). Only listens on the dev overlay
            (<nextjs-portal>); prod is naturally inert. On a fresh load the 500 error page
            does not include this layout, so the nginx /dev location sub_filter injects the
            same script as a fallback. */}
        <script src={withBasePath("/rescue-hook.js")} async />
      </body>
    </html>
  );
}
