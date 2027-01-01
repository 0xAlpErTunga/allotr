// The whole x402 catalog, read page by page: the facilitator's `GET /discovery/resources?limit=&offset=` (specs/extensions/bazaar.md).
// Its search answers with 20 results at most and with nothing for many plain questions, so the ranking is done here, over everything.

import { listableUrl, readResource, type BazaarEntry, type Resource } from "../bazaar.ts";
import type { Listing } from "./engine.ts";

const PAGE = 1000;
const MAX_REQUESTS = 2000;
const MAX_PAGE_BYTES = 12 * 1024 * 1024; // a page of the Coinbase catalog is about 3.5 MB
const TIMEOUT_MS = 60_000;
/** Listings kept of one payout wallet. A few sellers list thousands of nearly equal pages. */
export const MAX_PER_WALLET = 8000;
export const MAX_LISTINGS = 90_000; // while a new copy is made both are in memory, beside the other services on 1 GB

type Page = { items?: Resource[]; resources?: Resource[]; pagination?: { total?: unknown } };
const tidy = (s: string | undefined, max: number) => s?.replace(/\s+/g, " ").trim().slice(0, max) || undefined;

export function toListing(e: BazaarEntry, own = false): Listing | undefined {
  if (!e.payTo || !listableUrl(e.url) || e.amount > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  const name = tidy(e.serviceName, 80), description = tidy(e.description, 700);
  const tags = (e.tags ?? []).flatMap((t) => tidy(t, 40) ?? []);
  return {
    url: e.url,
    method: e.method,
    amount: Number(e.amount),
    payTo: e.payTo.toLowerCase(),
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(tags.length ? { tags } : {}),
    ...(e.input ? { input: e.input.slice(0, 200) } : {}),
    ...(e.answerFields ? { fields: e.answerFields } : {}),
    ...(e.payers30d !== undefined ? { payers: e.payers30d } : {}),
    ...(e.calls30d !== undefined ? { calls: e.calls30d } : {}),
    ...(own ? { own: true as const } : {}),
  };
}

/** Reads a catalog to its end. Throws when a page can't be read: half a catalog would silently hide the rest. */
export async function* readCatalog(o: {
  url: string; // the facilitator's discovery base
  network: string;
  asset: string;
  own?: boolean;
  fetch?: typeof fetch;
  pause?: () => Promise<void>; // between pages: this is background work
  retryMs?: number;
}): AsyncGenerator<Listing[]> {
  const get = o.fetch ?? fetch;
  const base = o.url.replace(/\/+$/, ""), asset = o.asset.toLowerCase();
  for (let request = 1, offset = 0, limit = PAGE; ; request++) {
    if (request > MAX_REQUESTS) throw new Error(`the catalog doesn't end (${offset} entries read)`);
    const u = new URL(`${base}/resources`);
    u.searchParams.set("limit", String(limit));
    u.searchParams.set("offset", String(offset));
    let body: Page | undefined, tooLarge = false;
    for (let attempt = 1; !body && !tooLarge; attempt++) {
      try {
        const res = await get(u, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const got = JSON.parse(await textUpTo(res, MAX_PAGE_BYTES)) as Page | null;
        const list = got?.items ?? got?.resources, total = got?.pagination?.total;
        // "Try later" with status 200, or an empty page in the middle, isn't the end of the catalog.
        if (!Array.isArray(list) || (!list.length && typeof total === "number" && offset < total)) throw new Error("not a catalog page");
        body = got!;
      } catch (err) {
        if (err instanceof TooLarge) {
          tooLarge = true;
          continue;
        }
        if (attempt === 4) throw new Error(`catalog page at ${offset}: ${(err as Error).message}`);
        await new Promise((r) => setTimeout(r, attempt * (o.retryMs ?? 2000)).unref());
      }
    }
    if (!body) {
      // Some entries are huge: ask for fewer at once, and leave out the one that is too much by itself. Anybody can list such a thing, and it
      // must not stop the reading.
      if (limit > 1) limit = Math.ceil(limit / 4);
      else offset++;
      continue;
    }
    const items = body.items ?? body.resources ?? [];
    if (!items.length) return;
    yield items.flatMap((r) => {
      try {
        const e = readResource(r, { network: o.network, asset });
        return (e && toListing(e, o.own)) ?? [];
      } catch {
        return []; // one odd entry must not cost us the other ones
      }
    });
    offset += items.length;
    const total = body.pagination?.total;
    if (typeof total === "number" ? offset >= total : items.length < limit) return;
    limit = Math.min(PAGE, limit * 4);
    await o.pause?.();
  }
}

class TooLarge extends Error {}

/** A body of at most `max` bytes; a longer one is refused while it arrives. */
export async function textUpTo(res: Response, max: number): Promise<string> {
  if (!res.body) return "";
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    if ((size += chunk.byteLength) > max) throw new TooLarge("the answer is too large");
    parts.push(chunk);
  }
  return Buffer.concat(parts).toString("utf8");
}
