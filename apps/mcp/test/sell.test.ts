// Selling without code, the panel's side (sell.ts, sell-panel.ts), tried as its attackers would: a seller who wants to sell what
// isn't theirs, someone holding a stolen panel session, someone who reads the database or the proxy's list.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { verifyTypedData, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { BillingStore, createCredit, DEFAULT_FEE_POLICY, DEFAULT_SELL_FEE } from "@allotrxyz/facilitator-app/billing";
import { listingDigest, placeText, priceText, publishMessage, readListing, type Listing } from "@allotrxyz/sell-proxy/listing";
import { facilitatorKeyContext, generateSealKeys, readSealPrivateKey, readSealPublicKey, secretContext, unseal } from "@allotrxyz/sell-proxy/seal";
import { useWords } from "@allotrxyz/sell-proxy/scan";
import type { TryRequest } from "@allotrxyz/sell-proxy/try";
import type { UpstreamFetch } from "@allotrxyz/sell-proxy/upstream";
import { openMcpDatabase } from "../src/sqlite.ts";
import { AccountService } from "../src/accounts.ts";
import { AesGcmVault } from "../src/keys.ts";
import { Sessions } from "../src/login.ts";
import { OAuthServer } from "../src/oauth.ts";
import { SESSION_COOKIE } from "../src/oauth-http.ts";
import { decisionDomain } from "../src/approvals.ts";
import { mountPanel, walletTypes, type WalletAction } from "../src/panel-http.ts";
import { mountSellInternal } from "../src/sell-panel.ts";
import { sellProxy } from "../src/facilitator-proxy.ts";
import { RegionGate } from "../src/regions.ts";
import { SellService, stateOf } from "../src/sell.ts";
import { SellerDirectory, localDirectorySource, withNoCode } from "../src/directory.ts";
import { mountPublicDirectory } from "../src/directory-panel.ts";
import { createLookalikeWatch } from "../src/lookalike-watch.ts";
import { createFlagMail } from "../src/flag-mail.ts";
import type { Reputation } from "../src/reputation.ts";
import type { SiweService } from "../src/siwe.ts";
import { forwarded } from "../../sell-proxy/src/app.ts";
import { KEYS as PROXY_KEYS, SECRET as WORLD_SECRET, world } from "../../sell-proxy/test/helpers.ts";

useWords({ urgent: ["red flag"], other: ["blue flag"] }); // our own list isn't in the repository (scan.ts)

const ORIGIN = "http://localhost:5174";
const T0 = 1_800_000_000;
const KEY = "sk-live-0123456789abcdefghij";
const HOST = "api.weather.example";
const INTERNAL = "i".repeat(40);
const domain = decisionDomain(84532);
const wallet = () => privateKeyToAccount(generatePrivateKey());

type Api = { state: string; listing: Listing; address: string; warnings: Record<string, string[]>; hasKey: boolean; problem: { why: string } | null; review: string; id: string };

function world1(o: { base?: string; path?: string; billingPath?: string; blocked?: () => boolean; circle?: { smart: boolean } } = {}) {
  const clock = { t: T0 };
  const now = () => clock.t;
  const db = openMcpDatabase(o.path ?? ":memory:", { now });
  const accounts = new AccountService(db.accounts, new AesGcmVault("55".repeat(32)));
  const sessions = new Sessions({ store: db.auth, now });
  const billing = new BillingStore(o.billingPath ?? ":memory:", { now });
  const keys = generateSealKeys();
  const priv = readSealPrivateKey(keys.privateKey);
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const answers = { api: (async (url, init) => {
    calls.push({ url, headers: init.headers as Record<string, string> });
    return (init.headers as Record<string, string>)["x-api-key"] === KEY ? Response.json({ temp: 21 }) : Response.json({ error: "no" }, { status: 401 });
  }) as UpstreamFetch };
  const fetched: { answer?: () => Response; dns?: string; share?: bigint } = {}; // instead of what `files` and `txt` say
  const files = new Map<string, unknown>(), txt = new Map<string, string[][]>();
  const routes: string[] = []; // our public catalog, as the service changes it
  const tries: TryRequest[] = []; // what the proxy was asked to call for an admin
  const urgentMails: string[] = [];
  const mails: string[] = [], texts: string[] = [], sellerMails: string[] = [], logs: string[] = [];
  const sell = new SellService({
    store: db.sell, billing, feePolicy: DEFAULT_SELL_FEE, base: o.base ?? "https://sell.example", sealKey: readSealPublicKey(keys.publicKey), now, log: (m) => logs.push(m),
    upstream: (u, i) => answers.api(u, i),
    fetchFile: async (url) => { if (fetched.answer) return fetched.answer(); const f = files.get(new URL(url).hostname); if (!f) throw new Error("connect ECONNREFUSED"); return Response.json(f); },
    resolveTxt: async (name) => { if (fetched.dns) throw Object.assign(new Error("dns"), { code: fetched.dns }); const r = txt.get(name); if (!r) throw new Error("ENOTFOUND"); return r; },
    ...(o.circle && { gateway: { isSmartWallet: async () => o.circle!.smart } }),
    largestSaleShare: async () => { if (fetched.share === undefined) throw new Error("rpc"); return fetched.share; },
    catalog: { takeDown: (_a, origin) => routes.push(`down ${origin}`), bringBack: (_a, origin) => routes.push(`back ${origin}`) },
    ownHosts: ["allotr.xyz", "allotr-mainnet.fly.dev"], notifyAdmins: (s, text, o) => { mails.push(s); texts.push(text); if (o?.urgent) urgentMails.push(text); }, alikes: () => watch.listings(), notifySeller: (_a, s) => sellerMails.push(s),
    tryOut: async (r) => (tries.push(r), { ok: true, text: "{}", cut: false }),
  });
  const admins: string[] = [];
  const watch = createLookalikeWatch({ ours: ["allotr.xyz"], sellers: () => sell.addresses(), directory: db.directory, notify: () => {}, log: () => {}, now });
  const app = new Hono();
  // Warnings on sellers (reputation.ts), with the emails about them
  const flagMails: { to: string; subject: string; text: string; url: string }[] = [], emails = new Map<string, string>();
  const directory = new SellerDirectory({ store: db.directory, fetch: async () => new Response("", { status: 404 }), verify: async () => false });
  const reputation: Reputation = db.reputation({ now, notify: (f) => flagMail.flagged(f), answered: (f, d, a) => flagMail.answered(f, d, a) });
  const flagMail = createFlagMail({
    directory, sell, evidence: (f) => reputation.evidence(f.kind, f.value), emailOf: (a) => emails.get(a), publicUrl: ORIGIN, log: (m) => logs.push(m),
    send: async (to, m) => flagMails.push({ to, subject: m.subject, text: m.paragraphs.join(" "), url: m.url }),
  });
  mountPanel(app, {
    directory, reputation, notifyAdmins: (s) => mails.push(s),
    sessions, accounts, oauth: new OAuthServer({ store: db.auth, issuer: ORIGIN, resource: `${ORIGIN}/mcp` }), siwe: {} as SiweService, chainId: 84532, origins: [ORIGIN],
    globalKv: db.storesFor("_global").kv, grants: async () => [], sell, now, admins: () => admins, log: (m) => logs.push(m),
    facilitator: { store: billing, url: "https://facilitator.example", reader: { collector: wallet().address } as never,
      credit: createCredit({ store: billing, chain: { collector: wallet().address } as never, fee: DEFAULT_FEE_POLICY }) },
    ...(o.blocked ? { region: { gate: new RegionGate({ ip: { country: () => (o.blocked!() ? "TR" : "DE") } as never, kv: (a) => db.storesFor(a).kv, now }), clientIp: () => "1.2.3.4" } } : {}),
    verifyWallet: (address, action, message, signature) => verifyTypedData({ address, domain, types: walletTypes, primaryType: action, message: message as never, signature }),
  });
  mountSellInternal(app, sell, INTERNAL, () => {}, (c) => !!c.req.header("fly-client-ip"));

  const user = (o2: { admin?: boolean } = {}) => {
    const w = wallet();
    const id = accounts.signInWithWallet(w.address).account.id;
    const s = sessions.create(id);
    if (o2.admin) admins.push(id);
    const req = async (path: string, json?: unknown, headers: Record<string, string> = {}) => {
      const r = await app.request(path, {
        method: json === undefined ? "GET" : "POST",
        headers: { origin: ORIGIN, cookie: `${SESSION_COOKIE}=${s.token}`, "x-csrf-token": s.csrf, ...(json !== undefined ? { "content-type": "application/json" } : {}), ...headers },
        ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
      });
      return { status: r.status, body: (await r.json()) as Record<string, any> };
    };
    /** Signs like the panel does and posts. `wrong` changes the signed message only. */
    const act = async (path: string, action: WalletAction, message: Record<string, unknown>, body: Record<string, unknown>, by: PrivateKeyAccount = w) => {
      const deadline = BigInt(clock.t + 600);
      const signature = await by.signTypedData({ domain, types: walletTypes, primaryType: action, message: { ...message, deadline } as never });
      const sent = { ...body, signer: by.address, signature, deadline: String(deadline) };
      return { ...(await req(path, sent)), sent };
    };
    const raw = (over: Partial<Listing> = {}) => ({
      slug: "weather", name: "Weather", description: "Weather for tests, by the hour", host: HOST, payTo: w.address, place: { in: "header", name: "X-Api-Key" },
      routes: [{ path: "/weather", upstreamPath: "/v1/weather", price: "0.05", description: "The weather in a city", params: [{ name: "city", description: "", required: true, example: "istanbul" }] }], ...over,
    }) as Listing;
    const publish = async (over: Partial<Listing> = {}, secret: string | undefined = KEY, signedAs?: Partial<Listing>, by?: PrivateKeyAccount) => {
      const l = raw(over);
      const shown = readListing(raw(signedAs ?? over), (signedAs ?? l).host ?? l.host, sell.minPrice);
      const { deadline: _d, ...message } = publishMessage({ account: id, address: sell.addressOf(shown.slug), listing: shown, deadline: 0n });
      return act("/api/sell/publish", "PublishApi", message, { listing: l, ...(secret ? { secret } : {}) }, by);
    };
    const fileOn = (host: string) => files.set(host, { allotr: 1, account: id, payTo: [w.address], serviceName: "x", description: "" });
    const ready = async (host = HOST) => {
      billing.addPayTo(id, w.address);
      fileOn(host);
      return req("/api/sell/prove", { host, how: "file" });
    };
    const mine = async () => (await req("/api/sell")).body.api as Api | null;
    return { w, id, req, act, raw, publish, ready, mine, fileOn, session: s };
  };
  const admin = user({ admin: true });
  const review = async (account: string, action: "approve" | "stop", introRate = true, note = "") => {
    const a = sell.store.get(account)!;
    const m = { api: a.id, details: listingDigest(a.listing), action, introRate, note };
    return admin.act("/api/admin/sell/review", "ReviewApi", m, { id: a.id, digest: m.details, action, introRate, note });
  };
  const feed = async (headers: Record<string, string> = { authorization: `Bearer ${INTERNAL}` }) => app.request("/internal/sell/feed", { headers });
  return { directory, reputation, flagMails, emails, tries, app, db, accounts, billing, sell, routes, fetched, clock, calls, answers, files, txt, mails, texts, urgentMails, sellerMails, logs, user, admin, review, feed, priv };
}
const errorOf = (r: { status: number; body: Record<string, any> }) => `${r.status} ${r.body.code}`;

