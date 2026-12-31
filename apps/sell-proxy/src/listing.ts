// What a seller lists when selling without code: the API's address, up to five endpoints, their prices, and where the API
// expects its key. Pure rules (no Node, no database), used by the panel page, the panel server and the sell proxy.

import { formatUnits, getAddress, isAddress, keccak256, parseUnits, toHex, type Address, type Hex } from "viem";
import { ApiError, GATEWAY_BELOW, USDC, isUnlistable } from "@allotrxyz/shared";
import { readRules, type AnswerRule, type ValueType } from "./rules.ts";
import { MAX_EXAMPLE, exampleBody, isNothing, isPlainInput, methodOf, valueOf } from "./inputs.ts";
import { bazaarExtension, type DiscoveryConfig, type RouteConfig } from "@allotrxyz/server";

export const MAX_ROUTES = 5;
export const MAX_PARAMS = 10;
export const MAX_PARAM_VALUE = 256; // characters of one input a buyer sends
export const MIN_PRICE = parseUnits("0.01", USDC.decimals);
/**
 * With SELL_GATEWAY=1: below 0.01 a buyer can also pay from a balance at Circle Gateway, which has no settlement fee. Everyone else
 * still pays the ordinary way, and there the seller must keep something after the fee of about 0.001 and our share.
 */
export const MIN_PRICE_GATEWAY = parseUnits("0.002", USDC.decimals);
export const minPrice = (gateway: boolean): bigint => (gateway ? MIN_PRICE_GATEWAY : MIN_PRICE);
/** Prices that Circle Gateway takes. */
export const isTinyPrice = (price: string): boolean => parseUnits(price, USDC.decimals) < GATEWAY_BELOW;
export const MAX_PRICE = parseUnits("100", USDC.decimals);
export const MAX_ANSWER_BYTES = 1_000_000;
export const UPSTREAM_TIMEOUT_MS = 12_000;

export type SecretPlace = { in: "header" | "query"; name: string; scheme?: "Bearer" };
/**
 * One input. With POST it can have another type than text (`example` is then JSON), and a `fixed` value: the example is sent with every
 * call and buyers neither set it nor see it.
 */
export type SellParam = { name: string; description: string; required: boolean; example: string; type?: Exclude<ValueType, "text">; fixed?: true };
/** `method`: missing for GET, as in every listing from before POST could be sold: their hashes and sealed keys stay valid. */
export type SellRoute = { method?: "POST"; path: string; upstreamPath: string; price: string; description: string; params: SellParam[]; rules?: AnswerRule[] };
export type Listing = { slug: string; name: string; description: string; host: string; payTo: Address; place: SecretPlace; routes: SellRoute[] };

// Names that would look like ours, or that browsers and mail treat specially
const RESERVED = new Set([
  "www", "api", "app", "admin", "allotr", "facilitator", "demo", "testnet", "mail", "smtp", "imap", "ftp", "ns", "ns1", "ns2", "dns", "status", "help",
  "support", "security", "abuse", "postmaster", "hostmaster", "webmaster", "docs", "blog", "login", "signin", "account", "accounts", "auth", "oauth",
  "pay", "payment", "payments", "wallet", "billing", "localhost", "autoconfig", "autodiscover", "wpad", "isatap", "cdn", "files", "static", "assets", "root",
  "coinbase", "circle", "usdc", "metamask", "base", "x402", "test", "staging", "internal", "health",
]);

// Headers the key may not travel in: they steer the connection, the host or the browser, not the seller's sign-in
const REFUSED_HEADERS = new Set([
  "host", "connection", "content-length", "content-type", "content-encoding", "transfer-encoding", "te", "trailer", "upgrade", "expect", "keep-alive",
  "proxy-authorization", "proxy-authenticate", "proxy-connection", "cookie", "set-cookie", "accept", "accept-encoding", "user-agent", "origin", "referer",
  "range", "forwarded", "via", "date", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "x-allotr-sell",
]);

