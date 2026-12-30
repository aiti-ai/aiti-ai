"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { isLocale, loadLocale, localeOptions, resolveBrowserLocale } from "@/lib/i18n/locales.ts";
import { enLocale } from "@/lib/i18n/messages/en.ts";
import { translateMessage } from "@/lib/i18n/format.ts";
import type { Locale, LocaleOption, LocalePlugin, Translate, TranslationParams } from "@/lib/i18n/types.ts";

const LOCALE_STORAGE_KEY = "pi-locale";
const LOCALE_COOKIE_KEY = "pi-locale";
/** How long `waitForLocale` holds the page back for its pack before it shows in English. */
const LOCALE_WAIT_MS = 3_000;

/** Initial locale the server can pass in (from cookie / Accept-Language probing). */
const globalWithLocale = globalThis as typeof globalThis & { __PI_LOCALE__?: Locale };

interface I18nContextValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: Translate;
  supportedLocales: readonly LocaleOption[];
}

const I18nContext = createContext<I18nContextValue | null>(null);
/** Exported for ExtSlots (sidebarProjects takeover): the extensions' host-shim lazy context resolves to this real context. */
export { I18nContext };

function readInitialLocale(): Locale {
  try {
    const stored = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    if (isLocale(stored)) return stored;
  } catch {
    // Fall back to the browser language in private mode or when storage is unavailable.
  }
  return resolveBrowserLocale(window.navigator.languages.length ? window.navigator.languages : [window.navigator.language]);
}

// The reader's pack is asked for with the page's scripts, not once the page has hydrated:
// `showLocale()` takes the same load, or asks again after a failed one.
if (typeof window !== "undefined") {
  const initial = readInitialLocale();
  if (initial !== "en") loadLocale(initial).catch(() => {});
}

/**
 * Provides the Pi Web UI locale state and translation capability.
 *
 * The page comes with English; another language's pack is fetched when it is the reader's. The
 * locale changes together with its messages, so no text is ever half translated.
 * @param props.children React children
 * @param props.initialLocale Locale probed server-side (cookie / Accept-Language); the client
 *   prefers the value the inline script stamped from localStorage.
 * @param props.waitForLocale Render nothing until the reader's language is there, instead of
 *   English first. For a page the server sends empty anyway.
 * @returns A React node carrying the locale context
 */
export function I18nProvider({
  children,
  initialLocale = "en",
  waitForLocale = false,
}: {
  children: React.ReactNode;
  initialLocale?: Locale;
  waitForLocale?: boolean;
}) {
  const [pack, setPack] = useState<LocalePlugin>(enLocale);
  const [ready, setReady] = useState(!waitForLocale);
  // The language asked for last: a slower pack that arrives after another choice is dropped.
  const wantedRef = useRef<Locale>(initialLocale);

  const showLocale = useCallback(async (next: Locale) => {
    wantedRef.current = next;
    try {
      const loaded = await loadLocale(next);
      if (wantedRef.current !== next) return;
      setPack(loaded);
      document.documentElement.lang = next;
    } catch {
      // The chunk could not be fetched (offline, or a server updated since): the text stays as it is.
    }
  }, []);

  // After hydration: the inline script's probe (it already saw localStorage) is the client
  // truth; sync <html lang> and localStorage, then fetch that language's pack. `waitForLocale`
  // holds the page back at most LOCALE_WAIT_MS so a page never flashes English before it.
  useEffect(() => {
    const stamped = globalWithLocale.__PI_LOCALE__;
    const next = isLocale(stamped) ? stamped : readInitialLocale();
    document.documentElement.lang = next;
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, next);
    } catch {
      // A storage failure does not affect the in-page locale switch.
    }
    if (next === "en") {
      setReady(true);
      return;
    }
    if (!waitForLocale) {
      void showLocale(next);
      return;
    }
    const timer = setTimeout(() => setReady(true), LOCALE_WAIT_MS);
    void showLocale(next).then(() => {
      clearTimeout(timer);
      setReady(true);
    });
    return () => clearTimeout(timer);
  }, [waitForLocale, showLocale]);

  const setLocale = useCallback((next: Locale) => {
    if (!isLocale(next)) return;
    void showLocale(next);
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, next);
    } catch {
      // A storage failure does not affect the in-page locale switch.
    }
    // Sync the cookie so the next SSR directly lands on the right language.
    try {
      document.cookie = `${LOCALE_COOKIE_KEY}=${next};path=/;max-age=31536000;SameSite=Lax`;
    } catch {
      // A cookie write failure does not affect the current page.
    }
    // Broadcast to extension clients (ExtSlots listens → registered UI re-renders with t() switching to the new message table).
    window.dispatchEvent(new CustomEvent("pi-web:locale-changed", { detail: { locale: next } }));
  }, [showLocale]);

  const locale = pack.id as Locale;
  const value = useMemo<I18nContextValue>(() => {
    const messages: Record<string, Record<string, string>> = { en: enLocale.messages, [locale]: pack.messages };
    return {
      locale,
      setLocale,
      t: (key, params?: TranslationParams) => translateMessage(locale, key, messages, params),
      supportedLocales: localeOptions,
    };
  }, [locale, pack, setLocale]);

  return <I18nContext.Provider value={value}>{ready ? children : null}</I18nContext.Provider>;
}

/**
 * Access the i18n capability within the current component tree.
 * @returns The current locale, the translate function, the locale switch function, and the supported locale list
 * @throws When the component is not inside I18nProvider
 */
export function useI18n(): I18nContextValue {
  const context = useContext(I18nContext);
  if (!context) throw new Error("useI18n must be used inside I18nProvider");
  return context;
}
