// The whole path in one process: buyer → sell proxy → seller's API, with the real facilitator service (keys, credit check, fee
// ledger) over HTTP and the usual fake chain. Only the chain and the network between the proxy and the seller's API are fake.

import { serve } from "@hono/node-server";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Address } from "viem";
import { createApp } from "../../facilitator/src/app.ts";
import { BillingStore, createBilling, createCredit, DEFAULT_FEE_POLICY, DEFAULT_GATEWAY_FEE, ethUsdSource, type FeeGrantChain } from "@allotrxyz/facilitator-app/billing";
import { createFacilitator, MemorySettlementStore } from "@allotrxyz/facilitator";
import { httpFacilitator, type FacilitatorClient, type SettleRetry } from "@allotrxyz/server";
import { createServerApp } from "../../server/src/app.ts";
import { HEADERS, NETWORK, authorizationTypes, decodeHeader, encodeHeader, gatewayDomain, gatewayExtra, isGatewayRequirement, network, type GatewayApi, type PaymentRequired } from "@allotrxyz/shared";
import { ASSET, FakeChain, FakeWriter, fixture, networks, now, NOW, randomNonce, type AuthOverrides } from "../../../packages/facilitator/test/helpers.ts";
import { createSellApp, type LiveApi, type SellLimits } from "../src/app.ts";
import { readCaller } from "../src/caller.ts";
import { SellConfig, type Feed } from "../src/config.ts";
import { minPrice, readListing, type Listing } from "../src/listing.ts";
import { everyoneMaySell, type SellPlan } from "../src/plan.ts";
import { facilitatorKeyContext, generateSealKeys, readSealPrivateKey, readSealPublicKey, seal, secretContext, unseal } from "../src/seal.ts";
import { ProxyStore } from "../src/store.ts";
import { createTrials } from "../src/trial.ts";
import type { UpstreamFetch } from "../src/upstream.ts";

export const SECRET = "sk-live-0123456789abcdefghij";
export const CALLER_KEY = "caller-key-for-tests-0123456789-0123456789";
export const HOST = "api.weather.example";
export const SHOP = "https://weather.sell.example";
export const KEYS = generateSealKeys();
const PUB = readSealPublicKey(KEYS.publicKey);
const PRIV = readSealPrivateKey(KEYS.privateKey);
const COLLECTOR = "0x00000000000000000000000000000000000000C1" as Address;

export const listingOf = (payTo: Address, over: Partial<Listing> = {}, min?: bigint): Listing =>
  readListing({
    slug: "weather", name: "Weather", description: "Weather and jokes for tests", payTo, place: { in: "header", name: "X-Api-Key" },
    routes: [
      { path: "/weather", upstreamPath: "/api/weather", price: "0.01", description: "The weather in a city", params: [{ name: "city", description: "city name", required: true, example: "istanbul" }] },
      { path: "/joke", upstreamPath: "/api/joke", price: "0.02", description: "A joke", params: [] },
    ],
    ...over,
  }, HOST, min);

export function feedApi(l: Listing, o: { account: string; id: string; facilitatorKey: string; secret?: string }): LiveApi {
  const at = { account: o.account, api: o.id };
  return {
    ...l, state: "live", ...{ id: o.id, account: o.account }, facilitatorKey: seal(o.facilitatorKey, PUB, facilitatorKeyContext(at)),
    routes: l.routes.map((r) => ({ ...r, secret: seal(o.secret ?? SECRET, PUB, secretContext({ ...at, host: l.host, place: l.place, path: r.path, upstreamPath: r.upstreamPath, method: r.method })) })),
  };
}

export type Hit = { url: string; headers: Headers; method: string; body?: string };
export type World = Awaited<ReturnType<typeof world>>;

