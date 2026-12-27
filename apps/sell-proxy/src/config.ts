// What the proxy knows about the sellers: a feed written by the panel (apps/mcp/src/sell-panel.ts, GET /internal/sell/feed),
// asked for every few seconds and kept on disk, so a restart of either side doesn't stop sales. A copy that hasn't been
// confirmed for ten minutes isn't trusted any more: a new price or key could be missing from it. (An API that is off sale doesn't
// depend on this: its facilitator key is revoked with it.)

import type { Address } from "viem";
import type { SecretPlace, SellRoute } from "./listing.ts";

export type FeedApi =
  | { slug: string; state: "off" }
  | {
      slug: string; state: "live"; id: string; account: string; name: string; description: string; host: string; payTo: Address; place: SecretPlace;
      facilitatorKey: string; // sealed
      routes: (SellRoute & { secret: string })[]; // sealed, one copy per route
    };
export type Feed = { version: string; apis: FeedApi[] };

export const MAX_FEED_AGE_SECONDS = 600;
const ALARM_AFTER_SECONDS = 60; // the panel service starts and restarts within seconds, on every deploy: no alarm for that

export type ConfigStore = { read(): { feed: Feed; confirmedAt: number } | undefined; write(feed: Feed, at: number): void; confirm(at: number): void };

export class SellConfig {
  #feed: Feed | undefined;
  #confirmedAt = 0;
  #bySlug = new Map<string, FeedApi>();
  #store: ConfigStore;
  #ask: (version: string | undefined) => Promise<Feed | "same">;
  #now: () => number;
  #log: (m: string) => void;
  #failing: { since: number; told: boolean } | undefined;

  constructor(o: { store: ConfigStore; ask: (version: string | undefined) => Promise<Feed | "same">; now: () => number; log: (m: string) => void }) {
    this.#store = o.store;
    this.#ask = o.ask;
    this.#now = o.now;
    this.#log = o.log;
    const kept = o.store.read();
    if (kept) this.#take(kept.feed, kept.confirmedAt);
  }

  #take(feed: Feed, at: number) {
    this.#feed = feed;
    this.#confirmedAt = at;
    this.#bySlug = new Map(feed.apis.map((a) => [a.slug, a]));
  }

  async refresh(): Promise<void> {
    try {
      const answer = await this.#ask(this.#feed?.version);
      const at = this.#now();
      if (answer === "same") {
        this.#confirmedAt = at;
        this.#store.confirm(at);
      } else {
        this.#store.write(answer, at);
        this.#take(answer, at);
      }
      if (this.#failing?.told) this.#log("the seller list is being read again");
      this.#failing = undefined;
    } catch (e) {
      this.#failing ??= { since: this.#now(), told: false };
      if (this.#failing.told || this.#now() - this.#failing.since < ALARM_AFTER_SECONDS) return;
      this.#log(`!!! the seller list can't be read (${(e as Error).message.slice(0, 120)}); selling goes on with the last copy for up to ten minutes`);
      this.#failing.told = true;
    }
  }

  /** Seconds since the panel last confirmed the list; Infinity before the first time. */
  age(): number {
    return this.#feed ? Math.max(0, this.#now() - this.#confirmedAt) : Infinity;
  }
  fresh(): boolean {
    return this.age() <= MAX_FEED_AGE_SECONDS;
  }
  find(slug: string): FeedApi | undefined {
    return this.#bySlug.get(slug);
  }
  count(): number {
    return [...this.#bySlug.values()].filter((a) => a.state === "live").length;
  }
}

/** Asks the panel's internal endpoint. */
export function httpFeed(base: string, key: string, fetchFn: typeof fetch = fetch): (version: string | undefined) => Promise<Feed | "same"> {
  return async (version) => {
    const res = await fetchFn(`${base.replace(/\/$/, "")}/internal/sell/feed`, {
      headers: { authorization: `Bearer ${key}`, ...(version ? { "if-none-match": `"${version}"` } : {}) }, signal: AbortSignal.timeout(10_000), redirect: "error",
    });
    if (res.status === 304) return "same";
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    const j = (await res.json()) as Feed;
    if (typeof j?.version !== "string" || !Array.isArray(j.apis)) throw new Error("not a seller list");
    return j;
  };
}