test("rules for the answers: the publish test holds the API to them, and the proxy gets them with the listing", async () => {
  const w = world1();
  const s = w.user();
  await s.ready();
  const route = s.raw().routes[0]!;
  const withRules = (rules: unknown) => ({ routes: [{ ...route, rules }] }) as never;
  const broken = await s.publish(withRules([{ kind: "has", at: "wind.speed", type: "number" }]));
  assert.equal(errorOf(broken), "400 sell_test_rules");
  assert.deepEqual(broken.body.params, { path: "/weather", field: "wind.speed" });
  const ok = await s.publish(withRules([{ kind: "range", at: "temp", min: -90, max: 60 }]));
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  await w.review(s.id, "approve");
  const feed = (await (await w.feed()).json()) as { apis: { routes: { rules?: unknown }[] }[] };
  assert.deepEqual(feed.apis[0]!.routes[0]!.rules, [{ kind: "range", at: "temp", min: -90, max: 60 }]);
  // What was signed covers the rules
  const other = await s.publish(withRules([{ kind: "range", at: "temp", min: -90, max: 60 }]), undefined, withRules([]));
  assert.equal(errorOf(other), "400 signature_unverified");
});

test("a seller proves the address, tests, publishes; it sells only after an admin approves", async () => {
  const w = world1();
  const s = w.user();
  assert.equal((await s.ready()).status, 200);
  const t = await s.req("/api/sell/test", { host: HOST, upstreamPath: "/v1/weather", place: { in: "header", name: "X-Api-Key" }, secret: KEY, params: [{ name: "city", example: "izmir" }] });
  assert.deepEqual(t.body, { status: "ok", sample: '{"temp":21}', open: false, rules: [{ kind: "range", at: "temp", min: -130, max: 350 }] });
  assert.equal(w.calls[0]!.url, `https://${HOST}/v1/weather?city=izmir`);

  const p = await s.publish();
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(p.body.api.state, "pending");
  assert.equal(p.body.api.address, "https://weather.sell.example");
  assert.equal(w.mails.length, 1);
  const off = (await (await w.feed()).json()) as { version: string; apis: { state: string }[] };
  assert.deepEqual(off.apis, [{ slug: "weather", state: "off" }]);

  assert.equal((await w.review(s.id, "approve")).status, 200);
  assert.equal((await s.mine())!.state, "live");
  assert.equal(w.sellerMails.length, 1);
  const feed = (await (await w.feed()).json()) as { version: string; apis: any[] };
  const live = feed.apis[0];
  assert.equal(live.state, "live");
  // The list opens with the proxy's key only, and for this place only
  const at = { account: s.id, api: live.id, host: HOST, place: live.place, path: "/weather", upstreamPath: "/v1/weather" };
  assert.equal(unseal(live.routes[0].secret, w.priv, secretContext(at)), KEY);
  assert.throws(() => unseal(live.routes[0].secret, w.priv, secretContext({ ...at, host: "evil.example" })));
  assert.equal(w.billing.findActiveKey(unseal(live.facilitatorKey, w.priv, facilitatorKeyContext({ account: s.id, api: live.id })))?.sell, true);
  assert.equal((await w.feed({ authorization: `Bearer ${INTERNAL}`, "if-none-match": `"${feed.version}"` })).status, 304);
  const page = (await s.req("/api/sell")).body;
  assert.equal(page.terms.bps, 100);
  assert.deepEqual(page.settlementFee, { min: "1000", usual: "1000" });
  // The largest sale the fee grant covers: at this seller's rate; not known without a grant or when the chain can't be read
  assert.equal(page.largestSale, null);
  w.fetched.share = 998_000n;
  assert.equal((await s.req("/api/sell")).body.largestSale, null);
  w.billing.addFeeGrant(s.id, 7n, s.w.address);
  assert.equal((await s.req("/api/sell")).body.largestSale, "99800000"); // 1%
  delete w.fetched.share;
  assert.equal((await s.req("/api/sell")).body.largestSale, null);
});

test("nothing readable of a key is stored, listed, logged or answered", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sell-"));
  const w = world1({ path: join(dir, "m.db") });
  const s = w.user();
  await s.ready();
  const p = await s.publish();
  await w.review(s.id, "approve");
  const everything = [p.body, (await s.req("/api/sell")).body, (await w.admin.req("/api/admin/sell")).body, await (await w.feed()).text(), w.logs].map((x) => JSON.stringify(x)).join("\n");
  assert.ok(!everything.includes(KEY));
  assert.ok(!everything.includes("ml-kem") && !JSON.stringify(p.body).includes("secrets") && !JSON.stringify(p.body).includes("keySealed"));
  const raw = new DatabaseSync(join(dir, "m.db"));
  const rows = JSON.stringify(raw.prepare("SELECT * FROM sell_apis").all());
  assert.ok(rows.includes("weather") && !rows.includes(KEY) && !rows.includes(Buffer.from(KEY).toString("base64").slice(0, 20)));
});

test("an endpoint that takes POST: tested with the body buyers' calls will have, and a key given for GET isn't used for it", async () => {
  const w = world1();
  const s = w.user();
  await s.ready();
  const sent: { url: string; method?: string; body?: unknown; key: string }[] = [];
  w.answers.api = async (url, init) => {
    const key = (init.headers as Record<string, string>)["x-api-key"]!;
    sent.push({ url, method: init.method, body: init.body, key });
    return key === KEY ? Response.json({ temp: 21, city: "istanbul" }) : Response.json({ error: "no" }, { status: 401 });
  };
  const input = (name: string, example: string, over: object = {}) => ({ name, description: "", required: false, example, ...over });
  const params = [input("city", "istanbul", { required: true }), input("days", "3", { type: "number" }), input("tier", "basic", { fixed: true })];
  const post = { ...s.raw().routes[0]!, method: "POST" as const, params } as never;
  const body = '{"city":"istanbul","days":3,"tier":"basic"}';

  // The button in the form
  const ask = (over: object = {}) => s.req("/api/sell/test", { host: HOST, method: "POST", upstreamPath: "/v1/weather", place: { in: "header", name: "X-Api-Key" }, secret: KEY, params, ...over });
  const tried = await ask();
  assert.equal(tried.status, 200, JSON.stringify(tried.body));
  assert.ok((tried.body.rules as { kind: string; param?: string }[]).some((r) => r.kind === "echo" && r.param === "city"));
  assert.deepEqual(sent.map((x) => [x.method, x.url, x.body]), [1, 2].map(() => ["POST", `https://${HOST}/v1/weather`, body]));
  assert.notEqual(sent[1]!.key, KEY);
  assert.equal(errorOf(await ask({ params: [input("days", "three", { type: "number" })] })), "400 sell_input_example");
  // The key belongs in its own field, sealed; anywhere else it would be stored readable
  sent.length = 0;
  assert.equal(errorOf(await ask({ params: [input("auth", KEY, { fixed: true })] })), "400 sell_key_in_listing");
  assert.equal(errorOf(await s.publish({ routes: [{ ...(post as object), params: [input("auth", KEY, { fixed: true })] }] } as never)), "400 sell_key_in_listing");
  assert.equal(errorOf(await s.publish({ description: `Weather, call it with ${KEY}` })), "400 sell_key_in_listing");
  assert.equal(sent.length, 0);

  // On sale with GET; the same address with POST needs the key again and a new look
  assert.equal((await s.publish()).status, 200);
  await w.review(s.id, "approve");
  assert.equal(errorOf(await s.publish({ routes: [post] }, "")), "400 sell_secret_needed");
  const done = await s.publish({ routes: [post] });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal((done.body.api as Api).state, "pending");
  const a = w.sell.store.get(s.id)!;
  const at = { account: s.id, api: a.id, host: HOST, place: a.listing.place, path: "/weather", upstreamPath: "/v1/weather" };
  assert.equal(unseal(a.secrets["/weather"]!, w.priv, secretContext({ ...at, method: "POST" })), KEY);
  assert.throws(() => unseal(a.secrets["/weather"]!, w.priv, secretContext(at)));
  // What was signed names the method, and a fixed value changed after signing isn't what was signed
  assert.match(done.sent && publishMessage({ account: s.id, address: "x", listing: a.listing, deadline: 0n }).endpoints, /^POST \/weather: 0\.05 USDC$/);
  assert.equal(errorOf(await s.publish({ routes: [{ ...(post as object), params: [params[0], params[1], input("tier", "pro", { fixed: true })] }] } as never, KEY, { routes: [post] })), "400 signature_unverified");

  // The admin sees and tries exactly this call; the proxy gets it with the list
  assert.equal((await w.admin.req("/api/admin/sell/try", { id: a.id, path: "/weather" })).status, 200);
  assert.deepEqual([w.tries[0]!.body, w.tries[0]!.query], [body, [["city", "istanbul"], ["days", "3"]]]);
  await w.review(s.id, "approve");
  const feed = (await (await w.feed()).json()) as { apis: { routes: { method?: string; params: object[] }[] }[] };
  assert.equal(feed.apis[0]!.routes[0]!.method, "POST");
  assert.deepEqual(feed.apis[0]!.routes[0]!.params, a.listing.routes[0]!.params);
  // Its price is signed with the method too
  w.clock.t += 61;
  const price = (text: string) => s.act("/api/sell/price", "SetApiPrice", { account: s.id, address: "https://weather.sell.example", price: text }, { path: "/weather", price: "0.09" });
  assert.equal(errorOf(await price("GET /weather: 0.09 USDC")), "400 signature_unverified");
  assert.equal((await price("POST /weather: 0.09 USDC")).status, 200);
  // A new key is tried with the body and sealed for POST
  sent.length = 0;
  const l = w.sell.store.get(s.id)!.listing;
  const fresh = await s.act("/api/sell/secret", "SetApiSecret", { account: s.id, upstream: l.host, sentIn: placeText(l.place) }, { secret: KEY });
  assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
  assert.equal(sent[0]!.body, body);
  assert.equal(unseal(w.sell.store.get(s.id)!.secrets["/weather"]!, w.priv, secretContext({ ...at, method: "POST" })), KEY);
});

test("a stolen panel session changes nothing: every change needs a linked wallet, once, for exactly what was shown", async () => {
  const w = world1();
  const s = w.user();
  await s.ready();
  await s.publish();
  await w.review(s.id, "approve");
  const thief = wallet();
  const before = JSON.stringify(w.sell.store.get(s.id));
  const evil = wallet().address;
  w.billing.addPayTo(s.id, evil); // even with another address allowed

  assert.equal(errorOf(await s.publish({ payTo: evil }, KEY, undefined, thief)), "400 signer_not_linked");
  assert.equal(errorOf(await s.publish({ payTo: evil }, KEY, {})), "400 signature_unverified"); // the owner signed something else
  const plain = await s.req("/api/sell/publish", { listing: s.raw({ payTo: evil }), secret: KEY, deadline: String(T0 + 60) });
  assert.equal(errorOf(plain), "400 signer_required");
  for (const [path, body] of [["price", { path: "/weather", price: "0.01" }], ["secret", { secret: KEY }], ["pause", {}], ["resume", {}], ["delete", {}]] as const)
    assert.equal(errorOf(await s.req(`/api/sell/${path}`, { ...body, deadline: String(T0 + 60) })), "400 signer_required", path);
  assert.equal(JSON.stringify(w.sell.store.get(s.id)), before);

  // A signature that was seen once (a log, a screen recording) is worthless afterwards, and before its deadline too
  const price = { account: s.id, address: "https://weather.sell.example", price: priceText({ path: "/weather", price: "0.09" }) };
  const ok = await s.act("/api/sell/price", "SetApiPrice", price, { path: "/weather", price: "0.09" });
  assert.equal(ok.body.api.listing.routes[0].price, "0.09");
  assert.equal(ok.body.api.state, "live"); // a price needs no new review
  await s.act("/api/sell/price", "SetApiPrice", { ...price, price: priceText({ path: "/weather", price: "0.2" }) }, { path: "/weather", price: "0.2" });
  assert.equal(errorOf(await s.req("/api/sell/price", ok.sent)), "400 signature_used");
  assert.equal(errorOf(await s.req("/api/sell/price", { ...ok.sent, price: "0.01" })), "400 signature_unverified");
  assert.equal((await s.mine())!.listing.routes[0]!.price, "0.2");
  // The signature works on the owner's account only, and without the CSRF token nothing does
  const other = w.user();
  await other.ready("api.other.example");
  assert.equal(errorOf(await other.req("/api/sell/pause", ok.sent)), "409 sell_state");
  assert.equal((await s.req("/api/sell/test", {}, { "x-csrf-token": "x" })).status, 403);
  assert.equal((await s.req("/api/sell/test", {}, { origin: "https://evil.example" })).status, 403);
});

