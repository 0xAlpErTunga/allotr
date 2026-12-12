// x402 Bazaar discovery (specs/extensions/bazaar.md): lets list_services find paid x402 services beyond our sample API and
// verified seller directory.
//
// Source: a facilitator's `GET /discovery/search?query=&network=&limit=` (default: Coinbase CDP's public Bazaar, no key). Its
// `/discovery/resources` listing ignored the network filter when checked (2026-12-04: ~93k resources, nearly all mainnet), so
// only search is used, and results are filtered here again: a resource is shown only if one of its `accepts` entries is
// `exact` on our network with our USDC, because that's the only thing our spending wallet can pay.
//
// Everything in a Bazaar entry is written by the seller and unverified. Its texts reach the model only through `plain()`
// (letters, digits, a little punctuation, clipped). The URL has to arrive intact to be callable, so it's held to plain URL
// characters instead (`listableUrl`; anything else is left out), must be https, and the caller labels the section as unverified. Discovery
// is advisory: paying still goes through paid_fetch's limits, blocklist, approvals and the verified/open seller mode.

export interface BazaarEntry {
  url: string;
  method: string;
  /** Price in µUSDC (6 decimals) for our network/asset. */
  amount: bigint;
  serviceName?: string;
  description?: string;
  /** Short hint of the input (query parameter / body field names), when the entry declares them. */
  input?: string;
}

export interface BazaarSource {
  search(query: string, limit: number): Promise<BazaarEntry[]>;
}

type Accept = { scheme?: unknown; network?: unknown; asset?: unknown; amount?: unknown; maxAmountRequired?: unknown };
type Resource = {
  resource?: unknown;
  type?: unknown;
  accepts?: Accept[];
  description?: unknown;
  serviceName?: unknown;
  extensions?: { bazaar?: { info?: { input?: { method?: unknown; queryParams?: unknown; body?: unknown; bodyType?: unknown } } } };
};

const MAX_BYTES = 512 * 1024;
const MAX_LISTED_URL = 300;

/**
 * Can this URL be shown to the model as it is? Only the characters a plain http URL needs (no spaces, quotes, brackets or
 * other punctuation a seller could build instructions from) and short enough to list.
 */
export function listableUrl(url: string): boolean {
  return url.length <= MAX_LISTED_URL && /^https:\/\/[A-Za-z0-9\-._~:/?#&=%+,@]+$/.test(url);
}

// Reads a response body up to `max` bytes; a longer one is cut off right there (the rest is never downloaded).
async function readCapped(res: Response, max: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new Error("Bazaar response too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
const TIMEOUT_MS = 6000;
const CACHE_SECONDS = 300;

export function createBazaar(o: {
  /** The facilitator's discovery base, e.g. https://api.cdp.coinbase.com/platform/v2/x402/discovery */
  url: string;
  network: string;
  asset: string;
  fetch?: typeof fetch;
  now?: () => number;
}): BazaarSource {
  const doFetch = o.fetch ?? fetch;
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const base = o.url.replace(/\/+$/, "");
  const asset = o.asset.toLowerCase();
  const cache = new Map<string, { at: number; items: BazaarEntry[] }>();

  const pick = (r: Resource): BazaarEntry | undefined => {
    if (r.type !== undefined && r.type !== "http") return undefined; // MCP-type resources aren't callable via paid_fetch
    let url: URL;
    try {
      url = new URL(String(r.resource ?? ""));
    } catch {
      return undefined;
    }
    if (url.protocol !== "https:" || url.username || url.password || !listableUrl(url.href)) return undefined;
    const a = (r.accepts ?? []).find(
      (x) => x?.scheme === "exact" && x?.network === o.network && typeof x?.asset === "string" && x.asset.toLowerCase() === asset,
    );
    const raw = a?.amount ?? a?.maxAmountRequired;
    if (typeof raw !== "string" || !/^\d{1,18}$/.test(raw)) return undefined;
    const input = r.extensions?.bazaar?.info?.input;
    const method = typeof input?.method === "string" && /^(GET|POST)$/i.test(input.method) ? input.method.toUpperCase() : "GET";
    const fields = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? Object.keys(v).slice(0, 6) : []);
    const names = method === "POST" ? fields(input?.body) : fields(input?.queryParams);
    return {
      url: url.toString(),
      method,
      amount: BigInt(raw),
      ...(typeof r.serviceName === "string" ? { serviceName: r.serviceName } : {}),
      ...(typeof r.description === "string" ? { description: r.description } : {}),
      ...(names.length ? { input: `${method === "POST" ? "body" : "query"}: ${names.join(", ")}` } : {}),
    };
  };

  return {
    async search(query, limit) {
      const q = query.trim().slice(0, 100);
      if (!q) return [];
      const key = `${q.toLowerCase()}|${limit}`;
      const hit = cache.get(key);
      if (hit && now() - hit.at < CACHE_SECONDS) return hit.items;
      const u = new URL(`${base}/search`);
      u.searchParams.set("query", q);
      u.searchParams.set("network", o.network);
      u.searchParams.set("limit", String(Math.min(50, limit * 3))); // over-fetch: some results won't pay on our network
      const res = await doFetch(u, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok) throw new Error(`Bazaar HTTP ${res.status}`);
      const body = JSON.parse(await readCapped(res, MAX_BYTES)) as { resources?: Resource[]; items?: Resource[] };
      const seen = new Set<string>();
      const items: BazaarEntry[] = [];
      for (const r of body.resources ?? body.items ?? []) {
        const e = pick(r);
        if (!e || seen.has(e.url)) continue;
        seen.add(e.url);
        items.push(e);
        if (items.length >= limit) break;
      }
      if (cache.size > 200) cache.clear();
      cache.set(key, { at: now(), items });
      return items;
    },
  };
}
