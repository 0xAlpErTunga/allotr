// x402 Bazaar discovery (specs/extensions/bazaar.md): lets list_services find paid x402 services beyond our sample API and
// verified seller directory.
//
// Source: a facilitator's `GET /discovery/search?query=&network=&limit=` (default: Coinbase CDP's public Bazaar, no key). Its
// `/discovery/resources` listing ignored the network filter when checked (2026-12-04: ~93k resources, nearly all mainnet), so
// only search is used, and results are filtered here again: a resource is shown only if one of its `accepts` entries is
// `exact` on our network with our USDC, because that's the only thing our spending wallet can pay.
//
// The Allotr facilitator publishes the same API for the sellers who settle through it (apps/facilitator/src/discovery); both are
// read through `mergeBazaars`, Allotr's first.
//
// Everything in a Bazaar entry is written by the seller and unverified. Its texts reach the model only through `plain()`
// (letters, digits, a little punctuation, clipped). The URL has to arrive intact to be callable, so it's held to plain URL
// characters instead (`listableUrl`; anything else is left out), must be https, and the caller labels the section as unverified. Discovery
// is advisory: paying still goes through paid_fetch's limits, blocklist, approvals and the verified/open seller mode.
// Gambling, betting and adult services are left out of both catalogs here (`isUnlistable`).

import { isUnlistable } from "@allotrxyz/shared/listing"; // not the whole package: the search process loads this file and needs nothing else of it

export interface BazaarEntry {
  url: string;
  method: string;
  /** Price in µUSDC (6 decimals) for our network/asset. */
  amount: bigint;
  serviceName?: string;
  description?: string;
  /** Short hint of the input (query parameter / body field names), when the entry declares them. */
  input?: string;
  /** The address the payment goes to (from the matching `accepts` entry). */
  payTo?: string;
  /** The seller's topical tags (resource metadata; raw, the caller sanitizes them). */
  tags?: string[];
  /** Declared input fields with their example values (raw; the caller sanitizes them). At most 8. */
  params?: { name: string; in: "query" | "body"; required: boolean; example?: unknown; description?: unknown }[];
  /** What kind of answer the entry promises ("json", "text", "image", …), in the seller's word. */
  output?: string;
  /** Distinct payers in the last 30 days, when the catalog reports it (CDP: `quality.l30DaysUniquePayers`). */
  payers30d?: number;
  /** Paid calls in the last 30 days, when the catalog reports it (CDP: `quality.l30DaysTotalCalls`). */
  calls30d?: number;
  /** Names of the fields in the declared example answer. At most 20, plain identifiers only. */
  answerFields?: string[];
  /** The seller's logo address from the catalog (https only, no credentials; it is the seller's own URL, never fetched here). */
  iconUrl?: string;
}

// CDP's search refuses `limit` above 20 (checked 2026-12-13: HTTP 400 "number must be at most 20").
const SEARCH_LIMIT_MAX = 20;

export interface BazaarSource {
  search(query: string, limit: number): Promise<BazaarEntry[]>;
}