test("the key can't be pointed at another server: a new host, endpoint or place needs it typed again", async () => {
  const w = world1();
  const s = w.user();
  await s.ready();
  await s.publish();
  await w.review(s.id, "approve");
  const route = s.raw().routes[0]!;
  await s.ready("evil.example"); // even an address the account can prove
  for (const over of [{ host: "evil.example" }, { place: { in: "header", name: "X-Other" } }, { routes: [{ ...route, upstreamPath: "/v1/echo" }] }, { routes: [{ ...route, path: "/w2" }] }] as Partial<Listing>[])
    assert.equal(errorOf(await s.publish(over, "")), "400 sell_secret_needed", JSON.stringify(over));
  assert.equal(errorOf(await s.publish({ host: "nobody.example" }, KEY)), "400 sell_not_proven");
  // Words only: the stored key stays, and the admin looks again
  const p = await s.publish({ description: "Weather for tests, by the minute" }, "");
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(p.body.api.state, "pending");
  assert.equal(p.body.api.hasKey, true);
});

test("a seller can't sell from an address that isn't theirs, that is ours, or that someone else sells from", async () => {
  const w = world1();
  const s = w.user(), other = w.user();
  w.billing.addPayTo(s.id, s.w.address);
  other.fileOn("api.bank.example");
  assert.equal(errorOf(await s.req("/api/sell/prove", { host: "api.bank.example", how: "file" })), "400 sell_proof_missing");
  assert.equal(errorOf(await s.req("/api/sell/prove", { host: "api.none.example", how: "file" })), "400 file_unreachable");
  assert.equal(errorOf(await s.req("/api/sell/test", { host: "api.bank.example", upstreamPath: "/", place: { in: "header", name: "X-Api-Key" }, secret: KEY })), "400 sell_not_proven");
  for (const host of ["app.allotr.xyz", "allotr.xyz.", "https://Facilitator.ALLOTR.xyz/", "allotr-mainnet.fly.dev", "weather.sell.example", "sell.example"]) {
    s.fileOn(host);
    assert.equal(errorOf(await s.req("/api/sell/prove", { host, how: "file" })), "400 sell_host_own", host);
  }
  for (const host of ["127.0.0.1", "[::1]", "10.0.0.8", "localhost", "db.internal", "2130706433", "0x7f.1", "api.x.example:8080", "user@api.x.example", "api.x.example/admin"]) {
    w.clock.t += 60;
    assert.equal((await s.req("/api/sell/prove", { host, how: "file" })).status, 400, host);
  }
  w.clock.t += 120;

  // DNS: the exact record, and never on a host whose DNS belongs to a hosting company
  const rec = SellService.dnsRecord("api.dns.example", s.id);
  w.txt.set(rec.name, [["something else"], ["allotr-account=", s.id]]);
  assert.equal((await s.req("/api/sell/prove", { host: "api.dns.example", how: "dns" })).status, 200);
  assert.equal(errorOf(await other.req("/api/sell/prove", { host: "api.dns.example", how: "dns" })), "400 sell_proof_missing");
  w.txt.set("_allotr.mine.vercel.app", [[rec.value]]);
  assert.equal(errorOf(await s.req("/api/sell/prove", { host: "mine.vercel.app", how: "dns" })), "400 sell_proof_shared");
  w.txt.set("_allotr.shop.co.uk", [[rec.value]]);
  assert.equal((await s.req("/api/sell/prove", { host: "shop.co.uk", how: "dns" })).status, 200);

  await s.ready();
  assert.equal((await s.publish()).status, 200);
  await other.ready("api.other.example");
  other.fileOn(HOST);
  assert.equal(errorOf(await other.req("/api/sell/prove", { host: HOST, how: "file" })), "409 sell_host_taken");
  assert.equal(errorOf(await other.publish({ host: "api.other.example" })), "409 sell_slug_taken");
  assert.equal(errorOf(await s.publish({ slug: "weather2" })), "400 sell_slug_fixed");
  assert.equal(errorOf(await s.publish({ payTo: other.w.address })), "400 sell_pay_to");
});

test("a key any answer could contain is refused before it is used anywhere: test call, publishing, new key", async () => {
  const w = world1();
  const s = w.user();
  await s.ready();
  const place = { in: "header", name: "X-Api-Key" } as const;
  assert.equal(errorOf(await s.req("/api/sell/test", { host: HOST, upstreamPath: "/v1", place, secret: "weather1", params: [] })), "400 sell_secret_weak");
  assert.equal(errorOf(await s.publish({}, "password12345")), "400 sell_secret_weak");
  assert.equal(w.calls.length, 0);
  await s.publish();
  const m = { account: s.id, upstream: HOST, sentIn: placeText(place) };
  assert.equal(errorOf(await s.act("/api/sell/secret", "SetApiSecret", m, { secret: `Basic ${Buffer.from("admin:response").toString("base64")}` })), "400 sell_secret_weak");
});

test("test calls at publish: a wrong key, HTML, a key in the answer or a redirect is refused before anything is stored", async () => {
  const w = world1();
  const s = w.user();
  await s.ready();
  const cases: [() => Response, string][] = [
    [() => new Response("no", { status: 401 }), "400 sell_test_key"],
    [() => new Response("{}", { status: 400 }), "400 sell_test_input"],
    [() => new Response("{}", { status: 404 }), "400 sell_test_missing"],
    [() => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } }), "400 sell_test_status"],
    [() => new Response("<h1>hi</h1>", { headers: { "content-type": "text/html" } }), "400 sell_test_json"],
    [() => Response.json({ youSent: KEY }), "400 sell_test_leak"],
    [() => Response.json([]), "400 sell_test_empty"],
    [() => Response.json({ error: "no such city" }), "400 sell_test_error_only"],
    [() => { throw new Error("connect ECONNREFUSED 10.0.0.1:443"); }, "400 sell_test_unreachable"],
  ];
  for (const [answer, code] of cases) {
    w.clock.t += 60;
    w.answers.api = async () => answer();
    const r = await s.publish();
    assert.equal(errorOf(r), code);
    assert.ok(!JSON.stringify(r.body).includes("10.0.0.1"));
  }
  assert.equal(await s.mine(), null);
  // An API that answers anybody, and one that talks about what we don't sell: allowed to ask, but the admin sees it
  w.clock.t += 60;
  w.answers.api = async () => Response.json({ topic: "sports betting odds" });
  assert.deepEqual((await s.publish()).body.api.warnings, { "/weather": ["open", "restricted_answer"] });
  w.clock.t += 60;
  assert.equal(errorOf(await s.req("/api/sell/publish", { listing: s.raw({ name: "Casino" }), secret: KEY })), "400 sell_restricted");
});

test("an admin's stop is final: the key is revoked at once and neither publishing nor deleting gets around it", async () => {
  const w = world1();
  const s = w.user();
  await s.ready();
  await s.publish();
  assert.equal(errorOf(await s.req("/api/admin/sell")), "404 bad_request");
  const a = w.sell.store.get(s.id)!;
  const m = { api: a.id, details: listingDigest(a.listing), action: "approve", introRate: true, note: "" };
  assert.equal(errorOf(await s.act("/api/admin/sell/review", "ReviewApi", m, { id: a.id, digest: m.details, action: "approve", introRate: true })), "404 bad_request");
  await w.review(s.id, "approve");
  const sellKey = w.billing.listKeys(s.id).find((k) => k.sell)!;
  // The seller can't touch the key that makes these sales ours to charge: it isn't in the list and can't be revoked there
  assert.deepEqual((await s.act("/api/facilitator/keys/revoke", "RevokeApiKey", { account: s.id, keyId: sellKey.id }, { keyId: sellKey.id })).body.code, "key_not_found");

  assert.equal((await w.review(s.id, "stop", true, "complaint")).status, 200);
  assert.ok(w.billing.listKeys(s.id).find((k) => k.id === sellKey.id)!.revokedAt);
  assert.equal((await s.mine())!.state, "stopped");
  assert.equal(errorOf(await s.publish()), "403 sell_stopped");
  const address = { account: s.id, address: "https://weather.sell.example" };
  assert.equal((await s.act("/api/sell/delete", "DeleteApi", address, {})).status, 200); // their key is erased…
  assert.equal(w.sell.store.get(s.id)!.review, "stopped"); // …the stop isn't
  assert.deepEqual(w.sell.store.get(s.id)!.secrets, {});
  w.clock.t += 60;
  assert.equal(errorOf(await s.publish()), "403 sell_stopped");
  // Approved again: off until the seller types the key again
  await w.review(s.id, "approve");
  assert.equal(((await (await w.feed()).json()) as any).apis[0].state, "off");
  assert.equal(errorOf(await s.act("/api/sell/resume", "SetApiSelling", { ...address, selling: true }, {})), "400 sell_secret_needed");
});

test("an approval is for the listing the admin saw", async () => {
  const w = world1();
  const s = w.user();
  await s.ready();
  await s.publish();
  const seen = w.sell.store.get(s.id)!;
  await s.publish({ description: "Something else entirely, after the look" });
  const m = { api: seen.id, details: listingDigest(seen.listing), action: "approve", introRate: true, note: "" };
  const r = await w.admin.act("/api/admin/sell/review", "ReviewApi", m, { id: seen.id, digest: m.details, action: "approve", introRate: true });
  assert.equal(errorOf(r), "409 sell_state");
  assert.equal((await s.mine())!.state, "pending");
});

test("pause, resume, new key, delete; the address name stays with the account", async () => {
  const w = world1();
  const s = w.user();
  await s.ready();
  await s.publish();
  await w.review(s.id, "approve");
  const address = { account: s.id, address: "https://weather.sell.example" };
  const feedState = async () => ((await (await w.feed()).json()) as any).apis[0]?.state;
  assert.equal((await s.act("/api/sell/pause", "SetApiSelling", { ...address, selling: false }, {})).body.api.state, "paused");
  assert.equal(await feedState(), "off");
  assert.equal((await s.act("/api/sell/resume", "SetApiSelling", { ...address, selling: true }, {})).body.api.state, "live");
  assert.equal(await feedState(), "live");
  const newKey = "sk-live-another-key-000000";
  w.answers.api = async (_u, i) => ((i.headers as Record<string, string>)["x-api-key"] === newKey ? Response.json({ a: 1 }) : Response.json({}, { status: 403 }));
  const m = { account: s.id, upstream: HOST, sentIn: placeText({ in: "header", name: "X-Api-Key" }) };
  assert.equal(errorOf(await s.act("/api/sell/secret", "SetApiSecret", m, { secret: KEY })), "400 sell_test_key");
  assert.equal((await s.act("/api/sell/secret", "SetApiSecret", m, { secret: newKey })).status, 200);
  assert.equal((await s.act("/api/sell/delete", "DeleteApi", address, {})).body.api, null);
  assert.equal(await feedState(), undefined);
  assert.ok(w.billing.listKeys(s.id).every((k) => k.revokedAt));
  const other = w.user();
  await other.ready("api.other.example");
  assert.equal(errorOf(await other.publish({ host: "api.other.example" })), "409 sell_slug_taken");
});

