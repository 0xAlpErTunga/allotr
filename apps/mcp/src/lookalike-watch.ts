// Tells the admins when a newly registered seller has an address that looks like a known seller's (lookalike.ts). Known are:
//   us         our own domains
//   directory  the verified seller directory
//   sell       approved sellers without code (<name>.allotrapis.com)
//   catalog    sellers in the x402 catalogs with enough different buyers in the last 30 days, whether or not they are with us
//
// Two places a name can be taken: the directory, where nobody approves an entry, gets an email of its own here; selling without code,
// which an admin approves, gets the remark in that request's email and on the Admin page (sell.ts asks `listings`).
// It only tells: nobody is refused, stopped or flagged by it. Addresses of the same account or the same domain aren't compared.
//
// The catalog's sellers are fetched once a day by fixed topics and, for a new directory domain, also by its name. A catalog that is
// down leaves yesterday's list. Its numbers can be made up by a seller; the worst that does is one more email.

import { domainToUnicode } from "node:url";
import { capMap, normalizeHost } from "@allotrxyz/shared";
import type { NotifyAdmins } from "./admin-mail.ts";
import type { BazaarSource } from "./bazaar.ts";
import type { DirectoryStore, SellerEntry } from "./directory.ts";
import { clean } from "./market.ts";
import { chosenName, resembles, siteOf, type Resemblance } from "./lookalike.ts";

export type Alike = Resemblance & { by: "us" | "directory" | "sell" | "catalog"; payers?: number };
type Seller = { host: string; account: string; address: string }; // `address`: where buyers call it; `host`: the API behind it, proven theirs

const MAX_COMPARED = 5000; // newest directory domains
const MAX_CATALOG = 1000;
export const KNOWN_FROM_PAYERS = 5; // different buyers of one endpoint in 30 days. Few have more: 50 of 173 sellers in the Base catalog on 2026-12-31, 6 had 20
const MAILS_A_DAY = 20; // sign-in codes go out through the same service
const DAY = 86_400;

const WHY: Record<Resemblance["why"], [tr: string, en: string]> = {
  same: ["Bazı karakterleri farklı ama bakınca aynı görünüyor.", "different characters that look the same"],
  tld: ["Adı aynı, uzantısı farklı.", "the same name under another ending"],
  typo: ["Aralarında tek harf fark var.", "one letter apart"],
  wraps: ["Tanınan ada bir kelime eklenmiş.", "the known name with a word added"],
  inside: ["Tanınan adres bunun içinde geçiyor.", "the known address is part of it"],
};
const whoIs = (a: Alike): string =>
  ({
    us: `${a.known} bizim adresimiz.`,
    directory: `${a.known} satıcı dizinimizde kayıtlı.`,
    sell: `${a.known} bizde kodsuz satış yapan bir satıcı.`,
    catalog: `${a.known} x402 kataloglarında son 30 günde en az ${a.payers} farklı alıcısı olan bir satıcı.`,
  })[a.by];
/** A name in other letters is shown as it is registered and as it looks: "xn--llotr-3ve.xyz (аllotr.xyz)" */
const spelled = (host: string) => (host.includes("xn--") ? `${host} (${domainToUnicode(host)})` : host);

/** The words about a resemblance in an email to the admins: Turkish first, as the owner reads it. */
export const alikeText = (address: string, a: Alike) => ({
  subject: `Taklit olabilir: ${address}`,
  tr: `${spelled(address)}, ${a.known} adresine çok benziyor. ${WHY[a.why][0]} ${whoIs(a)}`,
  en: `In English: ${address} looks like ${a.known} (${WHY[a.why][1]}).`,
});

