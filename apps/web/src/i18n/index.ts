// Panel language plumbing. English is the default; the choice is kept in localStorage (and a cookie, see below).
// `useT()` returns the dictionary for the current language and re-renders the component when it changes;
// non-React code (formatters, error messages) uses `dict()` / `locale()`.
// Adding a language: write `<lang>.ts` with the `Dict` type (a missing key is a compile error, its own name in
// `common.langName`) and add it to `dicts`; the picker, the cookie and the browser-language match follow from that list.

import { useSyncExternalStore } from "react";
import { en, type Dict } from "./en.ts";
import { tr } from "./tr.ts";
import { de } from "./de.ts";
import { es } from "./es.ts";
import { ru } from "./ru.ts";
import { ja } from "./ja.ts";
import { ko } from "./ko.ts";
import { zh } from "./zh.ts";

const dicts = { en, tr, de, es, ru, ja, ko, zh } satisfies Record<string, Dict>;
export type Lang = keyof typeof dicts;
export type { Dict };
/** Languages in the picker, each named in its own language. */
export const LANGS: { id: Lang; label: string }[] = (Object.keys(dicts) as Lang[]).map((id) => ({ id, label: dicts[id].common.langName }));

const KEY = "allotr.lang";
// The choice is also written to the `allotr_lang` cookie so the server-rendered sign-in/consent pages (same origin) match.
const COOKIE = "allotr_lang";
const isLang = (v: unknown): v is Lang => typeof v === "string" && Object.hasOwn(dicts, v);
/** The browser's preferred languages, in order, matched by their primary tag ("tr-TR" → "tr"). */
function fromBrowser(): Lang | undefined {
  const prefs = typeof navigator !== "undefined" ? (navigator.languages?.length ? navigator.languages : [navigator.language]) : [];
  for (const p of prefs) {
    const tag = (p ?? "").toLowerCase().split("-")[0];
    if (isLang(tag)) return tag;
  }
  return undefined;
}
function initial(): Lang {
  try {
    const saved = localStorage.getItem(KEY);
    if (isLang(saved)) return saved;
  } catch { /* browser storage off: fall back to the cookie */ }
  const cookie = typeof document !== "undefined" ? new RegExp(`(?:^|;\\s*)${COOKIE}=([a-z-]+)`).exec(document.cookie)?.[1] : undefined;
  if (isLang(cookie)) return cookie;
  return fromBrowser() ?? "en";
}
const writeCookie = (lang: Lang) => {
  try {
    document.cookie = `${COOKIE}=${lang}; path=/; max-age=${365 * 86400}; samesite=lax${location.protocol === "https:" ? "; secure" : ""}`;
  } catch { /* cookies off: only localStorage */ }
};

let current: Lang = initial();
const listeners = new Set<() => void>();
/** BCP 47 tag for the `lang` attribute (Chinese is the simplified script). */
const htmlLang = (lang: Lang): string => (lang === "zh" ? "zh-Hans" : lang);
if (typeof document !== "undefined") document.documentElement.lang = htmlLang(current);

export function setLang(lang: Lang) {
  if (lang === current) return;
  current = lang;
  try {
    localStorage.setItem(KEY, lang);
  } catch { /* browser storage off: the choice lasts until reload */ }
  document.documentElement.lang = htmlLang(lang);
  writeCookie(lang);
  for (const f of listeners) f();
}

const subscribe = (f: () => void) => (listeners.add(f), () => listeners.delete(f));
const snapshot = () => current;

/** Current language; the component re-renders when it changes. */
export const useLang = (): Lang => useSyncExternalStore(subscribe, snapshot);
/** Dictionary of the current language. */
export const useT = (): Dict => dicts[useLang()];
/** Dictionary outside React (read at call time). */
export const dict = (): Dict => dicts[current];
/** Locale for dates and numbers. */
export const locale = (): string => current;
