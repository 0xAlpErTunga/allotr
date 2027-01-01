// The panel's "Market" page (Agents workspace): paid x402 services an agent can use, read-only.
//
//   GET /api/market?q=   (panel session) → verified sellers from our directory first, then x402 catalog (Bazaar) results.
//
// Sources and limits:
//   - Verified sellers: the directory (directory.ts) knows each seller's domain, name, description and payTo addresses, not their
//     endpoints or prices. A catalog result whose host is a verified domain AND whose payTo is one of that domain's verified
//     addresses is shown under the seller (the same rule as `verifiedPair` for reputation); others stay in the catalog section.
//   - Catalog: the Allotr facilitator's own index first, then Coinbase CDP's public Bazaar, merged in bazaar.ts (CDP: search only, filtered to `exact` + our network + our USDC, https,
//     one per URL, 6 s timeout, 512 KB cap, 5 min cache shared by every account). Its listing endpoint ignores the network, payTo
//     and limit filters (checked on Base mainnet 2026-12-13: 50k+ resources across ~20 networks, pages of 20/100), so the default
//     view without a query is fixed topic searches (`MARKET_KINDS`), one group each: up to 12 results, at most 2 of one seller;
//     `more` runs the topic as a plain search (20).
//   - Gambling, betting and adult services never get here: bazaar.ts and the directory leave them out (`isUnlistable`).
//   - Only our own fixed catalog URL is ever fetched; the browser sends a search text, never a URL.
//   - Everything from the catalog and the directory is the seller's text: control and formatting characters are dropped and
//     lengths clipped here (React escapes what's left). Example values are shown as text only.

import { normalizeHost } from "@allotrxyz/shared/host";
import type { BazaarEntry, BazaarSource } from "./bazaar.ts";
import { listableUrl } from "./bazaar.ts";
import type { DirectoryStore } from "./directory.ts";

/** Default view: one catalog search per topic. The panel names the topics by `kind`. */
export const MARKET_KINDS = [
  { kind: "search", query: "web search" },
  { kind: "news", query: "news" },
  { kind: "weather", query: "weather" },
  { kind: "finance", query: "crypto price" },
  { kind: "ai", query: "llm" },
  { kind: "images", query: "image generation" },
  { kind: "research", query: "research papers" },
  { kind: "social", query: "social media" },
  { kind: "scraping", query: "web scraping" },
  { kind: "translate", query: "translation" },
  { kind: "speech", query: "text to speech" },
  { kind: "code", query: "code execution" },
  { kind: "companies", query: "company data enrichment" },
  { kind: "email", query: "email verification" },
  { kind: "domains", query: "domain whois dns" },
  { kind: "shopping", query: "shopping product prices" },
  { kind: "maps", query: "maps places geocoding" },
  { kind: "sports", query: "sports scores" },
  { kind: "video", query: "video generation" },
  { kind: "music", query: "music audio generation" },
  { kind: "security", query: "security vulnerability scan" },
  { kind: "phone", query: "phone sms" },
  { kind: "screenshots", query: "browser automation screenshot" },
] as const;
const PER_KIND = 12;
const PER_SELLER = 2; // of one seller in a topic, so a single seller can't fill the page
const PER_QUERY = 20;
const MAX_VERIFIED = 20;
const MAX_QUERY = 100;

export type MarketParam = { name: string; in: "query" | "body"; required: boolean; example?: string; description?: string };
export type MarketService = {
  url: string;
  host: string;
  method: string;
  price: string; // µUSDC (6 decimals), decimal string
  name?: string;
  description?: string;
  tags: string[];
  payTo?: string;
  params: MarketParam[];
  payers30d?: number;
  // The logo's address on this server (logos.ts); the seller's own https address when createMarket got no `logo`.
  icon?: string;
};
export type MarketSeller = {
  domain: string;
  url: string;
  serviceName: string;
  description: string;
  payTo: string[];
  verifiedAt: number;
  // Catalog entries on this domain that pay one of its verified addresses. The directory itself lists no endpoints or prices:
  // empty means "not known here", the agent reads the price from the seller's 402 before it pays.
  services: MarketService[];
};
// `query` is the catalog search behind the group; `more` says that search holds results the group left out.
export type MarketGroup = { kind: string; query: string; more: boolean; services: MarketService[] };
export type MarketResponse = {
  query: string;
  verified: MarketSeller[];
  // off: no catalog configured; unavailable: every catalog request failed (the verified section still shows)
  catalog: { status: "ok" | "unavailable" | "off"; groups: MarketGroup[] };
};

/** Seller text for display: control/format characters out, whitespace collapsed, clipped. */
export function clean(v: unknown, max: number): string {
  const s = String(v ?? "").replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}\u2028\u2029]/gu, " ").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
const exampleText = (v: unknown) => clean(typeof v === "string" ? v : JSON.stringify(v) ?? "", 80);