export function createLookalikeWatch(o: {
  ours: readonly string[];
  directory?: Pick<DirectoryStore, "search">;
  sellers?: () => { address: string; account: string }[]; // approved sellers without code
  catalog?: BazaarSource;
  topics?: readonly string[];
  notify: NotifyAdmins;
  log: (line: string) => void;
  now?: () => number;
}) {
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const told = new Map<string, number>(); // domain → when the admins were last told: taking it off the list and putting it back is free
  let today = { day: 0, count: 0 };
  let popular = new Map<string, number>(); // host → different buyers in 30 days
  let refreshing: Promise<void> | undefined;

  async function search(query: string, into: Map<string, number>): Promise<boolean> {
    try {
      for (const e of await o.catalog!.search(query, 20)) {
        const host = normalizeHost(new URL(e.url).hostname), payers = e.payers30d ?? 0;
        if (payers >= KNOWN_FROM_PAYERS && payers > (into.get(host) ?? 0)) into.set(host, payers);
      }
      return true;
    } catch {
      return false;
    }
  }
  /** Who sells well elsewhere, by topic. One topic after the other: this is a background job. */
  function refresh(): Promise<void> {
    if (!o.catalog || !o.topics?.length) return Promise.resolve();
    return (refreshing ??= (async () => {
      const found = new Map<string, number>();
      let failed = 0;
      for (const t of o.topics!) if (!(await search(t, found))) failed++;
      if (failed) for (const [h, n] of popular) if (!found.has(h)) found.set(h, n);
      popular = new Map([...found].sort((a, b) => b[1] - a[1]).slice(0, MAX_CATALOG));
      o.log(`look-alikes: ${popular.size} known sellers in the catalogs${failed ? ` (${failed} of ${o.topics!.length} searches failed)` : ""}`);
    })().finally(() => (refreshing = undefined)));
  }

  /** Everyone known right now, read once. The answer: the known seller an address resembles, unless both belong to the account (`own`: another address proven to be theirs). */
  function everyone(extra: ReadonlyMap<string, number> = new Map()) {
    const known = new Map<string, Pick<Alike, "by" | "payers"> & { account?: string; site: string }>();
    const add = (h: string, k: Pick<Alike, "by" | "payers"> & { account?: string }) => void (known.has(h) || known.set(h, { ...k, site: siteOf(h) }));
    for (const h of o.ours) add(h, { by: "us" });
    for (const e of o.directory?.search({ limit: MAX_COMPARED, includeSuspended: true }) ?? []) add(e.domain, { by: "directory", account: e.account });
    for (const s of o.sellers?.() ?? []) add(s.address, { by: "sell", account: s.account });
    for (const [h, payers] of [...extra, ...popular]) add(h, { by: "catalog", payers });
    return (address: string, account: string, own?: string): Alike | undefined => {
      const mine = new Set(own ? [siteOf(own)] : []);
      for (const k of known.values()) if (k.account === account) mine.add(k.site);
      const others = [...known].filter(([, k]) => k.by === "us" || (k.account !== account && !mine.has(k.site))).map(([h]) => h);
      const r = resembles(address, others);
      if (!r) return undefined;
      const { by, payers } = known.get(r.known)!;
      return { ...r, by, ...(payers === undefined ? {} : { payers }) };
    };
  }

  return {
    refresh,
    /** For APIs that wait for approval: one email, or the Admin page's whole list. */
    listings() {
      const alike = everyone();
      return (a: Seller): Alike | undefined => alike(a.address, a.account, a.host);
    },
    /** A domain that has just been registered in the directory. */
    async domain(e: Pick<SellerEntry, "domain" | "account" | "serviceName">): Promise<void> {
      const at = now();
      if (at - (told.get(e.domain) ?? 0) < DAY) return;
      const extra = new Map<string, number>();
      const name = chosenName(e.domain).replaceAll("-", " ");
      if (o.catalog && !name.startsWith("xn  ")) await search(name, extra);
      const a = everyone(extra)(e.domain, e.account);
      if (!a || at - (told.get(e.domain) ?? 0) < DAY) return; // told meanwhile by a second registration
      told.delete(e.domain);
      told.set(e.domain, at);
      capMap(told, 10_000);
      o.log(`seller directory: ${e.domain} looks like ${a.known} (${a.why}, ${a.by})`);
      const day = Math.floor(at / DAY);
      if (today.day !== day) today = { day, count: 0 };
      if (++today.count > MAILS_A_DAY) return;
      const t = alikeText(e.domain, a);
      o.notify(t.subject, [
        `Satıcı dizinine yeni bir alan adı kaydoldu: ${t.tr}`,
        `Sitesi: https://${e.domain}\nKendine verdiği ad: ${clean(e.serviceName, 80) || "yazmamış"}\nHesap: ${e.account}`,
        "Aynı kişinin ikinci sitesi ya da rastlantı da olabilir. Kaydı duruyor, satıcıya kendiliğinden bir şey yapılmadı. Taklitse Yönetici > Şikâyetler sayfasında alan adını arama kutusuna yazıp uyarı koyabilirsin; agent'lar o uyarıyı ödemeden önce görür.",
        ...(today.count === MAILS_A_DAY ? ["Bugün bu konudaki son e-posta bu. Sonrakiler yalnızca sunucu günlüğünde."] : []),
        `${t.en} Nothing was done to the seller. If it is an imitation, put a warning on it on the Admin page, under Complaints.`,
      ].join("\n\n"), { alert: true });
    },
  };
}
