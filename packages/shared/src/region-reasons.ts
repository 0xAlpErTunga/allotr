// Why Allotr isn't available in a country (the list: apps/mcp/src/regions.ts), one sentence per reason for the people it stops:
// in the panel, on its sign-in screen and on the page that connects an AI tool.
//
// The sentences have to be true for every country with that reason, so they say no more than the countries have in common:
//   payments  owning crypto may be fine, paying with it (or offering that as a service) isn't
//   ban       at least every service that handles crypto is banned; in some of them owning it is too
//   sanctions the whole country is under sanctions, and Circle's USDC terms (section 3) exclude it

export type BlockReason = "sanctions" | "ban" | "payments";
type Lang = "en" | "tr" | "de" | "es" | "ru" | "ja" | "ko" | "zh";

export const REGION_REASONS: Readonly<Record<Lang, Readonly<Record<BlockReason, string>>>> = {
  en: {
    payments: "The reason: this country's rules don't allow paying with crypto assets, and payments on Allotr are made in USDC.",
    ban: "The reason: services that work with crypto assets are banned in this country, and payments on Allotr are made in USDC.",
    sanctions: "The reason: this country is under broad sanctions, and the terms of USDC, which Allotr pays with, don't allow using it there.",
  },
  tr: {
    payments: "Sebebi: Bu ülkenin kuralları kripto varlıklarla ödeme yapılmasına izin vermiyor, Allotr'da ise ödemeler USDC ile yapılıyor.",
    ban: "Sebebi: Bu ülkede kripto varlıklarla çalışan hizmetler yasak, Allotr'da ise ödemeler USDC ile yapılıyor.",
    sanctions: "Sebebi: Bu ülkeye geniş kapsamlı yaptırımlar uygulanıyor ve Allotr'ın ödemelerde kullandığı USDC'nin koşulları orada kullanılmasına izin vermiyor.",
  },
  de: {
    payments: "Der Grund: Die Regeln dieses Landes erlauben keine Zahlungen mit Kryptowerten, und bei Allotr wird mit USDC gezahlt.",
    ban: "Der Grund: Dienste, die mit Kryptowerten arbeiten, sind in diesem Land verboten, und bei Allotr wird mit USDC gezahlt.",
    sanctions: "Der Grund: Gegen dieses Land gelten umfassende Sanktionen, und die Bedingungen von USDC, mit dem bei Allotr gezahlt wird, erlauben die Nutzung dort nicht.",
  },
  es: {
    payments: "El motivo: las normas de este país no permiten pagar con criptoactivos, y en Allotr se paga con USDC.",
    ban: "El motivo: en este país están prohibidos los servicios que trabajan con criptoactivos, y en Allotr se paga con USDC.",
    sanctions: "El motivo: este país está sujeto a sanciones amplias, y las condiciones de USDC, con el que se paga en Allotr, no permiten usarlo allí.",
  },
  ru: {
    payments: "Причина: правила этой страны не разрешают платить криптоактивами, а в Allotr платят в USDC.",
    ban: "Причина: в этой стране запрещены сервисы, которые работают с криптоактивами, а в Allotr платят в USDC.",
    sanctions: "Причина: против этой страны действуют широкие санкции, а условия USDC, которым платят в Allotr, не разрешают использовать его там.",
  },
  ja: {
    payments: "理由：この国のルールでは暗号資産での支払いが認められておらず、Allotr の支払いには USDC を使うためです。",
    ban: "理由：この国では暗号資産を扱うサービスが禁止されており、Allotr の支払いには USDC を使うためです。",
    sanctions: "理由：この国は広範な制裁の対象で、Allotr の支払いに使う USDC の利用規約でも、この国での利用が認められていないためです。",
  },
  ko: {
    payments: "이유: 이 나라의 규정은 가상자산으로 결제하는 것을 허용하지 않는데, Allotr에서는 USDC로 결제해요.",
    ban: "이유: 이 나라에서는 가상자산을 다루는 서비스가 금지되어 있는데, Allotr에서는 USDC로 결제해요.",
    sanctions: "이유: 이 나라는 광범위한 제재를 받고 있고, Allotr 결제에 쓰는 USDC의 약관도 그곳에서의 사용을 허용하지 않아요.",
  },
  zh: {
    payments: "原因：该国家或地区的规定不允许用加密资产付款，而 Allotr 上的付款使用 USDC。",
    ban: "原因：该国家或地区禁止提供加密资产相关服务，而 Allotr 上的付款使用 USDC。",
    sanctions: "原因：该国家或地区受到全面制裁，而 Allotr 付款所用的 USDC，其条款也不允许在当地使用。",
  },
};

/** The sentence for a reason that came from a server; undefined for none or one this build doesn't know. */
export const regionReason = (lang: Lang, reason: unknown): string | undefined =>
  typeof reason === "string" && Object.hasOwn(REGION_REASONS[lang], reason) ? REGION_REASONS[lang][reason as BlockReason] : undefined;

/** An error's text with the reason after it, when it's `region_blocked` and says why. */
export function withRegionReason(text: string, lang: Lang, code: string, params: { reason?: unknown } = {}): string {
  const why = code === "region_blocked" ? regionReason(lang, params.reason) : undefined;
  return why ? `${/[.。]$/.test(text) ? text : `${text}.`}${lang === "ja" || lang === "zh" ? "" : " "}${why}` : text;
}
