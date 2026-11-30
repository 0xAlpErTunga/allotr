// Dil altyapısı. Varsayılan dil öneksiz (/sellers), diğerleri önekli (/tr/sellers).
// Yeni dil eklemek: `locales`'a ekle, `labels`'a adını yaz, `<dil>.ts` sözlüğünü `Dict` tipiyle oluştur (eksik anahtar
// derleme hatası verir), `content/docs/<dil>/` altına belgeleri koy (olmayan belge İngilizcesiyle gösterilir).

import { en, type Dict } from "./en.ts";
import { tr } from "./tr.ts";

export const locales = ["en", "tr"] as const;
export type Locale = (typeof locales)[number];
export const defaultLocale: Locale = "en";

/** Dil seçicide görünen adlar (her dil kendi dilinde). */
export const labels: Record<Locale, string> = { en: "English", tr: "Türkçe" };

const dicts: Record<Locale, Dict> = { en, tr };

export function t(locale: Locale): Dict {
  return dicts[locale];
}

export function isLocale(v: unknown): v is Locale {
  return typeof v === "string" && (locales as readonly string[]).includes(v);
}

/** Rota parametresinden dil: öneksiz rota varsayılan dildir. */
export function localeOf(param: string | undefined): Locale {
  return isLocale(param) ? param : defaultLocale;
}

/** getStaticPaths için `[...locale]` değerleri (varsayılan dil = undefined → öneksiz). */
export function localeParams() {
  return locales.map((l) => ({ params: { locale: l === defaultLocale ? undefined : l } }));
}

/** Dile göre site içi adres: path("tr", "/sellers") → "/tr/sellers". */
export function path(locale: Locale, p = "/"): string {
  const clean = p.startsWith("/") ? p : `/${p}`;
  if (locale === defaultLocale) return clean;
  return clean === "/" ? `/${locale}/` : `/${locale}${clean}`;
}

/** Şu anki adresin başka dildeki karşılığı (dil seçici ve hreflang için). */
export function switchPath(pathname: string, target: Locale): string {
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length && isLocale(parts[0])) parts.shift();
  return path(target, `/${parts.join("/")}`);
}
