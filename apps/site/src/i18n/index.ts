// Locale plumbing. The default locale has no prefix (/sellers), others are prefixed (/tr/sellers).
// Adding a locale: add it to `locales`, write its name in `labels`, create the `<locale>.ts` dictionary with the `Dict` type (a missing key
// is a compile error), put docs under `content/docs/<locale>/` (a missing doc is shown in English).

import { en, type Dict } from "./en.ts";
import { tr } from "./tr.ts";
import { de } from "./de.ts";
import { es } from "./es.ts";
import { ja } from "./ja.ts";
import { ko } from "./ko.ts";
import { ru } from "./ru.ts";
import { zh } from "./zh.ts";

export const locales = ["en", "tr", "de", "es", "ru", "ja", "ko", "zh"] as const;
export type Locale = (typeof locales)[number];
export const defaultLocale: Locale = "en";

/** Names shown in the language picker (each in its own language). */
export const labels: Record<Locale, string> = { en: "English", tr: "Türkçe", de: "Deutsch", es: "Español", ru: "Русский", ja: "日本語", ko: "한국어", zh: "简体中文" };

/** BCP 47 tag for `<html lang>`, hreflang and number formatting (zh is Simplified Chinese). */
export const langTag: Record<Locale, string> = { en: "en", tr: "tr", de: "de", es: "es", ru: "ru", ja: "ja", ko: "ko", zh: "zh-Hans" };

const dicts: Record<Locale, Dict> = { en, tr, de, es, ru, ja, ko, zh };

export function t(locale: Locale): Dict {
  return dicts[locale];
}

export function isLocale(v: unknown): v is Locale {
  return typeof v === "string" && (locales as readonly string[]).includes(v);
}

/** Locale from the route parameter: an unprefixed route is the default locale. */
export function localeOf(param: string | undefined): Locale {
  return isLocale(param) ? param : defaultLocale;
}

/** `[...locale]` values for getStaticPaths (default locale = undefined → no prefix). */
export function localeParams() {
  return locales.map((l) => ({ params: { locale: l === defaultLocale ? undefined : l } }));
}

/** In-site path for a locale: path("tr", "/sellers") → "/tr/sellers". */
export function path(locale: Locale, p = "/"): string {
  const clean = p.startsWith("/") ? p : `/${p}`;
  if (locale === defaultLocale) return clean;
  return clean === "/" ? `/${locale}/` : `/${locale}${clean}`;
}

/** The current path in another locale (for the language picker and hreflang). */
export function switchPath(pathname: string, target: Locale): string {
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length && isLocale(parts[0])) parts.shift();
  return path(target, `/${parts.join("/")}`);
}

/**
 * Absolute URL of a page in the form the static host serves it (build format "directory" → a trailing slash). Canonical,
 * hreflang, sitemap and structured data URLs must all be this exact form, or search engines see two addresses per page.
 */
export function pageUrl(p: string, site: URL): string {
  const u = new URL(p, site);
  if (!u.pathname.endsWith("/") && !/\.[a-z0-9]+$/i.test(u.pathname)) u.pathname += "/";
  return u.href;
}