test("an address name is only held by a listing that waits: deleted or turned down it is free, approved it is theirs for good", async () => {
  const w = world1();
  const squatter = w.user(), owner = w.user(), third = w.user();
  await squatter.ready("api.squatter.example");
  await owner.ready();
  await third.ready("api.third.example");
  const theirs = { host: "api.squatter.example" }, address = { account: squatter.id, address: "https://weather.sell.example" };
  assert.equal((await squatter.publish(theirs)).status, 200);
  const st = async (u: typeof owner) => { const b = (await u.req("/api/sell")).body; return [b.slug, b.slugKept]; };
  assert.deepEqual(await st(squatter), ["weather", false]);
  assert.equal(errorOf(await squatter.publish({ ...theirs, slug: "weather2" })), "400 sell_slug_fixed");
  assert.equal(errorOf(await owner.publish()), "409 sell_slug_taken");
  await squatter.act("/api/sell/delete", "DeleteApi", address, {});
  assert.deepEqual(await st(squatter), [null, false]);

  w.clock.t += 60;
  assert.equal((await squatter.publish(theirs)).status, 200);
  await w.review(squatter.id, "stop"); // not their name
  assert.equal((await owner.publish()).status, 200);
  assert.equal(errorOf(await w.review(squatter.id, "approve")), "409 sell_slug_taken"); // someone else waits with it now
  assert.equal((await w.review(owner.id, "approve")).status, 200);
  assert.deepEqual(await st(owner), ["weather", true]);
  assert.equal(errorOf(await w.review(squatter.id, "approve")), "409 sell_slug_taken");
  // One name, one entry in the proxy's list
  assert.deepEqual(((await (await w.feed()).json()) as any).apis.map((a: any) => [a.slug, a.account, a.state]), [["weather", owner.id, "live"]]);
  assert.equal(w.sell.soldAt("weather.sell.example")!.account, owner.id);
  assert.deepEqual(w.sell.ownersOf("host", "weather.sell.example"), [owner.id]);

  await owner.act("/api/sell/delete", "DeleteApi", { ...address, account: owner.id }, {});
  assert.deepEqual(await st(owner), ["weather", true]);
  assert.equal(errorOf(await third.publish({ host: "api.third.example" })), "409 sell_slug_taken");
});

test("the daily check: three days without proof take it off sale, one good answer brings it back", async () => {
  const w = world1();
  const s = w.user();
  await s.ready();
  await s.publish();
  await w.review(s.id, "approve");
  w.files.delete(HOST); // unreachable: it may be back tomorrow
  for (const state of ["live", "live", "suspended"]) {
    w.clock.t += 86_400;
    await w.sell.recheckDue();
    assert.equal(stateOf(w.sell.store.get(s.id)!), state);
  }
  await w.sell.recheckDue(); // off sale: looked at once an hour, not every minute
  assert.equal(w.sell.store.get(s.id)!.failCount, 3);
  w.clock.t += 3_600;
  await w.sell.recheckDue();
  assert.equal(w.sell.store.get(s.id)!.failCount, 4);
  s.fileOn(HOST);
  assert.equal((await s.req("/api/sell/prove", { host: HOST, how: "file" })).body.api.state, "live"); // by hand, at once
  // The address was sold meanwhile: the new owner can take over from a listing whose proof is gone
  const next = w.user();
  next.fileOn(HOST);
  for (let i = 0; i < 3; i++) { w.clock.t += 86_400; await w.sell.recheckDue(); }
  await next.ready();
  assert.equal((await next.publish({ slug: "newweather" })).status, 200);
  s.fileOn(HOST);
  w.clock.t += 86_400;
  await w.sell.recheck(w.sell.store.get(s.id)!.id);
  assert.equal(stateOf(w.sell.store.get(s.id)!), "suspended"); // not both
});

/** On sale right now: does the facilitator still know the API's key? */
const keyLive = (w: ReturnType<typeof world1>, account: string) => w.billing.listKeys(account).some((k) => k.sell && !k.revokedAt);

test("a domain that names another account is off sale at the first look, one without the proof at the second, one that can't be asked at the third", async () => {
  const cases: [string, "file" | "dns", (w: ReturnType<typeof world1>) => void, "at once" | "second look" | "live"][] = [
    ["another account's file", "file", (w) => w.files.set(HOST, { allotr: 1, account: "acc_new", payTo: [wallet().address], serviceName: "x", description: "" }), "at once"],
    ["a parking page", "file", (w) => (w.fetched.answer = () => new Response("<html>for sale</html>")), "second look"],
    ["a large parking page", "file", (w) => (w.fetched.answer = () => { throw new Error("response too large (at most 16000 bytes)"); }), "second look"],
    ["404", "file", (w) => (w.fetched.answer = () => new Response("", { status: 404 })), "second look"],
    ["a redirect", "file", (w) => (w.fetched.answer = () => new Response(null, { status: 301, headers: { location: "https://new.example/" } })), "second look"],
    ["503", "file", (w) => (w.fetched.answer = () => new Response("", { status: 503 })), "live"],
    ["a bot wall", "file", (w) => (w.fetched.answer = () => new Response("", { status: 403 })), "live"],
    ["no connection", "file", (w) => w.files.delete(HOST), "live"],
    ["another account's record", "dns", (w) => w.txt.set(`_allotr.${HOST}`, [["allotr-account=acc_new"]]), "at once"],
    ["no such record", "dns", (w) => (w.fetched.dns = "ENODATA"), "second look"],
    ["someone's unrelated record", "dns", (w) => w.txt.set(`_allotr.${HOST}`, [["hello"]]), "second look"],
    ["the name server is down", "dns", (w) => (w.fetched.dns = "ESERVFAIL"), "live"],
  ];
  for (const [name, how, change, off] of cases) {
    const w = world1();
    const s = w.user();
    await s.ready();
    if (how === "dns") {
      w.txt.set(`_allotr.${HOST}`, [[`allotr-account=${s.id}`]]);
      assert.equal((await s.req("/api/sell/prove", { host: HOST, how })).status, 200);
    }
    await s.publish();
    await w.review(s.id, "approve");
    change(w);
    w.clock.t += 86_400;
    await w.sell.recheckDue();
    assert.equal(stateOf(w.sell.store.get(s.id)!), off === "at once" ? "suspended" : "live", name);
    w.clock.t += 300;
    await Promise.all([w.sell.recheckDue(), w.sell.recheckDue()]); // too early for a second look
    assert.equal(stateOf(w.sell.store.get(s.id)!), off === "at once" ? "suspended" : "live", name);
    w.clock.t += 300;
    await w.sell.recheckDue();
    const state = off === "live" ? "live" : "suspended";
    assert.equal(stateOf(w.sell.store.get(s.id)!), state, name);
    // Off sale = no payment is verified any more either, so a proxy with an old list doesn't send the key anywhere
    assert.equal(keyLive(w, s.id), state === "live", name);
    assert.equal(w.routes.at(-1), state === "live" ? "back https://weather.sell.example" : "down https://weather.sell.example", name);
  }
});

test("a proof missing for a moment (a deploy, a maintenance page) costs no sale; an API that did go off sale is back within the hour", async () => {
  const w = world1();
  const s = w.user();
  await s.ready();
  await s.publish();
  await w.review(s.id, "approve");
  const state = () => stateOf(w.sell.store.get(s.id)!);
  const look = async (seconds: number) => { w.clock.t += seconds; await w.sell.recheckDue(); };
  w.fetched.answer = () => new Response("<html>back soon</html>");
  await look(86_400);
  w.fetched.answer = undefined;
  await look(600);
  assert.equal(state(), "live");
  assert.equal(w.sellerMails.filter((m) => m.includes("off sale")).length, 0);
  assert.equal(w.sell.store.get(s.id)!.failCount, 0);
  // The moment is over: next look tomorrow, and a new gap starts from the beginning
  const checked = w.sell.store.get(s.id)!.checkedAt;
  await look(3_600);
  assert.equal(w.sell.store.get(s.id)!.checkedAt, checked);
  w.fetched.answer = () => new Response("", { status: 404 });
  await look(86_400);
  assert.equal(state(), "live");
  // By hand it doesn't go faster: twice in a row is still one moment
  await w.sell.recheck(w.sell.store.get(s.id)!.id);
  assert.equal(state(), "live");
  await look(600);
  assert.equal(state(), "suspended");
  assert.equal(w.sellerMails.filter((m) => m.includes("off sale")).length, 1);
  w.fetched.answer = undefined;
  await look(1_800);
  assert.equal(state(), "suspended");
  await look(1_800);
  assert.equal(state(), "live");
});

test("whatever takes an API off sale stops its facilitator key and its place in our catalog at once; back on sale brings both back", async () => {
  const w = world1();
  const s = w.user();
  const origin = "https://weather.sell.example";
  const address = { account: s.id, address: origin };
  const act = (path: string, action: WalletAction, more: Record<string, unknown> = {}) => (w.clock.t++, s.act(`/api/sell/${path}`, action, { ...address, ...more }, {}));
  const now = () => [keyLive(w, s.id), w.routes.at(-1)];
  await s.ready();
  await s.publish();
  assert.deepEqual(now(), [false, `down ${origin}`]); // not approved yet
  await w.review(s.id, "approve");
  assert.deepEqual(now(), [true, `back ${origin}`]);
  await act("pause", "SetApiSelling", { selling: false });
  assert.deepEqual(now(), [false, `down ${origin}`]);
  await act("resume", "SetApiSelling", { selling: true });
  assert.deepEqual(now(), [true, `back ${origin}`]);
  const feed = ((await (await w.feed()).json()) as any).apis[0];
  assert.ok(w.billing.findActiveKey(unseal(feed.facilitatorKey, w.priv, facilitatorKeyContext({ account: s.id, api: feed.id }))));
  await s.publish({ description: "Something new that the admin has to read" });
  assert.deepEqual(now(), [false, `down ${origin}`]);
  await w.review(s.id, "approve");
  await w.review(s.id, "stop");
  w.clock.t++;
  assert.deepEqual(now(), [false, `down ${origin}`]);
  await w.review(s.id, "approve");
  assert.deepEqual(now(), [true, `back ${origin}`]);
  await act("delete", "DeleteApi");
  assert.deepEqual(now(), [false, `down ${origin}`]);
});

