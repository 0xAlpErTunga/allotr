// What an admin needs to report a seller who breaks the law: who hosts the site, who sold the name, and a text to send. Nothing is sent
// from here, and the site itself is never opened: with sexual abuse of children, even looking at it to make sure can be a crime. Asked for
// are only the public registers (RDAP) of the name and of the address behind it.
//
// Where it goes (checked 2026-12-31):
//   ihbarweb.org.tr       Türkiye's hotline (BTK), a member of INHOPE, which passes reports on to the country the site is hosted in
//   report.cybertip.org   the CyberTipline of NCMEC in the United States, for sexual abuse of children; takes reports from the public
//   the host              has to act once it knows; its register entry names the address for complaints

import { resolve4 } from "node:dns/promises";
import { normalizeHost } from "@allotrxyz/shared";
import { siteOf } from "@allotrxyz/facilitator-app/billing";
import { clean, onSharedHosting } from "./market.ts";

export type Party = { name: string; email: string | null };
export type Hosting = { host: string; ip: string | null; hoster: Party | null; registrar: Party | null; registeredAt: string | null; cloudflare: boolean; errors: string[] };

type Rdap = {
  name?: unknown; events?: { eventAction?: unknown; eventDate?: unknown }[]; entities?: RdapEntity[];
};
type RdapEntity = { roles?: unknown; vcardArray?: unknown; entities?: RdapEntity[]; handle?: unknown };

const card = (e: RdapEntity, field: string): string | null => {
  const rows = Array.isArray(e.vcardArray) && Array.isArray(e.vcardArray[1]) ? (e.vcardArray[1] as unknown[]) : [];
  for (const r of rows) if (Array.isArray(r) && r[0] === field && typeof r[3] === "string" && r[3]) return clean(r[3], 120);
  return null;
};
const having = (all: RdapEntity[] | undefined, role: string, depth = 0): RdapEntity[] =>
  depth > 3 || !Array.isArray(all) ? [] : all.flatMap((e) => [...(Array.isArray(e.roles) && e.roles.includes(role) ? [e] : []), ...having(e.entities, role, depth + 1)]);