const SLUG = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;
const PATH = /^(?:\/[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?){1,6}$/;
const UPSTREAM_PATH = /^\/[A-Za-z0-9._~!$'()*+,;=:@/-]*$/; // no "?", "#", "%", "&" or "\"
const PARAM = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,39}$/;
const HEADER = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const NAME = /^[\x20-\x7e]{1,32}$/;

const text = (v: unknown) => (typeof v === "string" ? v.trim().replace(/\s+/g, " ") : "");
const hasControl = (s: string) => /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(s);

/** One spelling of a price: "0.050" → "0.05". Refused outside the limits. */
export function readPrice(v: unknown, min = MIN_PRICE): string {
  const s = typeof v === "string" ? v.trim() : "";
  const bad = () => new ApiError("sell_price", { min: formatUnits(min, USDC.decimals), max: formatUnits(MAX_PRICE, USDC.decimals) });
  if (!/^\d{1,6}(?:\.\d{1,6})?$/.test(s)) throw bad();
  const units = parseUnits(s, USDC.decimals);
  if (units < min || units > MAX_PRICE) throw bad();
  return formatUnits(units, USDC.decimals);
}

export function readPlace(v: unknown): SecretPlace {
  const p = (v ?? {}) as Partial<SecretPlace>;
  const name = text(p.name);
  if (p.in === "query" ? !PARAM.test(name) : p.in !== "header" || !HEADER.test(name) || REFUSED_HEADERS.has(name.toLowerCase())
    || /^(?:sec|proxy|payment|x-payment)-/i.test(name)) throw new ApiError("sell_secret_name", { name: name.slice(0, 64) || "-" });
  return { in: p.in!, name, ...(p.in === "header" && p.scheme === "Bearer" ? { scheme: "Bearer" as const } : {}) };
}

export function readUpstreamPath(v: unknown): string {
  const p = typeof v === "string" ? v.trim() : "";
  if (!UPSTREAM_PATH.test(p) || p.length > 200 || p.includes("//") || p.split("/").some((s) => s === "." || s === ".."))
    throw new ApiError("sell_upstream_path", { path: p.slice(0, 80) || "-" });
  return p;
}

const INPUT_TYPES = ["number", "boolean", "list", "object"] as const;

export function readParams(v: unknown, place: SecretPlace, post = false): SellParam[] {
  if (!Array.isArray(v) || v.length > MAX_PARAMS) throw new ApiError("sell_params", { max: MAX_PARAMS });
  const out: SellParam[] = [];
  for (const x of v as Partial<SellParam>[]) {
    const name = text(x?.name);
    let example = typeof x?.example === "string" ? x.example.trim() : "";
    const description = text(x?.description);
    const type = post ? INPUT_TYPES.find((t) => t === x?.type) : undefined;
    const fixed = post && x?.fixed === true;
    const required = x?.required === true || fixed;
    if (type && example) {
      const value = valueOf({ type, example });
      if (value === undefined || (!fixed && isNothing(value))) throw new ApiError("sell_input_example", { name: name.slice(0, 40) || "-" });
      example = JSON.stringify(value); // one spelling, as with everything that is signed
    }
    if (!PARAM.test(name) || name === "__proto__" || out.some((o) => o.name.toLowerCase() === name.toLowerCase())
      || (!post && place.in === "query" && name.toLowerCase() === place.name.toLowerCase())
      || example.length > (post ? MAX_EXAMPLE : MAX_PARAM_VALUE) || hasControl(example) || (required && !example) || description.length > 160 || hasControl(description))
      throw new ApiError("sell_param", { name: name.slice(0, 40) || "-" });
    out.push({ name, description, required, example, ...(type ? { type } : {}), ...(fixed ? { fixed } : {}) });
  }
  return out;
}

/** Address part of the seller's page on our domain. */
export function readSlug(v: unknown): string {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (!SLUG.test(s) || s.includes("--")) throw new ApiError("sell_slug");
  if (RESERVED.has(s) || s.includes("allotr")) throw new ApiError("sell_slug_taken", { slug: s });
  return s;
}

/** Checks a whole listing and returns its one normal form. `host` is the API's address, normalized and proven elsewhere. */
export function readListing(v: unknown, host: string, min = MIN_PRICE): Listing {
  const l = (v ?? {}) as Partial<Listing>;
  const slug = readSlug(l.slug);
  const name = text(l.name);
  if (!NAME.test(name)) throw new ApiError("sell_name");
  const description = text(l.description);
  if (description.length < 10 || description.length > 300 || hasControl(description)) throw new ApiError("sell_description");
  if (typeof l.payTo !== "string" || !isAddress(l.payTo, { strict: false })) throw new ApiError("address_invalid");
  const place = readPlace(l.place);
  if (!Array.isArray(l.routes) || !l.routes.length || l.routes.length > MAX_ROUTES) throw new ApiError("sell_routes", { max: MAX_ROUTES });
  const routes: SellRoute[] = [];
  for (const r of l.routes as Partial<SellRoute>[]) {
    const path = text(r?.path);
    if (!PATH.test(path) || path.length > 80) throw new ApiError("sell_path", { path: path.slice(0, 80) || "-" });
    if (routes.some((o) => o.path === path)) throw new ApiError("sell_path_twice", { path });
    const about = text(r?.description);
    if (about.length < 5 || about.length > 200 || hasControl(about)) throw new ApiError("sell_route_description", { path });
    const post = (r?.method as string | undefined) === "POST";
    const params = readParams(r?.params ?? [], place, post);
    const rules = readRules(r?.rules ?? [], params.filter(isPlainInput));
    if (!rules) throw new ApiError("sell_route_rules", { path });
    routes.push({ ...(post ? { method: "POST" as const } : {}), path, upstreamPath: readUpstreamPath(r?.upstreamPath), price: readPrice(r?.price, min), description: about, params, ...(rules.length ? { rules } : {}) });
  }
  const out: Listing = { slug, name, description, host, payTo: getAddress(l.payTo), place, routes };
  if (isListingRestricted(out)) throw new ApiError("sell_restricted");
  try {
    for (const r of routes) bazaarExtension(methodOf(r), discoveryOf(r)); // what the 402 will carry has to fit
  } catch {
    throw new ApiError("sell_too_long");
  }
  return out;
}

/** Gambling, betting, prediction markets, adult content: the same rule as in our catalogs, over everything the seller wrote. */
export const isListingRestricted = (l: Listing): boolean =>
  isUnlistable({ url: l.host, name: l.name, description: l.description, tags: [l.slug, ...l.routes.flatMap((r) => [r.path, r.upstreamPath, r.description, ...r.params.flatMap((p) => [p.name, p.description, p.example])])] });

const JSON_TYPES = { text: "string", number: "number", boolean: "boolean", list: "array", object: "object" } as const;

export function discoveryOf(r: SellRoute): DiscoveryConfig {
  if (r.method !== "POST")
    return { query: Object.fromEntries(r.params.map((p) => [p.name, { ...(p.description ? { description: p.description } : {}), required: p.required, ...(p.example ? { example: p.example } : {}) }])) };
  const params = r.params.filter((p) => !p.fixed);
  const required = params.filter((p) => p.required).map((p) => p.name);
  return {
    body: {
      type: "json",
      example: JSON.parse(exampleBody(params)) as Record<string, unknown>,
      schema: {
        type: "object",
        properties: Object.fromEntries(params.map((p) => [p.name, { type: JSON_TYPES[p.type ?? "text"], ...(p.description ? { description: p.description } : {}) }])),
        ...(required.length ? { required } : {}), additionalProperties: false,
      },
    },
  };
}

/** `gateway`: also offer Circle Gateway, for the prices it takes. */
export const routeConfig = (l: Listing, r: SellRoute, gateway = false): RouteConfig => ({
  price: r.price, payTo: l.payTo, description: r.description, discovery: discoveryOf(r), service: { serviceName: l.name },
  ...(gateway && isTinyPrice(r.price) && { gateway: true }),
});

// ── What the seller signs ─────────────────────────────────────────────

/** The Seller Terms a seller accepts by signing: the "Effective" date of https://allotr.xyz/seller-terms. Only these sellers accept them. */
export const SELL_TERMS_VERSION = "2027-01-01";
export const SELL_TERMS_URL = "https://allotr.xyz/seller-terms/";
export const SELL_STATEMENT = `I may sell this API, I accept the Allotr Seller Terms of ${SELL_TERMS_VERSION} (${SELL_TERMS_URL}), and I ask Allotr to call it with the key I gave whenever a buyer pays.`;

export const sellTypes = {
  PublishApi: [
    { name: "account", type: "string" },
    { name: "address", type: "string" }, // where buyers call it
    { name: "upstream", type: "string" }, // the seller's own API
    { name: "payTo", type: "address" },
    { name: "endpoints", type: "string" }, // one line per endpoint, readable in the wallet
    { name: "details", type: "bytes32" }, // hash of the whole listing: nothing in it can be changed after signing
    { name: "statement", type: "string" },
    { name: "deadline", type: "uint256" },
  ],
  SetApiPrice: [
    { name: "account", type: "string" },
    { name: "address", type: "string" },
    { name: "price", type: "string" },
    { name: "deadline", type: "uint256" },
  ],
  SetApiSecret: [
    { name: "account", type: "string" },
    { name: "upstream", type: "string" },
    { name: "sentIn", type: "string" },
    { name: "deadline", type: "uint256" },
  ],
  SetApiSelling: [
    { name: "account", type: "string" },
    { name: "address", type: "string" },
    { name: "selling", type: "bool" },
    { name: "deadline", type: "uint256" },
  ],
  DeleteApi: [
    { name: "account", type: "string" },
    { name: "address", type: "string" },
    { name: "deadline", type: "uint256" },
  ],
  ReviewApi: [
    { name: "api", type: "string" },
    { name: "details", type: "bytes32" },
    { name: "action", type: "string" }, // "approve" | "stop"
    { name: "introRate", type: "bool" }, // the lower share for the seller's first months; decided once, before the first sale
    { name: "note", type: "string" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

export const placeText = (p: SecretPlace): string => (p.in === "query" ? `?${p.name}=` : `${p.name}:${p.scheme ? ` ${p.scheme}` : ""}`);
export const endpointsText = (l: Listing): string => l.routes.map((r) => priceText(r)).join("\n");

/** Hash of the listing in its normal form (field order fixed here). What only POST has is added only there: a GET endpoint's part stays as it always was. */
export const listingDigest = (l: Listing): Hex =>
  keccak256(toHex(JSON.stringify([l.slug, l.name, l.description, l.host, l.payTo.toLowerCase(), l.place.in, l.place.name, l.place.scheme ?? "",
    l.routes.map((r) => [
      ...(r.method === "POST" ? ["POST"] : []), r.path, r.upstreamPath, r.price, r.description,
      r.params.map((p) => [p.name, p.description, p.required, p.example, ...(r.method === "POST" ? [p.type ?? "text", p.fixed ?? false] : [])]), ...(r.rules?.length ? [r.rules] : []),
    ])])));

/** What SetApiPrice's `price` says for one endpoint. */
export const priceText = (r: Pick<SellRoute, "method" | "path" | "price">): string => `${methodOf(r)} ${r.path}: ${r.price} USDC`;

export const publishMessage = (a: { account: string; address: string; listing: Listing; deadline: bigint }) => ({
  account: a.account, address: a.address, upstream: a.listing.host, payTo: a.listing.payTo, endpoints: endpointsText(a.listing),
  details: listingDigest(a.listing), statement: SELL_STATEMENT, deadline: a.deadline,
});