test("deleting the listing or the account doesn't wipe an admin's stop or a used introductory rate; what stays names nobody", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sell-past-"));
  const path = join(dir, "m.db");
  const w = world1({ path, billingPath: path });
  const s = w.user();
  await s.ready();
  await s.publish();
  assert.equal((await w.admin.req("/api/admin/sell")).body.apis[0].past, null); // a first-time seller
  await w.review(s.id, "approve", true);
  w.clock.t += 5;
  const sold = w.clock.t;
  w.billing.insertCharge({ txHash: `0x${"1".repeat(64)}`, account: s.id, keyId: "k", payer: s.w.address, payTo: s.w.address, amount: "50000" } as never, DEFAULT_SELL_FEE);
  w.clock.t += 86_400;
  await w.review(s.id, "stop", false, "complaints");
  const stopped = w.clock.t;
  w.db.deleteAccount(s.id);

  const raw = new DatabaseSync(path);
  const kept = JSON.stringify(raw.prepare("SELECT * FROM sell_past").all());
  assert.deepEqual(raw.prepare("SELECT name FROM pragma_table_info('sell_past')").all().map((c: any) => c.name), ["kind", "hash", "stopped_at", "intro_at", "kept_at"]);
  for (const never of [s.id, HOST, s.w.address, s.w.address.toLowerCase(), "weather"]) assert.ok(!kept.includes(never), never);

  // The same address with another wallet, and the same wallet with another address: the admin sees both dates
  const past = { stoppedAt: stopped, introAt: sold };
  const again = w.user();
  await again.ready();
  assert.equal((await again.publish({ slug: "weather2" })).status, 200);
  const seen = async (id: string) => (await w.admin.req("/api/admin/sell")).body.apis.find((a: any) => a.account === id).past;
  assert.deepEqual(await seen(again.id), past);
  assert.equal((await again.mine())!.state, "pending");
  const third = w.user();
  await third.ready("api.elsewhere.example");
  w.billing.addPayTo(third.id, s.w.address);
  assert.equal((await third.publish({ slug: "elsewhere", host: "api.elsewhere.example" })).status, 200);
  assert.equal(await seen(third.id), null);
  assert.equal((await third.publish({ slug: "elsewhere", host: "api.elsewhere.example", payTo: s.w.address })).status, 200);
  assert.deepEqual(await seen(third.id), past);

  // Kept for two years after the last deletion, then gone
  w.clock.t += 729 * 86_400;
  await w.sell.recheckDue(0);
  const now = () => w.sell.store.past(w.sell.store.get(again.id)!.listing);
  assert.deepEqual(now(), past);
  w.clock.t += 2 * 86_400;
  await w.sell.recheckDue(0);
  assert.equal(now(), null);
});

test("a new key whose test answer raises something new goes back to the admin; an old problem doesn't come back after it", async () => {
  const w = world1();
  const s = w.user();
  await s.ready();
  await s.publish();
  await w.review(s.id, "approve");
  const m = { account: s.id, upstream: HOST, sentIn: placeText({ in: "header", name: "X-Api-Key" }) };
  const setKey = (k: string) => (w.clock.t += 60, s.act("/api/sell/secret", "SetApiSecret", m, { secret: k }));
  const id = w.sell.store.get(s.id)!.id;
  const at = w.clock.t + 10;
  const report = () => w.sell.takeReport({ instance: "a", rows: [], problems: { [id]: { why: "key_refused:401", at } } });
  report();
  assert.equal((await s.mine())!.problem!.why, "key_refused:401");
  const only = (k: string, answer: unknown) => (w.answers.api = async (_u, i) => ((i.headers as Record<string, string>)["x-api-key"] === k ? Response.json(answer as object) : Response.json({}, { status: 403 })));
  only("sk-live-second-key-0000", { temp: 1 });
  assert.equal((await setKey("sk-live-second-key-0000")).body.api.state, "live"); // an ordinary new key needs nobody
  w.clock.t += 30;
  report(); // the proxy sends its last known problem with every report
  assert.equal((await s.mine())!.problem, null);
  w.sell.takeReport({ instance: "a", rows: [], problems: { [id]: { why: "status:500", at: w.clock.t } } });
  assert.equal((await s.mine())!.problem!.why, "status:500"); // a new one is shown

  const mails = w.mails.length;
  only("sk-live-third-key-00000", { text: "casino betting odds" });
  const r = await setKey("sk-live-third-key-00000");
  assert.deepEqual([r.body.api.state, r.body.api.warnings], ["pending", { "/weather": ["restricted_answer"] }]);
  assert.equal(((await (await w.feed()).json()) as any).apis[0].state, "off");
  assert.equal(w.mails.length, mails + 1);
  await w.review(s.id, "approve");
  assert.equal((await setKey("sk-live-third-key-00000")).body.api.state, "live"); // the same thing again was already approved
});

test("publishing and deleting in turn doesn't fill the admins' mailbox; after a decision, and on another day, a listing is news again", async () => {
  const w = world1();
  const s = w.user();
  await s.ready();
  const asks = () => w.mails.filter((m) => /^Kodsuz satış başvurusu/.test(m)).length;
  const address = { account: s.id, address: "https://weather.sell.example" };
  for (let i = 0; i < 5; i++) {
    w.clock.t += 60;
    assert.equal((await s.publish()).status, 200);
    assert.equal((await s.act("/api/sell/delete", "DeleteApi", address, {})).status, 200);
  }
  assert.equal(asks(), 1);
  w.clock.t += 60;
  await s.publish();
  await w.review(s.id, "approve");
  w.clock.t += 60;
  await s.publish({ description: "Weather with something new in it" });
  assert.equal(asks(), 2, "a change after a decision is mailed at once");
  await s.act("/api/sell/delete", "DeleteApi", address, {});
  w.clock.t += 86_400;
  await s.publish();
  assert.equal(asks(), 3);
  // Many accounts together: the mails end, the list goes on
  for (let i = 0; i < 45; i++) {
    const x = w.user();
    await x.ready(`api${i}.many.example`);
    assert.equal((await x.publish({ slug: `many-${i}`, host: `api${i}.many.example` })).status, 200);
    w.clock.t += 2;
  }
  assert.equal(asks(), 2 + 40, "40 a day");
  assert.equal((await w.admin.req("/api/admin/sell")).body.apis.length, 46);
});

test("test calls: one endpoint after the other, two at a time over all accounts, sixty a minute", async () => {
  const w = world1();
  const route = (n: number) => ({ path: `/r${n}`, upstreamPath: `/v1/r${n}`, price: "0.05", description: "An endpoint for tests", params: [] });
  let open = 0, most = 0;
  const gates: (() => void)[] = [];
  let wait = false;
  w.answers.api = async (_u, i) => {
    most = Math.max(most, ++open);
    if (wait) await new Promise<void>((r) => gates.push(r));
    else await new Promise((r) => setTimeout(r, 2));
    open--;
    return (i.headers as Record<string, string>)["x-api-key"] === KEY ? Response.json({ a: 1 }) : Response.json({}, { status: 401 });
  };
  const s = w.user();
  await s.ready();
  assert.equal((await s.publish({ routes: [1, 2, 3, 4, 5].map(route) })).status, 200);
  assert.equal(most, 1);
  most = 0;
  wait = true;
  const test1 = (u: ReturnType<typeof w.user>, host: string) => u.req("/api/sell/test", { host, upstreamPath: "/v1", place: { in: "header", name: "X-Api-Key" }, secret: KEY, params: [] });
  const users = [];
  for (let i = 0; i < 14; i++) {
    const u = w.user(), host = `api.u${i}.example`;
    u.fileOn(host);
    await u.req("/api/sell/prove", { host, how: "file" });
    users.push([u, host] as const);
  }
  const all = users.map(([u, host]) => test1(u, host));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(open, 2);
  let done = false;
  const free = setInterval(() => gates.splice(0).forEach((g) => g()), 1);
  const statuses = (await Promise.all(all)).map((r) => r.status).sort();
  assert.equal(most, 2);
  assert.deepEqual(statuses, [...Array(12).fill(200), 429, 429]); // two run, ten wait, the rest is told to come back
  while (!done) {
    const [u, host] = users[Math.floor(Math.random() * users.length)]!;
    done = (await test1(u, host)).status === 429;
  }
  clearInterval(free);
  assert.ok(w.calls.length <= 120);
  w.clock.t += 61;
  wait = false;
  assert.equal((await test1(users[0]![0], users[0]![1])).status, 200);
});

test("test calls: an account has one running and one waiting, so it can't take the places of the others", async () => {
  const w = world1();
  const gates: (() => void)[] = [];
  const running = new Map<string, number>();
  let most = 0;
  w.answers.api = async (u) => {
    const host = new URL(u).hostname;
    running.set(host, (running.get(host) ?? 0) + 1);
    most = Math.max(most, running.get(host)!);
    await new Promise<void>((r) => gates.push(r));
    running.set(host, running.get(host)! - 1);
    return Response.json({ a: 1 });
  };
  const users = await Promise.all(["a", "b", "c"].map(async (n) => {
    const u = w.user(), host = `api.${n}.example`;
    u.fileOn(host);
    await u.req("/api/sell/prove", { host, how: "file" });
    return () => u.req("/api/sell/test", { host, upstreamPath: "/v1", place: { in: "header", name: "X-Api-Key" }, secret: KEY, params: [] }).then((r) => r.status);
  }));
  const greedy = Array.from({ length: 6 }, () => users[0]!());
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(running.get("api.a.example"), 1);
  const other = users[1]!(); // runs now, although the first account asked six times
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(running.get("api.b.example"), 1);
  const third = users[2]!();
  const free = setInterval(() => gates.splice(0).forEach((g) => g()), 1);
  assert.deepEqual((await Promise.all(greedy)).sort(), [200, 200, 429, 429, 429, 429]);
  assert.deepEqual(await Promise.all([other, third]), [200, 200]);
  assert.equal(most, 1);
  assert.equal(await users[0]!(), 200);
  clearInterval(free);
});

test("test calls: an approved seller gets a new key in while newcomers with slow APIs have taken every place", async () => {
  const w = world1();
  const s = w.user();
  await s.ready();
  await s.publish();
  await w.review(s.id, "approve");
  const gates: (() => void)[] = [], api = w.answers.api;
  w.answers.api = async (u, i) => (u.includes("slow") && (await new Promise<void>((r) => gates.push(r))), api(u, i));
  const jobs: Promise<unknown>[] = [];
  for (let n = 0; n < 7; n++) {
    const u = w.user(), host = `api.slow${n}.example`;
    u.fileOn(host);
    await u.req("/api/sell/prove", { host, how: "file" });
    for (let k = 0; k < 2; k++) jobs.push(u.req("/api/sell/test", { host, upstreamPath: "/v1", place: { in: "header", name: "X-Api-Key" }, secret: KEY, params: [] }));
  }
  await new Promise((r) => setTimeout(r, 30));
  const newKey = "sk-live-another-key-000000";
  w.answers.api = async (u, i) => (u.includes("slow") ? api(u, i) : (i.headers as Record<string, string>)["x-api-key"] === newKey ? Response.json({ a: 1 }) : Response.json({}, { status: 403 }));
  const m = { account: s.id, upstream: HOST, sentIn: placeText({ in: "header", name: "X-Api-Key" }) };
  assert.equal((await s.act("/api/sell/secret", "SetApiSecret", m, { secret: newKey })).status, 200);
  const free = setInterval(() => gates.splice(0).forEach((g) => g()), 1);
  await Promise.all(jobs);
  clearInterval(free);
});