export async function world(o: {
  upstream?: UpstreamFetch; listing?: Partial<Listing>; plan?: SellPlan; limits?: SellLimits; feeLeft?: bigint; settleRetry?: SettleRetry; seal?: (a: LiveApi) => LiveApi;
  stopped?: () => boolean; // the stop switch (shared/guard.ts)
  trials?: boolean; // the seller's rules are watched first, as in production (trial.ts)
  circle?: GatewayApi; // selling through Circle Gateway is on, with this Circle
  facilitator?: (real: FacilitatorClient) => FacilitatorClient; // what happens between the proxy and the facilitator
} = {}) {
  const buyer = fixture();
  const chain = new FakeChain();
  const writer = new FakeWriter(chain);
  const clock = { t: NOW };
  const fees = new BillingStore(":memory:", { now: () => clock.t });
  const grants = { left: o.feeLeft ?? 5_000_000n };
  const feeChain: FeeGrantChain = {
    collector: COLLECTOR, usdc: ASSET,
    grant: async () => ({ owner: buyer.payTo, agent: COLLECTOR, token: ASSET, revoked: false, expiry: NOW + 99 * 86_400 }),
    available: async () => grants.left, balance: async () => 10n ** 12n, allowance: async () => 10n ** 12n,
  };
  const billing = createBilling({
    store: fees, credit: createCredit({ store: fees, chain: feeChain, fee: DEFAULT_FEE_POLICY, now: () => clock.t * 1000 }), log: () => {},
    receipt: async () => ({ status: "success", gasUsed: 85_684n, effectiveGasPrice: 1_000_000n, l1Fee: 0n }), ethUsd: ethUsdSource({ fixed: 166_810_000_000n }), now: () => clock.t * 1000, ...(o.circle && { gatewayFee: DEFAULT_GATEWAY_FEE }),
  });
  const asked: string[] = []; // what reached the facilitator
  const facilitatorApp = createApp(createFacilitator({ chain, writer, store: new MemorySettlementStore(), networks, now: () => clock.t, ...(o.circle && { gateway: { wallets: { [NETWORK]: gatewayExtra(network).verifyingContract }, api: o.circle } }) }), { billing });
  const server = serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => (asked.push(new URL(r.url).pathname), facilitatorApp.fetch(r)) });
  await new Promise<void>((r) => (server.listening ? r() : server.once("listening", () => r())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  fees.addPayTo("seller", buyer.payTo);
  fees.addFeeGrant("seller", 1n, buyer.payTo);
  const key = fees.createKey("seller", "weather", { sell: true }).secret;
  const listing = listingOf(buyer.payTo, o.listing, minPrice(!!o.circle));
  const api = (o.seal ?? ((a) => a))(feedApi(listing, { account: "seller", id: "api1", facilitatorKey: key }));

  // The seller's own API: our sample API behind an API key
  const hits: Hit[] = [];
  const sample = createServerApp({ verify: async () => { throw new Error("the seller's API asked for a payment"); }, settle: async () => { throw new Error(); } }, buyer.payTo, { upstreamKey: SECRET });
  const seller = { fetch: o.upstream ?? ((u, init) => Promise.resolve(sample.request(u, init))) };
  const store = new ProxyStore(":memory:");
  const feed = { now: { version: "1", apis: [api, { slug: "stopped", state: "off" }] } as Feed, up: true };
  const logs: string[] = [];
  const problems: string[] = [];
  const flagged: string[] = [];
  const config = new SellConfig({ store, now: () => clock.t, log: (m) => logs.push(m), ask: async (v) => { if (!feed.up) throw new Error("down"); return v === feed.now.version ? "same" : feed.now; } });
  await config.refresh();
  const trials = o.trials ? createTrials({ store, now: () => clock.t, log: (m) => logs.push(m) }) : undefined;
  const make = () => createSellApp({
    base: "https://sell.example", config, store, now: () => clock.t, log: (m) => logs.push(m), plan: o.plan ?? everyoneMaySell, problem: (_a, why) => problems.push(why), flagged: (_a, path, word) => flagged.push(`${path} ${word}`), reportTo: "help@example.com",
    open: {
      secret: (a, r) => unseal(r.secret, PRIV, secretContext({ account: a.account, api: a.id, host: a.host, place: a.place, path: r.path, upstreamPath: r.upstreamPath, method: r.method })),
      facilitatorKey: (a) => unseal(a.facilitatorKey, PRIV, facilitatorKeyContext({ account: a.account, api: a.id })),
    },
    facilitatorFor: (apiKey) => (o.facilitator ?? ((f) => f))(httpFacilitator(url, { apiKey })),
    caller: (header, host) => readCaller(CALLER_KEY, header, host, clock.t),
    upstream: (u, init) => { hits.push({ url: u, headers: new Headers(init.headers), method: init.method ?? "GET", ...(init.body ? { body: init.body as string } : {}) }); return seller.fetch(u, init); },
    ...(o.stopped ? { stopped: o.stopped } : {}), ...(trials ? { rules: trials.active, sold: trials.sold } : {}),
    ...(o.limits ? { limits: o.limits } : {}), settleRetry: o.settleRetry ?? { maxMs: 0 }, gateway: !!o.circle,
  });

  let app = make();
  const get = (path: string, init: RequestInit & { host?: string; ip?: string; done?: Promise<unknown> } = {}) => app.fetch(new Request(`${init.host ?? SHOP}${path}`, init), init.ip ?? "203.0.113.7", init.done);
  /** Signs a payment for what the 402 asks, like any x402 client. */
  const sign = async (path: string, auth: AuthOverrides = {}, who = buyer, ask: RequestInit = {}) => {
    const offer = decodeHeader<PaymentRequired>((await get(path, ask)).headers.get(HEADERS.paymentRequired)!);
    const accepted = offer.accepts[0]!;
    const { paymentPayload } = await who.request({ requirements: accepted, auth: { to: accepted.payTo as Address, value: accepted.amount, ...auth } });
    return encodeHeader({ ...paymentPayload, accepted, resource: offer.resource, ...(offer.extensions ? { extensions: offer.extensions } : {}) });
  };
  const buy = async (path: string, init: RequestInit & { host?: string; ip?: string; done?: Promise<unknown>; auth?: AuthOverrides; who?: typeof buyer } = {}) => {
    const header = await sign(path, init.auth, init.who);
    return get(path, { ...init, headers: { ...(init.headers as Record<string, string>), [HEADERS.paymentSignature]: header } });
  };
  /** Asks for the price with this body, then pays with the same one. */
  const post = async (path: string, body: unknown, init: RequestInit & { ip?: string; auth?: AuthOverrides; who?: typeof buyer } = {}) => {
    const ask = { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { "content-type": "application/json" } };
    const header = await sign(path, init.auth, init.who, ask);
    return get(path, { ...init, ...ask, headers: { ...ask.headers, [HEADERS.paymentSignature]: header } });
  };
  /** Pays from the buyer's balance at Circle: the second offer. */
  const buyThroughCircle = async (path: string, sent: (init: RequestInit) => void = () => {}) => {
    const offer = decodeHeader<PaymentRequired>((await get(path)).headers.get(HEADERS.paymentRequired)!);
    const accepted = offer.accepts.find(isGatewayRequirement)!;
    const authorization = { from: buyer.payer.address, to: accepted.payTo, value: accepted.amount, validAfter: "0", validBefore: String(clock.t + accepted.maxTimeoutSeconds), nonce: randomNonce() };
    const signature = await buyer.payer.signTypedData({
      domain: gatewayDomain(network), types: authorizationTypes, primaryType: "TransferWithAuthorization",
      message: { ...authorization, to: accepted.payTo as Address, value: BigInt(authorization.value), validAfter: 0n, validBefore: BigInt(authorization.validBefore) },
    });
    const init = { headers: { [HEADERS.paymentSignature]: encodeHeader({ x402Version: 2, accepted, payload: { signature, authorization }, resource: offer.resource }) } };
    sent(init);
    return get(path, init);
  };
  return {
    get app() {
      return app;
    },
    /** The process ends without a word and a new one starts with the same database. */
    restart: () => void (app = make()),
    buyer, chain, writer, clock, fees, grants, asked, hits, logs, problems, flagged, store, config, feed, listing, api, seller, get, sign, buy, post, buyThroughCircle,
    settles: () => asked.filter((p) => p === "/settle").length,
    /** Nobody was charged: nothing was sent to the chain, nothing entered the fee ledger or the sales counter. */
    untouched: () => writer.sent.length === 0 && fees.listCharges("seller").length === 0 && store.month("seller", clock.t).calls === 0,
    close: () => new Promise((r) => { server.close(r); (server as Server).closeAllConnections(); }),
  };
}
export { NOW, now, fixture };