type Accept = { scheme?: unknown; network?: unknown; asset?: unknown; amount?: unknown; maxAmountRequired?: unknown; payTo?: unknown };
type InputSchema = { properties?: { input?: { properties?: { queryParams?: ParamSchema; body?: ParamSchema } } } };
type ParamSchema = { properties?: Record<string, { description?: unknown } | undefined>; required?: unknown };
export type Resource = {
  resource?: unknown;
  iconUrl?: unknown;
  type?: unknown;
  accepts?: Accept[];
  description?: unknown;
  serviceName?: unknown;
  tags?: unknown;
  quality?: { l30DaysUniquePayers?: unknown; l30DaysTotalCalls?: unknown };
  extensions?: { bazaar?: { info?: { input?: { method?: unknown; queryParams?: unknown; body?: unknown; bodyType?: unknown }; output?: { type?: unknown; example?: unknown } }; schema?: InputSchema } };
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

// A logo address we are willing to hand to the panel: https, no credentials, plain URL characters, short.
function iconOf(v: unknown): string | undefined {
  if (typeof v !== "string" || v.length > MAX_LISTED_URL) return undefined;
  try {
    const u = new URL(v);
    return u.protocol === "https:" && !u.username && !u.password && listableUrl(u.href) ? u.href : undefined;
  } catch {
    return undefined;
  }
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
/** A field name that can be shown as it is: with other characters a seller could write sentences into it. */
const plainName = (n: string) => /^[A-Za-z0-9_.\-[\]]{1,64}$/.test(n);

// The declared input fields: names from the example object (`queryParams` / `body`), required flags and descriptions from the
// declaration's JSON Schema when it has them. Names that aren't plain identifiers are left out.
function paramsOf(where: "query" | "body", example: unknown, schema: InputSchema | undefined): NonNullable<BazaarEntry["params"]> {
  const ex = example && typeof example === "object" && !Array.isArray(example) ? (example as Record<string, unknown>) : {};
  const s = where === "query" ? schema?.properties?.input?.properties?.queryParams : schema?.properties?.input?.properties?.body;
  const props = s?.properties && typeof s.properties === "object" ? s.properties : {};
  const required = Array.isArray(s?.required) ? s.required.filter((x): x is string => typeof x === "string") : [];
  const names = [...new Set([...Object.keys(ex), ...Object.keys(props)])].filter(plainName).slice(0, 8);
  return names.map((name) => ({
    name, in: where, required: required.includes(name),
    ...(Object.hasOwn(ex, name) ? { example: ex[name] } : {}),
    ...(Object.hasOwn(props, name) && props[name]?.description !== undefined ? { description: props[name]!.description } : {}),
  }));
}

// Names of the fields in an example answer, two levels deep: what a service really gives is often clearer there than in its description.
function fieldNames(example: unknown): string[] {
  const names = new Set<string>();
  const look = (v: unknown, depth: number) => {
    const o = Array.isArray(v) ? v[0] : v;
    if (!o || typeof o !== "object") return;
    for (const [k, x] of Object.entries(o).slice(0, 30)) {
      if (names.size >= 20) return;
      if (/^[A-Za-z][A-Za-z0-9_-]{1,39}$/.test(k)) names.add(k);
      if (depth) look(x, depth - 1);
    }
  };
  look(example, 1);
  return [...names];
}

const TIMEOUT_MS = 6000;
const CACHE_SECONDS = 300;

/** Reads one resource of a catalog; undefined when it can't be paid here or isn't something we list. `asset` in lower case. */
export function readResource(r: Resource, o: { network: string; asset: string }): BazaarEntry | undefined {
  if (!r || typeof r !== "object") return undefined;
  if (r.type !== undefined && r.type !== "http") return undefined; // MCP-type resources aren't callable via paid_fetch
  let url: URL;
  try {
    url = new URL(String(r.resource ?? ""));
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username || url.password || !listableUrl(url.href)) return undefined;
  const a = (Array.isArray(r.accepts) ? r.accepts : []).find(
    (x) => x?.scheme === "exact" && x?.network === o.network && typeof x?.asset === "string" && x.asset.toLowerCase() === o.asset,
  );
  const raw = a?.amount ?? a?.maxAmountRequired;
  if (typeof raw !== "string" || !/^\d{1,18}$/.test(raw)) return undefined;
  const words = (v: unknown) => (typeof v === "string" ? v : undefined);
  if (isUnlistable({ url: url.href, name: words(r.serviceName), description: words(r.description), tags: Array.isArray(r.tags) ? r.tags.filter((t) => typeof t === "string") : [] })) return undefined;
  const input = r.extensions?.bazaar?.info?.input;
  const method = typeof input?.method === "string" && /^(GET|POST)$/i.test(input.method) ? input.method.toUpperCase() : "GET";
  const fields = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? Object.keys(v).filter(plainName).slice(0, 6) : []);
  const names = method === "POST" ? fields(input?.body) : fields(input?.queryParams);
  // A dynamic route is listed by its template: the caller has to fill in the `:name` parts of the path.
  const inPath = [...url.pathname.matchAll(/\/:([A-Za-z0-9_]{1,40})/g)].map((m) => m[1]!).slice(0, 6);
  const hint = [...(inPath.length ? [`path: ${inPath.join(", ")}`] : []), ...(names.length ? [`${method === "POST" ? "body" : "query"}: ${names.join(", ")}`] : [])].join("; ");
  const params = paramsOf(method === "POST" ? "body" : "query", method === "POST" ? input?.body : input?.queryParams, r.extensions?.bazaar?.schema);
  const count = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
  const payers = count(r.quality?.l30DaysUniquePayers), calls = count(r.quality?.l30DaysTotalCalls);
  const answer = fieldNames(r.extensions?.bazaar?.info?.output?.example);
  const icon = iconOf(r.iconUrl);
  const output = r.extensions?.bazaar?.info?.output?.type;
  return {
    url: url.toString(),
    method,
    amount: BigInt(raw),
    ...(typeof r.serviceName === "string" ? { serviceName: r.serviceName } : {}),
    ...(typeof r.description === "string" ? { description: r.description } : {}),
    ...(hint ? { input: hint } : {}),
    ...(typeof a?.payTo === "string" && /^0x[0-9a-fA-F]{40}$/.test(a.payTo) ? { payTo: a.payTo } : {}),
    ...(Array.isArray(r.tags) ? { tags: r.tags.filter((t): t is string => typeof t === "string").slice(0, 5) } : {}),
    ...(params.length ? { params } : {}),
    ...(payers !== undefined ? { payers30d: payers } : {}),
    ...(calls !== undefined ? { calls30d: calls } : {}),
    ...(answer.length ? { answerFields: answer } : {}),
    ...(icon ? { iconUrl: icon } : {}),
    ...(typeof output === "string" && /^[a-z0-9/+.-]{1,40}$/i.test(output) ? { output } : {}),
  };
}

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
      u.searchParams.set("limit", String(Math.min(SEARCH_LIMIT_MAX, limit * 3))); // over-fetch: some results won't pay on our network
      const res = await doFetch(u, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok) throw new Error(`Bazaar HTTP ${res.status}`);
      const body = JSON.parse(await readCapped(res, MAX_BYTES)) as { resources?: Resource[]; items?: Resource[] };
      const seen = new Set<string>();
      const items: BazaarEntry[] = [];
      for (const r of body.resources ?? body.items ?? []) {
        const e = readResource(r, { network: o.network, asset });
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

/**
 * Several catalogs as one, in order of preference. The first ones get up to half of the places while the later ones have
 * results to fill the rest; a URL in two catalogs is shown once, from the earlier one. One catalog being down doesn't hide
 * the others: it only throws when all of them fail.
 */
export function mergeBazaars(sources: BazaarSource[], log: (m: string) => void = () => {}): BazaarSource {
  if (sources.length === 1) return sources[0]!;
  return {
    async search(query, limit) {
      const results = await Promise.allSettled(sources.map((s) => s.search(query, limit)));
      const ok = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
      for (const r of results) if (r.status === "rejected" && ok.length) log(`a service catalog couldn't be read: ${String((r.reason as Error)?.message ?? r.reason).slice(0, 120)}`);
      if (!ok.length) throw (results[0] as PromiseRejectedResult).reason;
      const seen = new Set<string>();
      const lists = ok.map((l) => l.filter((e) => !seen.has(e.url) && seen.add(e.url)));
      const last = lists.pop()!;
      const first = lists.flat();
      const share = Math.max(Math.ceil(limit / 2), limit - last.length);
      return [...first.slice(0, share), ...last].slice(0, limit);
    },
  };
}