test("the proxy's endpoints: the right key only, never from outside, and a report can't invent or lower anything", async () => {
  const w = world1();
  const s = w.user();
  await s.ready();
  await s.publish();
  for (const h of [{}, { authorization: "Bearer x" }, { authorization: INTERNAL }, { authorization: `Bearer ${INTERNAL}`, "fly-client-ip": "9.9.9.9" }] as Record<string, string>[])
    assert.equal((await w.feed(h)).status, 404);
  const id = w.sell.store.get(s.id)!.id;
  const send = async (body: unknown, headers: Record<string, string> = { authorization: `Bearer ${INTERNAL}` }) =>
    (await w.app.request("/internal/sell/usage", { method: "POST", headers, body: JSON.stringify(body) })).status;
  assert.equal(await send({ instance: "a", rows: [] }, {}), 404);
  const row = { account: s.id, api: id, day: "2027-01-15", paidCalls: 3, paidSum: "150000", unpaidAnswers: 1 };
  assert.equal(await send({ instance: "a", rows: [row, { ...row, day: "2027-01-16" }, { ...row, account: "nobody" }, { ...row, paidSum: "-5" }, { ...row, paidCalls: 1.5 }] }), 200);
  assert.equal(await send({ instance: "a", rows: [row] }), 200); // again
  assert.equal(await send({ instance: "a", rows: [{ ...row, paidCalls: 1, paidSum: "1" }] }), 200); // late
  assert.equal(await send({ instance: "b", rows: [row], problems: { [id]: { why: "key_refused:401", at: T0 + 5 }, nope: { why: "x", at: 1 } } }), 200);
  assert.deepEqual((await s.req("/api/sell")).body.months, [{ month: "2027-01", calls: 9, sum: "450000", unpaid: 3 }]);
  assert.deepEqual((await s.mine())!.problem, { why: "key_refused:401", at: T0 + 5 });
  assert.equal(await send({ rows: 1 }), 400);
});

test("words found in sold answers: kept for the admin, one email a day, sales go on, gone with the listing", async () => {
  const w = world1();
  const s = w.user();
  await s.ready();
  await s.publish();
  await w.review(s.id, "approve");
  const id = w.sell.store.get(s.id)!.id;
  const send = async (flags: unknown) =>
    assert.equal((await w.app.request("/internal/sell/usage", { method: "POST", headers: { authorization: `Bearer ${INTERNAL}` }, body: JSON.stringify({ instance: "a", rows: [], flags }) })).status, 200);
  const mails = () => w.mails.filter((m) => /look at what weather sells/.test(m)).length;
  const good = { path: "/weather", word: "poker", at: T0 };
  await send({ [id]: [good, { ...good, word: "<b>x</b>" }, { ...good, path: "/other" }, { ...good, at: -1 }, null], nope: [good], [`${id}x`]: "x" });
  await send({ [id]: [{ ...good, at: T0 + 9e9 }] }); // again, with a time from the future
  assert.deepEqual(w.sell.store.flags(id), [{ path: "/weather", word: "poker", firstAt: T0, lastAt: T0 }]);
  assert.equal(mails(), 1);
  w.clock.t += 60;
  await send({ [id]: [good, { ...good, word: "casino" }] });
  assert.equal(mails(), 1); // the same day
  w.clock.t += 2 * 86_400;
  await send({ [id]: [{ ...good, word: "lotto" }] });
  assert.equal(mails(), 2);
  await send({ [id]: Array.from({ length: 200 }, (_, i) => ({ ...good, word: `word ${i}` })) });
  assert.equal(w.sell.store.flags(id).length, 50);
  assert.equal((await s.mine())!.state, "live");
  assert.equal(JSON.stringify((await s.req("/api/sell")).body).includes("poker"), false); // a seller isn't told what the list catches
  assert.equal((await w.admin.req("/api/admin/sell")).body.apis[0].flags.length, 50);
  await s.act("/api/sell/delete", "DeleteApi", { account: s.id, address: "https://weather.sell.example" }, {});
  assert.deepEqual(w.sell.store.flags(id), []);
});

test("sexual abuse of children in a sold answer: an urgent email at once, again while it goes on, and one tap puts the sales on hold", async () => {
  const w = world1();
  const s = w.user();
  await s.ready();
  await s.publish();
  await w.review(s.id, "approve");
  const id = w.sell.store.get(s.id)!.id;
  const send = async (list: unknown[]) =>
    assert.equal((await w.app.request("/internal/sell/usage", { method: "POST", headers: { authorization: `Bearer ${INTERNAL}` }, body: JSON.stringify({ instance: "a", rows: [], flags: { [id]: list } }) })).status, 200);
  // Also when the list of found words is full and the day's ordinary email is out
  await send(Array.from({ length: 50 }, (_, i) => ({ path: "/weather", word: `word ${i}`, at: T0 })));
  const bad = { path: "/weather", word: "red flag", at: T0 };
  await send([bad]);
  await send([bad]); // the same report again
  assert.equal(w.urgentMails.length, 1);
  assert.match(w.urgentMails[0]!, /Satışı beklet[\s\S]*ihbarweb\.org\.tr[\s\S]*inhope\.org/);
  w.clock.t += 3600;
  await send([{ ...bad, at: w.clock.t }]);
  assert.equal(w.urgentMails.length, 1); // an hour later
  w.clock.t += 6 * 3600;
  await send([bad]); // nothing new was sold
  assert.equal(w.urgentMails.length, 1);
  await send([{ ...bad, at: w.clock.t }]);
  assert.equal(w.urgentMails.length, 2);
  assert.equal((await s.mine())!.state, "live"); // words alone stop nothing

  assert.equal((await s.req("/api/admin/sell/hold", { id })).status, 404); // not the seller, nor anyone else
  const sellerMails = w.sellerMails.length;
  const held = await w.admin.req("/api/admin/sell/hold", { id });
  assert.deepEqual([held.status, held.body.apis[0].state, held.body.apis[0].flags.some((f: { urgent: boolean }) => f.urgent)], [200, "pending", true]);
  assert.equal(((await (await w.feed()).json()) as any).apis[0].state, "off");
  assert.equal(w.sellerMails.length, sellerMails); // the seller isn't warned
  assert.match(w.mails.at(-1)!, /sales of \S+ are on hold/); // the admins are told, and the log says who did it
  assert.ok(w.logs.some((l) => l.endsWith(`put on hold by admin ${w.admin.id}`)));
  assert.equal(errorOf(await w.admin.req("/api/admin/sell/hold", { id })), "409 sell_state");
  await s.act("/api/sell/resume", "SetApiSelling", { account: s.id, address: "https://weather.sell.example", selling: true }, {});
  assert.equal((await s.mine())!.state, "pending"); // the seller can't undo it
  w.clock.t += 7 * 3600;
  await send([{ ...bad, at: w.clock.t }]);
  assert.equal(w.urgentMails.length, 2); // off sale: no more reminders
  await w.review(s.id, "approve");
  assert.equal((await s.mine())!.state, "live");
});

test("what an admin put on hold stays to be looked at when the seller deletes the listing, and is known when they delete the account", async () => {
  const w = world1();
  const s = w.user();
  await s.ready();
  await s.publish();
  await w.review(s.id, "approve");
  const id = w.sell.store.get(s.id)!.id;
  w.sell.store.addFlag(id, "/weather", "red flag", T0, T0);
  assert.equal((await w.admin.req("/api/admin/sell/hold", { id })).status, 200);
  const address = { account: s.id, address: "https://weather.sell.example" };
  w.clock.t += 60;
  assert.equal((await s.act("/api/sell/delete", "DeleteApi", address, {})).status, 200);
  const seen = async () => (await w.admin.req("/api/admin/sell")).body.apis.map((a: any) => [a.id, a.state, a.flags.length]);
  assert.deepEqual(await seen(), [[id, "pending", 1]]);
  assert.deepEqual(w.sell.store.get(s.id)!.secrets, {}); // their key is erased
  w.clock.t += 60;
  assert.equal((await s.publish()).status, 200);
  assert.deepEqual(await seen(), [[id, "pending", 1]]); // still the same one, not a fresh application

  // Decided: from here on deleting deletes
  await w.review(s.id, "approve");
  assert.equal(w.sell.store.heldAt(id), null);
  w.clock.t += 60;
  await s.act("/api/sell/delete", "DeleteApi", address, {});
  assert.deepEqual(await seen(), []);

  await s.publish();
  await w.review(s.id, "approve");
  w.clock.t += 60;
  await w.admin.req("/api/admin/sell/hold", { id: w.sell.store.get(s.id)!.id });
  w.db.deleteAccount(s.id);
  assert.deepEqual(w.sell.store.past({ host: HOST, payTo: s.w.address }), { stoppedAt: w.clock.t, introAt: null });
});

test("an admin tries an endpoint: nobody else can, the panel only passes the sealed key on, and never to an address that isn't proven or was stopped", async () => {
  const w = world1();
  const s = w.user();
  await s.ready();
  await s.publish();
  const id = w.sell.store.get(s.id)!.id;
  const ask = (by = w.admin, b: Record<string, unknown> = { id, path: "/weather" }) => by.req("/api/admin/sell/try", b);
  assert.equal((await ask(s)).status, 404);
  assert.equal(w.tries.length, 0);
  const r = await ask(); // before the approval too
  assert.deepEqual([r.status, r.body], [200, { ok: true, text: "{}", cut: false }]);
  assert.ok(w.logs.some((l) => l.endsWith(`tried by admin ${w.admin.id}`)));
  const { secret, ...rest } = w.tries[0]!;
  assert.deepEqual(rest, { account: s.id, api: id, host: HOST, place: { in: "header", name: "X-Api-Key" }, path: "/weather", upstreamPath: "/v1/weather", query: [["city", "istanbul"]] });
  assert.equal(unseal(secret, w.priv, secretContext(rest)), KEY);
  assert.equal(secret.includes(KEY), false);
  for (const b of [{ id, path: "/none" }, { id: "x", path: "/weather" }, {}]) assert.equal(errorOf(await ask(w.admin, b)), "409 sell_state");
  const a = w.sell.store.get(s.id)!;
  for (const over of [{ suspended: "proof" as const }, { goneAt: T0 }, { review: "stopped" as const }, { secrets: {} }]) {
    w.sell.store.put({ ...a, ...over });
    assert.equal(errorOf(await ask()), "409 sell_state", JSON.stringify(over));
  }
  assert.equal(w.tries.length, 1);
});

test("test calls are few, and a blocked country can't start selling but can stop", async () => {
  let blocked = false;
  const w = world1({ blocked: () => blocked });
  const s = w.user();
  await s.ready();
  await s.publish();
  blocked = true;
  assert.equal(errorOf(await s.publish()), "403 region_blocked");
  assert.equal(errorOf(await s.req("/api/sell/test", {})), "403 region_blocked");
  const address = { account: s.id, address: "https://weather.sell.example" };
  assert.equal((await s.act("/api/sell/pause", "SetApiSelling", { ...address, selling: false }, {})).status, 200);
  assert.equal(errorOf(await s.act("/api/sell/resume", "SetApiSelling", { ...address, selling: true }, {})), "403 region_blocked");
  assert.equal((await s.act("/api/sell/delete", "DeleteApi", address, {})).status, 200);
  blocked = false;
  let last = 0;
  for (let i = 0; i < 12; i++) last = (await s.req("/api/sell/test", {})).status;
  assert.equal(last, 429);
});

