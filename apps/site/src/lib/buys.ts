// The jobs on the home page's "What can your agent buy?" section and what each paid call costs.
//
// Every price is what a live service from the x402 catalog asked for in its own 402 (Base, USDC) on PRICES_CHECKED,
// neither the cheapest nor the dearest of its kind. Sellers are not named on the page: we haven't verified them, and
// they come and go. To refresh: request each URL without paying, read the 402, update the number and the date.
// The home page's limit demo (TryLimit.astro) uses the same hotel and image prices.
export const PRICES_CHECKED = "2026-12-21";

/** Price per call in thousandths of a USDC. */
export const PRICE = {
  news: 3, // api.agentsearchhq.com/x402/v1/news-search
  read: 2, // inferrail-cost-gateway.onrender.com/read/v1/page
  voice: 18, // x402.telnyx.com/v1/audio/speech (up to 3,000 characters)
  profile: 10, // agent-data-tools.revmesh2074.workers.dev/company
  filings: 5, // x402.ochinimus.app/api/sec-filings
  image: 50, // agent402.tools/v1/images/pro
  translate: 8, // x402-tools.com/v1/translate (up to 8,000 characters)
  hotel: 50, // hotels.use.x402atlas.com/search
  weather: 2, // agent-data-tools.revmesh2074.workers.dev/weather
  places: 4, // pennyregwatch.com/web/places
  fx: 1, // apexfaucet.xyz/api/x402/fx-rate
} as const;
export type BuyItem = keyof typeof PRICE;

export const JOBS: { key: "news" | "company" | "post" | "trip"; lines: { item: BuyItem; n: number }[] }[] = [
  { key: "news", lines: [{ item: "news", n: 3 }, { item: "read", n: 5 }, { item: "voice", n: 1 }] },
  { key: "company", lines: [{ item: "profile", n: 1 }, { item: "filings", n: 1 }, { item: "news", n: 1 }, { item: "read", n: 10 }] },
  { key: "post", lines: [{ item: "read", n: 3 }, { item: "image", n: 1 }, { item: "translate", n: 1 }] },
  { key: "trip", lines: [{ item: "hotel", n: 1 }, { item: "weather", n: 1 }, { item: "places", n: 3 }, { item: "fx", n: 1 }] },
];

export const usdc = (thousandths: number) => (thousandths / 1000).toFixed(3);