// Hosts where every customer gets a name of its own: the seller is one label further down. allotrapis.com: our own sellers without code (sell.ts).
const HOSTING = String.raw`workers\.dev|pages\.dev|vercel\.app|netlify\.app|onrender\.com|fly\.dev|railway\.app|herokuapp\.com|replit\.app|run\.app|github\.io|allotrapis\.com|supabase\.co|web\.app|deno\.dev|ngrok-free\.(?:app|dev)|ts\.net|duckdns\.org|chatgpt\.site|hstgr\.cloud|azurewebsites\.net|cloudfront\.net|hf\.space|modal\.run`;
const SHARED_HOSTING = new RegExp(String.raw`(?:^|\.)(?:${HOSTING}|(?:co|com|org|net)\.[a-z]{2})$`);
/** Is this a name a hosting company gave its customer? Its DNS is the company's, so a DNS record there proves nothing. */
export const onSharedHosting = (host: string): boolean => new RegExp(String.raw`(?:^|\.)(?:${HOSTING}|amazonaws\.com|azurewebsites\.net|cloudfront\.net|web\.app|firebaseapp\.com|supabase\.co|deno\.dev|ngrok\.(?:app|io|dev)|trycloudflare\.com|repl\.co|glitch\.me|surge\.sh|a\.run\.app|modal\.run|hf\.space)$`).test(host);
const DEEPER = /(?:^|\.)(?:up\.railway\.app|[a-z0-9-]+\.run\.app)$/; // x.up.railway.app, x-123.us-central1.run.app
/** The part of a host name that stands for one seller: `api.shop.com` and `shop.com` are the same one. */
export const sellerKey = (host: string) => host.split(".").slice(DEEPER.test(host) ? -4 : SHARED_HOSTING.test(host) ? -3 : -2).join(".");

function service(e: BazaarEntry, logo: (url: string) => string): MarketService | undefined {
  if (!listableUrl(e.url)) return undefined;
  const host = normalizeHost(new URL(e.url).hostname);
  const tags = [...new Set((e.tags ?? []).map((t) => clean(t, 32)).filter(Boolean))].slice(0, 5);
  return {
    url: e.url,
    host,
    method: e.method,
    price: e.amount.toString(),
    ...(e.serviceName ? { name: clean(e.serviceName, 60) } : {}),
    ...(e.description ? { description: clean(e.description, 400) } : {}),
    tags,
    ...(e.payTo ? { payTo: e.payTo } : {}),
    params: (e.params ?? []).map((p) => ({
      name: p.name, in: p.in, required: p.required,
      ...(p.example !== undefined ? { example: exampleText(p.example) } : {}),
      ...(typeof p.description === "string" && p.description.trim() ? { description: clean(p.description, 160) } : {}),
    })),
    ...(e.payers30d !== undefined ? { payers30d: e.payers30d } : {}),
    ...(e.iconUrl ? { icon: logo(e.iconUrl) } : {}),
  };
}

export function createMarket(o: { directory?: Pick<DirectoryStore, "search" | "get">; bazaar?: BazaarSource; logo?: (url: string) => string; log?: (m: string) => void }) {
  const log = o.log ?? (() => {});
  const logo = o.logo ?? ((url: string) => url);
  return async (rawQuery: string): Promise<MarketResponse> => {
    const query = clean(rawQuery, MAX_QUERY);

    const searches = query ? [{ kind: "results", query, limit: PER_QUERY }] : MARKET_KINDS.map((k) => ({ ...k, limit: PER_QUERY }));
    let failed = 0;
    const found = o.bazaar
      ? await Promise.all(searches.map(async (s) => {
          try {
            return await o.bazaar!.search(s.query, s.limit);
          } catch (e) {
            failed++;
            log(`market: catalog search failed (${(e as Error).message.slice(0, 120)})`);
            return [] as BazaarEntry[];
          }
        }))
      : [];

    // Catalog results that belong to a verified seller move to that seller.
    const sellers = new Map<string, MarketSeller>();
    const toSeller = (domain: string) => {
      let s = sellers.get(domain);
      if (!s) {
        const e = o.directory?.get(domain);
        if (!e || e.status !== "verified") return undefined;
        s = { domain: e.domain, url: `https://${e.domain}`, serviceName: clean(e.serviceName, 80), description: clean(e.description, 400), payTo: e.payTo, verifiedAt: e.verifiedAt, services: [] };
        sellers.set(domain, s);
      }
      return s;
    };
    for (const e of o.directory?.search({ query: query || undefined, limit: MAX_VERIFIED }) ?? []) toSeller(e.domain);

    const seen = new Set<string>();
    const groups: MarketGroup[] = [];
    searches.forEach((s, i) => {
      const services: MarketService[] = [];
      const perSeller = new Map<string, number>();
      let more = false;
      for (const entry of found[i] ?? []) {
        const svc = service(entry, logo);
        if (!svc || seen.has(svc.url)) continue;
        const owner = o.directory?.get(svc.host);
        const verified = owner?.status === "verified" && !!svc.payTo && owner.payTo.some((a) => a.toLowerCase() === svc.payTo!.toLowerCase());
        const key = sellerKey(svc.host);
        const n = perSeller.get(key) ?? 0;
        if (!verified && !query && (n >= PER_SELLER || services.length >= PER_KIND)) {
          more = true; // left for the topic's own search, or for another topic
          continue;
        }
        seen.add(svc.url);
        if (verified) toSeller(svc.host)?.services.push(svc);
        else {
          services.push(svc);
          perSeller.set(key, n + 1);
        }
      }
      groups.push({ kind: s.kind, query: s.query, more, services });
    });

    return {
      query,
      verified: [...sellers.values()],
      catalog: !o.bazaar ? { status: "off", groups: [] } : failed === searches.length ? { status: "unavailable", groups: [] } : { status: "ok", groups },
    };
  };
}