test("deleting the account erases the listing and the keys; the name stays taken and the counters stay anonymous", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "sell-")), "m.db");
  const w = world1({ path, billingPath: path });
  const s = w.user();
  await s.ready();
  await s.publish();
  await w.review(s.id, "approve");
  w.sell.takeReport({ instance: "a", rows: [{ account: s.id, api: w.sell.store.get(s.id)!.id, day: "2027-01-15", paidCalls: 3, paidSum: "150000", unpaidAnswers: 0 }] });
  const tomb = w.db.deleteAccount(s.id);
  const raw = new DatabaseSync(path);
  for (const t of ["sell_apis", "sell_hosts", "sell_slugs", "sell_usage", "fac_sell_terms", "fac_api_keys"])
    assert.equal((raw.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE account = ?`).get(s.id) as { n: number }).n, 0, t);
  assert.equal(w.sell.store.months(tomb)[0]!.calls, 3);
  assert.equal(w.sell.store.slugTaken("weather", "anyone"), true);
  // The proxy's next report still names the deleted account: dropped
  w.sell.takeReport({ instance: "a", rows: [{ account: s.id, api: "api_0123456789abcdef", day: "2027-01-15", paidCalls: 9, paidSum: "1", unpaidAnswers: 0 }] });
  assert.equal((raw.prepare("SELECT COUNT(*) AS n FROM sell_usage").get() as { n: number }).n, 1);
});

test("whole path: published in the panel, approved, sold by the proxy, 1% charged, both parts in the panel; stopped at once", async () => {
  const w = await world();
  w.chain.balance = 10_000_000n;
  const db = openMcpDatabase(":memory:");
  const sell = new SellService({
    store: db.sell, billing: w.fees, feePolicy: DEFAULT_SELL_FEE, base: "https://sell.example", sealKey: readSealPublicKey(PROXY_KEYS.publicKey), now: () => w.clock.t,
    upstream: (u, i) => w.seller.fetch(u, i), fetchFile: async () => { throw new Error("not needed"); }, resolveTxt: async () => [], ownHosts: [], localHost: "api.shop.example",
  });
  try {
    await sell.prove("seller", "api.shop.example", "dns");
    await sell.publish("seller", {
      slug: "jokes", name: "Jokes", description: "A joke for every occasion", host: "api.shop.example", payTo: w.buyer.payTo, place: { in: "header", name: "X-Api-Key" },
      routes: [{ path: "/joke", upstreamPath: "/api/joke", price: "2.5", description: "One joke", params: [] }],
    }, WORLD_SECRET, () => {}, "signed");
    const a = sell.store.get("seller")!;
    const host = "https://jokes.sell.example";
    const refresh = async () => { w.feed.now = sell.feed() as never; await w.config.refresh(); };
    await refresh();
    assert.equal((await w.get("/joke", { host })).status, 503);
    sell.review(a.id, listingDigest(a.listing), "approve", true, "", () => {});
    await refresh();
    const offer = await w.get("/joke", { host });
    assert.equal(offer.status, 402);
    const { HEADERS, decodeHeader, encodeHeader } = await import("@allotrxyz/shared");
    const pay = async () => {
      const required = decodeHeader<any>((await w.get("/joke", { host })).headers.get(HEADERS.paymentRequired)!);
      const accepted = required.accepts[0];
      const { paymentPayload } = await w.buyer.request({ requirements: accepted, auth: { to: accepted.payTo as Address, value: accepted.amount } });
      return w.get("/joke", { host, headers: { [HEADERS.paymentSignature]: encodeHeader({ ...paymentPayload, accepted, resource: required.resource }) } });
    };
    const sale = await pay();
    assert.equal(sale.status, 200);
    await new Promise((r) => setTimeout(r, 50));
    const [c] = w.fees.listCharges("seller");
    assert.equal(c!.share, "25000"); // 1% of 2.50
    assert.equal(c!.fee, "26000"); // with the settlement fee
    assert.equal(sell.terms("seller").introUntil, w.clock.t + 90 * 86_400);

    // Stopped by an admin: refused by the facilitator even while the proxy still has the old list
    sell.review(a.id, listingDigest(a.listing), "stop", false, "", () => {});
    const hits = w.hits.length;
    const refused = await pay();
    assert.equal(refused.status, 503);
    assert.match(await refused.text(), /nothing was charged/);
    await refresh();
    assert.equal((await w.get("/joke", { host })).status, 503);
    assert.equal(w.hits.length, hits + 1); // at most the calls of those few seconds reach the seller's API for nothing
    assert.equal(w.fees.listCharges("seller").length, 1);
  } finally {
    await w.close();
  }
});

test("the forwarder never takes one of our own hosts, whatever the start checked", () => {
  const at = (domain: string) => () => sellProxy({ domain, target: "http://127.0.0.1:1", ours: { MCP_PUBLIC_URL: "https://testnet.allotr.xyz", DEMO_PUBLIC_HOST: "demo.other.example" }, clientIp: () => "x" });
  for (const d of ["allotr.xyz", "testnet.allotr.xyz", "other.example"]) assert.throws(at(d), /would take over/, d);
  assert.equal(at("sell.example")()(new Request("https://testnet.allotr.xyz/app/", { headers: { host: "testnet.allotr.xyz" } })), null);
});

test("the forwarder passes a seller's name, the buyer's payment and IP, and nothing else", async () => {
  let got: Request | undefined;
  const p = sellProxy({
    domain: "sell.example", target: "http://127.0.0.1:4050", ours: { MCP_PUBLIC_URL: "https://app.allotr.xyz" }, clientIp: () => "203.0.113.9",
    fetch: (async (u: string, i: RequestInit) => { got = new Request(u, i); return new Response("{}", { status: 402, headers: { "payment-required": "abc", "set-cookie": "a=1", "content-security-policy": "sandbox", "x-allotr-not-charged": "1", server: "x" } }); }) as typeof fetch,
  });
  assert.equal(p(new Request("https://app.allotr.xyz/x", { headers: { host: "app.allotr.xyz" } })), null);
  assert.equal(p(new Request("https://evilsell.example/x", { headers: { host: "evilsell.example" } })), null);
  const r = await p(new Request("https://Weather.sell.example/w?city=a%20b", { headers: { host: "Weather.sell.example:443", cookie: "s=1", authorization: "Bearer t", "payment-signature": "sig", "x-allotr-client-ip": "1.1.1.1", "x-allotr-host": "other.sell.example", "x-allotr-caller": "note" } }))!;
  assert.equal(got!.url, "http://127.0.0.1:4050/w?city=a%20b");
  assert.deepEqual(Object.fromEntries(got!.headers), { "payment-signature": "sig", "x-allotr-caller": "note", "x-allotr-client-ip": "203.0.113.9", "x-allotr-host": "weather.sell.example" });
  assert.equal(new URL(forwarded(got!).url).hostname, "weather.sell.example");
  assert.equal(r.status, 402);
  assert.deepEqual([...r.headers.keys()].sort(), ["content-security-policy", "content-type", "payment-required", "x-allotr-not-charged"].filter((k) => r.headers.has(k)));
  const send = (method: string, body: string, headers: Record<string, string> = {}) => p(new Request("https://weather.sell.example/w", { method, headers: { host: "weather.sell.example", "content-length": String(body.length), cookie: "s=1", ...headers }, body }))!;
  got = undefined;
  assert.equal((await send("PUT", "hello")).status, 400);
  assert.equal((await send("POST", "x".repeat(16_385))).status, 413);
  assert.equal((await send("POST", "x".repeat(16_385), { "content-length": "5" })).status, 413); // what is declared doesn't count
  assert.equal(got, undefined);
  assert.equal((await send("POST", '{"a":1}', { "content-type": "application/json" })).status, 402);
  assert.deepEqual([got!.method, Object.fromEntries(got!.headers)], ["POST", { "content-type": "application/json", "x-allotr-client-ip": "203.0.113.9", "x-allotr-host": "weather.sell.example" }]);
  assert.equal(await forwarded(got!).text(), '{"a":1}');
  assert.equal(new URL(forwarded(new Request("http://127.0.0.1:4050/w", { headers: { "x-allotr-host": "a/../b" } })).url).hostname, "127.0.0.1");
});

test("an approval settles the words the admin's page showed, not one that was sold since", async () => {
  const w = world1();
  const s = w.user();
  await s.ready();
  await s.publish();
  await w.review(s.id, "approve");
  const id = w.sell.store.get(s.id)!.id;
  const sold = async (word: string) => {
    w.clock.t += 10;
    const body = JSON.stringify({ instance: "a", rows: [], flags: { [id]: [{ path: "/weather", word, at: w.clock.t }] } });
    assert.equal((await w.app.request("/internal/sell/usage", { method: "POST", headers: { authorization: `Bearer ${INTERNAL}` }, body })).status, 200);
  };
  await sold("red flag");
  await sold("poker");
  const seen = (await w.admin.req("/api/admin/sell/hold", { id })).body.apis[0].flags;
  assert.equal(seen.length, 2);
  const words = () => w.sell.store.flags(id).map((f) => f.word);
  const decide = (action: "approve" | "stop", seen: unknown) => {
    const a = w.sell.store.byId(id)!;
    const m = { api: id, details: listingDigest(a.listing), action, introRate: false, note: "" };
    return w.admin.act("/api/admin/sell/review", "ReviewApi", m, { id, digest: m.details, action, introRate: false, note: "", seen });
  };

  await sold("poker"); // reported after the page was read
  assert.equal((await decide("stop", seen)).status, 200);
  assert.deepEqual(words().sort(), ["poker", "red flag"]); // only an approval says "this was fine"
  w.clock.t += 1;
  assert.equal((await decide("approve", [...seen, null, { path: 1 }, "x"])).status, 200);
  assert.deepEqual(words(), ["poker"]);
  assert.match(w.logs.join("\n"), /looked at and cleared: \/weather: "red flag"/);

  const mails = w.urgentMails.length;
  w.clock.t += 7 * 3600;
  await sold("red flag");
  assert.deepEqual(words(), ["red flag", "poker"]);
  assert.equal(w.urgentMails.length, mails + 1); // sold again: as urgent as the first time
});

test("a warning on a seller who sells without code: they're told, see it on their page and can appeal; nobody else can", async () => {
  const w = world1();
  const s = w.user(), other = w.user();
  await s.ready();
  await s.publish();
  w.emails.set(s.id, "seller@example.com");
  const flags = async (u: typeof s) => (await u.req("/api/sell")).body.flags as { kind: string; value: string; note: string; appealAt: number | null; accounts: number }[];
  const appeal = (u: typeof s, kind: string, value: string, text = "The numbers were wrong for a day, it's fixed") => u.req("/api/sellers/appeal", { kind, value, text });
  assert.deepEqual(await flags(s), []);

  // Waiting for approval: the payment address is only what they wrote, so it isn't theirs to speak for yet
  w.reputation.flag("admin", "payTo", s.w.address, "Paid addresses of a known fraud");
  assert.deepEqual([w.flagMails.length, (await flags(s)).length, errorOf(await appeal(s, "payTo", s.w.address))], [0, 0, "403 appeal_not_owner"]);
  await w.review(s.id, "approve");
  assert.deepEqual((await flags(s)).map((f) => f.kind), ["payTo"]);
  w.reputation.decide("admin", "payTo", s.w.address, "clear", "");
  assert.equal(w.flagMails.length, 0); // nobody had appealed, so there is no answer to send

  w.reputation.flag("admin", "host", "weather.sell.example", "The same weather for every city.");
  assert.equal(w.flagMails.length, 1);
  assert.deepEqual([w.flagMails[0]!.to, w.flagMails[0]!.url], ["seller@example.com", `${ORIGIN}/app/sellers/sell`]);
  assert.match(w.flagMails[0]!.text, /The same weather for every city\. .*appeal in the panel's "Sell without code" page/);
  assert.deepEqual((await flags(s)).map((f) => [f.kind, f.value, f.note, f.accounts, f.appealAt]), [["host", "weather.sell.example", "The same weather for every city.", 0, null]]);

  // Another seller, one without a listing, an address nobody sells at
  assert.deepEqual(await flags(other), []);
  assert.equal(errorOf(await appeal(other, "host", "weather.sell.example")), "403 appeal_not_owner");
  assert.equal(errorOf(await appeal(s, "host", "sell.example")), "403 appeal_not_owner");
  assert.equal(errorOf(await appeal(s, "host", "weather.sell.example.evil.example")), "403 appeal_not_owner");
  w.clock.t += 61; // three appeals a minute, refused ones included
  const before = w.mails.length;
  assert.equal((await appeal(s, "host", "Weather.sell.example.")).status, 200);
  assert.deepEqual(w.mails.slice(before), ["Allotr: appeal (weather.sell.example)"]);
  assert.equal(w.reputation.get("host", "weather.sell.example")!.appealAccount, s.id);
  assert.equal((await flags(s))[0]!.appealAt, w.clock.t);

  // The answer reaches whoever appealed, and they can appeal again after a no
  w.reputation.decide("admin", "host", "weather.sell.example", "keep", "Still the same number for every city.");
  assert.match(w.flagMails[1]!.text, /stays for now.*Note: Still the same number/);
  assert.equal((await flags(s))[0]!.appealAt, null);

  // Deleting the listing doesn't hide the warning: the address name stays theirs, and so does the appeal
  await s.act("/api/sell/delete", "DeleteApi", { account: s.id, address: "https://weather.sell.example" }, {});
  assert.equal((await s.mine()), null);
  assert.equal((await flags(s)).length, 1);
  assert.equal((await appeal(s, "host", "weather.sell.example")).status, 200);
  w.reputation.decide("admin", "host", "weather.sell.example", "clear", "");
  assert.match(w.flagMails[2]!.text, /removed the warning/);
  assert.deepEqual([w.flagMails[2]!.url, await flags(s)], [`${ORIGIN}/app/sellers/sell`, []]);
});

test("a warning on a seller without an email on the account goes to the log; one in the directory is sent there", async () => {
  const w = world1();
  const s = w.user();
  await s.ready();
  await s.publish();
  await w.review(s.id, "approve");
  w.reputation.flag("admin", "host", "weather.sell.example", "The same weather for every city.");
  assert.equal(w.flagMails.length, 0);
  assert.ok(w.logs.some((l) => l.includes("has no email on the account")));
  w.emails.set(s.id, "seller@example.com");
  w.db.directory.put({ domain: "shop.example", account: s.id, serviceName: "S", description: "", payTo: [s.w.address], status: "verified", verifiedAt: 1, checkedAt: 1, failCount: 0, suspendedReason: null });
  w.reputation.flag("admin", "host", "shop.example", "Answers that don't fit the request.");
  w.reputation.flag("admin", "payTo", s.w.address, "Answers that don't fit the request."); // on both pages: one email
  assert.deepEqual(w.flagMails.map((m) => m.url), [`${ORIGIN}/app/sellers/directory`, `${ORIGIN}/app/sellers/directory`]);
  assert.equal((await s.req("/api/sellers/appeal", { kind: "host", value: "shop.example", text: "It was our cache, fixed today" })).status, 200);
  w.reputation.decide("admin", "host", "shop.example", "clear", "");
  assert.equal(w.flagMails[2]!.url, `${ORIGIN}/app/sellers/directory`);
  w.reputation.flag("admin", "host", "unknown.example", "Nobody we know sells here."); // no owner, no email, no error
  assert.equal(w.flagMails.length, 3);
});

test("on sale without code is being in the verified seller directory: from the approval on, and out of it at once when paused, held or stopped", async () => {
  const w = world1();
  const s = w.user(), other = w.user();
  const seen = withNoCode(w.db.directory, { listed: () => w.sell.listed(), listedAt: (d) => w.sell.listedAt(d) });
  const source = localDirectorySource(seen);
  const at = "weather.sell.example", address = { account: s.id, address: `https://${at}` };
  const inIt = async () => [(await source.lookup(at))?.status, (await source.search("weather", 10)).map((e) => e.domain)];
  const out = [undefined, []];
  await s.ready();
  await s.publish();
  assert.deepEqual(await inIt(), out); // waiting for the admin
  await w.review(s.id, "approve");
  assert.deepEqual(await inIt(), ["verified", [at]]);
  assert.deepEqual(await source.lookup(at.toUpperCase()), { domain: at, serviceName: "Weather", description: "Weather for tests, by the hour", payTo: [s.w.address], status: "verified", verifiedAt: T0 });
  assert.equal(await source.lookup(HOST), undefined); // where their API really is stays ours to know
  assert.equal(await source.lookup("other.sell.example"), undefined);
  assert.equal(w.db.directory.get(at), undefined); // nothing is written down

  await s.act("/api/sell/pause", "SetApiSelling", { ...address, selling: false }, {});
  assert.deepEqual(await inIt(), out);
  await s.act("/api/sell/resume", "SetApiSelling", { ...address, selling: true }, {});
  assert.deepEqual(await inIt(), ["verified", [at]]);

  // Closed by an admin, whichever part of them: in no list and not verified; the Admin page still has them, marked
  const inAdmin = async () => (await w.admin.req("/api/admin/sell")).body.apis.map((a: { closed: boolean }) => a.closed);
  assert.deepEqual(await inAdmin(), [false]);
  for (const [kind, value] of [["account", s.id], ["payTo", s.w.address.toLowerCase()], ["host", at], ["host", HOST], ["host", "weather.example"]] as const) {
    const b = w.billing.blocks.add("admin", "a reason long enough", [{ kind, value }]);
    assert.deepEqual([value, await inIt(), await inAdmin()], [value, out, [true]]);
    w.billing.blocks.lift(b.id, "admin", "");
    assert.deepEqual(await inIt(), ["verified", [at]]);
  }

  // With those who registered a domain: the newest first, no more than asked for
  const entry = (domain: string, verifiedAt: number) => w.db.directory.put({ domain, account: other.id, serviceName: "Weather too", description: "", payTo: [other.w.address], status: "verified", verifiedAt, checkedAt: 1, failCount: 0, suspendedReason: null });
  entry("old.example", 1);
  entry("new.example", T0 + 9e6);
  assert.deepEqual(seen.search({ query: "WEATHER", limit: 10 }).map((e) => e.domain), ["new.example", at, "old.example"]);
  assert.deepEqual(seen.search({ limit: 2 }).map((e) => e.domain), ["new.example", at]);

  // The public directory shows them without the account; the whole list with accounts is the admins'
  const pub = new Hono();
  mountPublicDirectory(pub, w.directory, { clientIp: () => "1.2.3.4", listed: seen });
  const listed = await (await pub.request(`/directory?domain=${at}`)).json() as { sellers: Record<string, unknown>[] };
  assert.equal(listed.sellers[0]!.domain, at);
  assert.ok(!JSON.stringify(listed).includes(s.id));
  assert.equal(errorOf(await s.req("/api/admin/sellers")), "404 bad_request");
  assert.deepEqual((await w.admin.req("/api/admin/sellers")).body.sellers.map((e: { domain: string; account: string }) => [e.domain, e.account]), [["new.example", other.id], ["old.example", other.id]]);

  await w.review(s.id, "stop");
  assert.equal(await source.lookup(at), undefined);
  assert.deepEqual(seen.search({ limit: 10 }).map((e) => e.domain), ["new.example", "old.example"]);
});