const mail = (v: string | null) => (v && /^[^\s@<>"]{1,64}@[a-z0-9.-]{3,190}$/i.test(v) ? v : null);

/** Who to write to about the network this address belongs to, or the registrar of this name. */
export function partyOf(r: Rdap, role?: "registrar"): Party | null {
  const abuse = having(r.entities, "abuse")[0];
  const who = role ? having(r.entities, role)[0] : undefined;
  const name = (who && card(who, "fn")) ?? (role ? null : typeof r.name === "string" ? clean(r.name, 80) : null) ?? (abuse && card(abuse, "fn")) ?? null;
  const email = mail(abuse ? card(abuse, "email") : null);
  return name || email ? { name: name ?? email!, email } : null;
}

export function createHostLookup(o: { fetch: typeof fetch; resolve?: (host: string) => Promise<string[]> }) {
  const resolve = o.resolve ?? resolve4;
  // rdap.org only knows which register is responsible and sends on to it; every address on the way is checked like the first
  const rdap = async (path: string): Promise<Rdap> => {
    let url = `https://rdap.org/${path}`;
    for (let i = 0; i < 5; i++) {
      const r = await o.fetch(url, { headers: { accept: "application/rdap+json" }, redirect: "manual" });
      const to = r.headers.get("location");
      if (r.status >= 300 && r.status < 400 && to) url = new URL(to, url).href;
      else if (r.ok) return (await r.json()) as Rdap;
      else throw new Error(`the register answered ${r.status}`);
    }
    throw new Error("the register sends in circles");
  };
  return async (raw: string): Promise<Hosting> => {
    const host = normalizeHost(raw), out: Hosting = { host, ip: null, hoster: null, registrar: null, registeredAt: null, cloudflare: false, errors: [] };
    const say = (what: string) => (e: unknown) => void out.errors.push(`${what}: ${clean((e as Error).message, 120)}`);
    await Promise.all([
      (async () => {
        out.ip = (await resolve(host))[0] ?? null;
        if (!out.ip) return;
        out.hoster = partyOf(await rdap(`ip/${out.ip}`));
        out.cloudflare = /cloudflare/i.test(out.hoster?.name ?? "") || /@cloudflare\.com$/i.test(out.hoster?.email ?? "");
      })().catch(say("host")),
      // A name under a hosting company's domain has no registrar of its own: the company is who to write to
      onSharedHosting(host) ? undefined : (async () => {
        const r = await rdap(`domain/${encodeURIComponent(siteOf(host))}`);
        out.registrar = partyOf(r, "registrar");
        const at = r.events?.find((e) => e.eventAction === "registration")?.eventDate;
        out.registeredAt = typeof at === "string" && !Number.isNaN(Date.parse(at)) ? new Date(at).toISOString().slice(0, 10) : null;
      })().catch(say("domain")),
    ]);
    return out;
  };
}

export type ReportKind = "child" | "crime" | "fraud";
/** `paidAt`: where our users' payments went. `listed`: addresses the seller only wrote down, which can be anybody's. */
export type ReportCase = { host: string; kind: ReportKind; paidAt: string[]; listed: string[]; urls: string[]; firstSeen: number | null; about: string; network: string; closed: boolean };
export type ReportTo = { name: string; url: string; for: "tr" | "us" | "host" };

/** The authorities for this kind, the most fitting first. The host and the registrar come from the lookup. */
export function reportTo(kind: ReportKind, h?: Pick<Hosting, "cloudflare">): ReportTo[] {
  return [
    ...(kind === "fraud" ? [] : [{ name: "İhbar Web (BTK)", url: "https://www.ihbarweb.org.tr", for: "tr" as const }]),
    ...(kind === "child" ? [{ name: "NCMEC CyberTipline", url: "https://report.cybertip.org", for: "us" as const }] : []),
    ...(h?.cloudflare ? [{ name: "Cloudflare", url: "https://abuse.cloudflare.com", for: "host" as const }] : []),
  ];
}

const WHAT: Record<ReportKind, [tr: string, en: string]> = {
  child: ["çocukların cinsel istismarına ilişkin içerik", "material showing the sexual abuse of children"],
  crime: ["yasadışı ürün ya da hizmet", "illegal goods or services"],
  fraud: ["dolandırıcılık", "fraud"],
};
/** A text to paste into the form or an email. It says what is known and what isn't, and never claims that somebody looked. */
export function reportText(c: ReportCase): { tr: string; en: string } {
  const [tr, en] = WHAT[c.kind];
  const day = c.firstSeen ? new Date(c.firstSeen * 1000).toISOString().slice(0, 10) : null;
  const list = (c.urls.length ? c.urls.slice(0, 10) : [`https://${c.host}`]).map((u) => `- ${u}`).join("\n");
  const lines = (all: string[]) => all.slice(0, 5).map((p) => `- ${p}`).join("\n"), pay = lines(c.paidAt), listed = lines(c.listed);
  return {
    tr: [
      `${c.host} sitesinin ${tr} sattığından şüpheleniyoruz.`,
      `Adresler:\n${list}`,
      ...(pay ? [`Kullanıcılarımızın bu siteye yaptığı ödemelerin gittiği kripto cüzdanı (USDC, ${c.network}):\n${pay}`] : []),
      ...(listed ? [`Sitenin satış kataloglarına ${pay ? "ayrıca " : ""}yazdığı cüzdan adresleri (${c.network}). Kendisine ait olup olmadığını kontrol etmedik, başkasının adresi de olabilir:\n${listed}`] : []),
      ...(day ? [`Bu siteyi ilk gördüğümüz tarih: ${day}`] : []),
      ...(c.about ? [`Sitenin satış kataloğundaki kendi tanıtımı: "${c.about}"`] : []),
      "İçeriğe Allotr'da kimse bakmadı. Kullanıcılarımızın satın aldığı cevaplar sunucumuzdan geçer; uzun metinler ve dosyalar orada en çok 24 saat şifreli durur, sonra silinir. Anahtar yalnızca satın alandadır, biz açamayız. Şüphemiz sitenin tanıtımına ya da bir kullanıcının bildirimine dayanıyor.",
      `Biz Allotr'ız (allotr.xyz), yazılımların internetteki servislere ödeme yapmasını sağlayan bir hizmetiz. ${c.closed ? "Bu siteye ödemeleri kapattık. " : ""}Ödeme kayıtlarımızı yetkili makamlara usulüne uygun talep üzerine verebiliriz. İletişim: hello@allotr.xyz`,
    ].join("\n\n"),
    en: [
      `We suspect that the website ${c.host} offers ${en}.`,
      `Addresses:\n${list}`,
      ...(pay ? [`Crypto wallet our users' payments to this site went to (USDC, ${c.network}):\n${pay}`] : []),
      ...(listed ? [`Wallet addresses the site ${pay ? "also " : ""}wrote in sales catalogs (${c.network}). We haven't checked whether they are its own; they can be somebody else's:\n${listed}`] : []),
      ...(day ? [`First seen by us on: ${day}`] : []),
      ...(c.about ? [`The site's own description in a sales catalog: "${c.about}"`] : []),
      "Nobody at Allotr has looked at the content. Answers our users buy pass through our server; long texts and files are kept there encrypted for at most 24 hours and then deleted. Only the buyer has the key, we can't open them. Our suspicion rests on the site's description or on a user's report.",
      `We are Allotr (allotr.xyz), a service through which software pays for services on the internet. ${c.closed ? "We have closed payments to this site. " : ""}We can give our payment records to the authorities on a lawful request. Contact: hello@allotr.xyz`,
    ].join("\n\n"),
  };
}