test("a name that looks like another seller's: the request's email and the Admin page say so, the seller hears nothing", async () => {
  const w = world1({ base: "https://allotrapis.com" });
  const [first, twin, own] = [w.user(), w.user(), w.user()];
  await first.ready();
  assert.equal((await first.publish({ slug: "weatherly" })).status, 200);
  assert.match(w.mails.at(-1)!, /Kodsuz satış başvurusu: weatherly\./);
  await w.review(first.id, "approve");
  // Before the approval nobody knows the name; after it, a twin is pointed out
  await twin.ready("api.two.example");
  const r = await twin.publish({ slug: "weather1y", host: "api.two.example" });
  assert.equal(r.status, 200);
  assert.ok(!JSON.stringify(r.body).includes("alike"));
  assert.equal(w.mails.at(-1), "Taklit olabilir: weather1y.allotrapis.com");
  assert.match(w.texts.at(-1)!, /weatherly\.allotrapis\.com adresine çok benziyor/);
  assert.match(w.texts.at(-1)!, /api\.two\.example/);
  const alikes = async () => Object.fromEntries((await w.admin.req("/api/admin/sell")).body.apis.map((a: { listing: Listing; alike: string | null }) => [a.listing.slug, a.alike]));
  assert.deepEqual(await alikes(), { weatherly: null, weather1y: "weatherly.allotrapis.com" });
  // The owner of a listed domain sells under the same name without code: theirs
  w.db.directory.put({ domain: "soilworks.example", account: "someone", serviceName: "", description: "", payTo: [first.w.address], status: "verified", verifiedAt: 1, checkedAt: 1, failCount: 0, suspendedReason: null });
  await own.ready("api.soilworks.example");
  await own.publish({ slug: "soilworks", host: "api.soilworks.example" });
  assert.match(w.mails.at(-1)!, /Kodsuz satış başvurusu: soilworks\./);
  await w.review(twin.id, "stop");
  assert.equal((await alikes()).weather1y, null);
});

test("prices below 0.01 USDC: only with Circle Gateway, from 0.002, and not for a payment address that is a contract", async () => {
  const off = world1();
  const a = off.user();
  await a.ready();
  await a.publish();
  assert.equal(errorOf(await a.act("/api/sell/price", "SetApiPrice", { account: a.id, address: "https://weather.sell.example", price: priceText({ path: "/weather", price: "0.005" }) }, { path: "/weather", price: "0.005" })), "400 sell_price");
  assert.deepEqual([(await a.req("/api/sell")).body.priceRange.min, (await a.req("/api/sell")).body.gateway], ["10000", false]);

  const circle = { smart: false };
  const on = world1({ circle });
  const b = on.user();
  await b.ready();
  const routes = [{ ...b.raw().routes[0]!, price: "0.003" }];
  circle.smart = true;
  assert.equal(errorOf(await b.publish({ routes })), "400 sell_price_wallet");
  assert.equal((await b.publish()).status, 200); // 0.05 is fine for a contract
  const set = (price: string) => b.act("/api/sell/price", "SetApiPrice", { account: b.id, address: "https://weather.sell.example", price: priceText({ path: "/weather", price }) }, { path: "/weather", price });
  assert.equal(errorOf(await set("0.003")), "400 sell_price_wallet");
  circle.smart = false;
  assert.equal(errorOf(await set("0.001")), "400 sell_price");
  assert.equal((await set("0.003")).body.api.listing.routes[0].price, "0.003");
  assert.deepEqual([(await b.req("/api/sell")).body.priceRange.min, (await b.req("/api/sell")).body.gateway], ["2000", true]);
});

test("a closed seller can't come back through selling without code: with its site, its address or its account", async () => {
  for (const what of ["host", "payTo", "account"] as const) {
    const w = world1(), s = w.user();
    await s.ready();
    const value = { host: HOST, payTo: s.w.address.toLowerCase(), account: s.id }[what], b = w.billing.blocks.add("admin", "sells what is illegal", [{ kind: what, value }]);
    assert.equal(errorOf(await s.publish()), "403 seller_refused", what);
    assert.equal(w.sell.store.get(s.id), undefined);
    assert.deepEqual(w.mails, []); // nobody is asked to approve it
    w.billing.blocks.lift(b.id, "admin", "");
    assert.equal((await s.publish()).status, 200);
    assert.deepEqual([w.sell.sellersAt(HOST), w.sell.sellersAt("weather.sell.example"), w.sell.sellersAt("other.example")], [[s.id], [s.id], []]);
  }
});
