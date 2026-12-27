// Selling without code, end to end in one process: when the buyer is charged, when not, and what neither side can do.

import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { BASE_SEPOLIA_USDC, createPaidFetch } from "@allotrxyz/client";
import { FacilitatorHttpError, type FacilitatorClient } from "@allotrxyz/server";
import { RateLimiter } from "@allotrxyz/facilitator-app/limits";
import { ERR, HEADERS, NETWORK, decodeHeader, encodeHeader, type PaymentRequired, type SettleResponse } from "@allotrxyz/shared";
import { defaultHoldMb } from "../src/app.ts";
import { CALLER_HEADER, callerNote } from "../src/caller.ts";
import { CALLER_KEY, fixture, HOST, NOW, SECRET, SHOP, world, type World } from "./helpers.ts";

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const run = (name: string, o: Parameters<typeof world>[0], fn: (w: World) => Promise<void>) =>
  test(name, async () => {
    const w = await world(o);
    try {
      await fn(w);
      // Whatever happened: the seller's address and key are in no log line, and no query string is
      for (const l of [...w.logs, ...w.problems]) for (const never of [SECRET, HOST, "city="]) assert.equal(l.includes(never), false, `log: ${l}`);
    } finally {
      await w.close();
    }
  });
const text = async (r: Response) => `${r.status} ${JSON.stringify([...r.headers])} ${await r.text()}`;

// ── The sale ───────────────────────────────────────────────────────────

run("a sale: 402 with the price, payment, the seller's answer, one charge with our share in the ledger", {}, async (w) => {
  const offer = await w.get("/weather");
  assert.equal(offer.status, 402);
  const req = decodeHeader<PaymentRequired>(offer.headers.get(HEADERS.paymentRequired)!);
  assert.equal(req.accepts[0]!.amount, "10000");
  assert.equal(req.accepts[0]!.payTo, w.buyer.payTo);
  assert.equal(req.resource!.url, `${SHOP}/weather`);
  assert.equal(JSON.stringify(req).includes("x-api-key") || JSON.stringify(req).includes(HOST), false);
  assert.equal(w.hits.length, 0); // asking for the price costs the seller nothing

  const res = await w.buy("/weather?city=Ankara");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { city: "ankara", tempC: 8, condition: "clear", source: "fake data" });
  assert.equal(decodeHeader<SettleResponse>(res.headers.get(HEADERS.paymentResponse)!).success, true);
  assert.equal(w.writer.sent.length, 1);
  assert.equal(w.writer.sent[0]!.auth.to, w.buyer.payTo); // straight to the seller
  assert.equal(w.hits[0]!.url, `https://${HOST}/api/weather?city=Ankara`);
  await new Promise((r) => setTimeout(r, 20));
  const [row] = w.fees.listCharges("seller");
  assert.deepEqual([row!.amount, row!.fee, row!.share, row!.shareBps], ["10000", "1200", "200", 200]);
  assert.deepEqual(w.store.month("seller", w.clock.t), { month: new Date(NOW * 1000).toISOString().slice(0, 7), calls: 1, sum: 10_000n });
});

run("our own client buys from it like from any x402 seller", {}, async (w) => {
  const pay = createPaidFetch({
    signer: privateKeyToAccount(generatePrivateKey()), policy: { assets: [BASE_SEPOLIA_USDC] }, now: () => w.clock.t,
    fetch: (async (u: string | URL | Request, init?: RequestInit) => w.app.fetch(new Request(String(u), init), "198.51.100.1")) as typeof fetch,
    isAuthorizationUsed: (asset, payer, nonce) => w.chain.authorizationState(asset, payer, nonce),
  });
  const res = await pay(`${SHOP}/joke?`);
  assert.equal(res.status, 200);
  assert.ok(((await res.json()) as { joke: string }).joke);
  assert.equal(w.writer.sent.length, 1);
});

run("the seller's page is JSON with prices and inputs, and never the seller's own address", {}, async (w) => {
  const res = await w.get("/");
  const body = await text(res);
  assert.match(body, /"price":"0.01"/);
  assert.match(body, /Allotr passes the calls/);
  assert.equal(body.includes(HOST) || body.includes("api/weather"), false);
});

// ── The buyer is never charged when the seller's side fails ───────────────

const broken: [string, () => Promise<Response>, number][] = [
  ["answers 500", async () => json({ e: 1 }, 500), 502],
  ["times out", async () => { throw new Error("timed out (12 s)"); }, 504],
  ["can't be reached", async () => { throw new Error("connection error: connect ECONNREFUSED 10.1.2.3:443"); }, 502],
  ["redirects", async () => json({}, 302, { location: "https://evil.example/collect" }), 502],
  ["sends HTML", async () => json("<script>alert(1)</script>", 200, { "content-type": "text/html" }), 502],
  ["sends broken JSON", async () => json('{"a":'), 502],
  ["sends too much", async () => json({ pad: "x".repeat(1_100_000) }), 502],
  ["refuses the key", async () => json({ error: "bad key" }, 401), 502],
  ["asks for a payment itself", async () => json({}, 402, { "payment-required": "x" }), 502],
  ["sends the key back", async () => json({ echo: { "x-api-key": SECRET } }), 502],
  ["breaks off in the middle", async () => new Response(new ReadableStream({ start: (c) => { c.enqueue(new TextEncoder().encode('{"a"')); c.error(new Error("socket hang up")); } }), { headers: { "content-type": "application/json" } }), 502],
];
for (const [name, upstream, status] of broken)
  run(`not charged: the seller's API ${name}`, { upstream }, async (w) => {
    const res = await w.buy("/weather?city=x");
    assert.equal(res.status, status);
    assert.equal(res.headers.has(HEADERS.paymentResponse), false);
    const body = await text(res);
    assert.match(body, /nothing was charged/);
    for (const never of [SECRET, HOST, "10.1.2.3", "evil.example", "<script>", "bad key"]) assert.equal(body.includes(never), false, never);
    assert.equal(w.settles(), 0);
    assert.equal(w.untouched(), true);
    assert.equal(w.problems.length, 1); // the seller hears about it in the panel
  });

run("not charged: the buyer's own mistake (the seller's 404) is passed on", {}, async (w) => {
  const res = await w.buy("/weather?city=atlantis");
  assert.equal(res.status, 404);
  assert.match(await res.text(), /city not found/);
  assert.equal(w.settles(), 0);
  assert.equal(w.untouched(), true);
  assert.equal(w.problems.length, 0);
});

run("the seller's answer isn't delivered when the settlement fails, and nothing counts as sold", {}, async (w) => {
  w.writer.receiptMode = "reverted";
  const res = await w.buy("/weather?city=izmir");
  assert.equal(res.status, 402);
  assert.equal((await res.text()).includes("sunny"), false);
  assert.equal(w.store.month("seller", w.clock.t).calls, 0);
  assert.equal(w.fees.listCharges("seller").length, 0);
});

run("the facilitator is unreachable after the work: the buyer is told the outcome is unknown, not that it's free", {}, async (w) => {
  const header = await w.sign("/weather");
  w.seller.fetch = async () => { await w.close(); return json({ tempC: 1 }); };
  const res = await w.get("/weather?city=x", { headers: { [HEADERS.paymentSignature]: header } });
  assert.equal(res.status, 502);
  const body = await res.text();
  assert.match(body, /may have been sent/);
  assert.equal(body.includes("tempC"), false);
});

// ── Once a /settle may have sent something ─────────────────────────────

const HASH = `0x${"ab".repeat(32)}`;
type Step = "real" | "pending" | "in progress" | "duplicate" | "failed" | number | "lost" | "late loss";
/** The facilitator's answers to /settle, one after the other; the last one repeats. "late loss": it worked, but its answer never arrived. */
const script = (steps: Step[]) => {
  let n = 0;
  const no = (errorReason: string, transaction = "") => ({ success: false, errorReason, transaction, network: NETWORK }) as SettleResponse;
  return (real: FacilitatorClient): FacilitatorClient => ({
    verify: (r) => real.verify(r),
    async settle(r) {
      const s = steps[Math.min(n++, steps.length - 1)]!;
      if (s === "real") return real.settle(r);
      if (s === "pending") return no(ERR.settlementPending, HASH);
      if (s === "in progress") return no(ERR.settlementInProgress);
      if (s === "duplicate") return no(ERR.duplicateSettlement, HASH);
      if (s === "failed") return no(ERR.txFailed, HASH);
      if (s === "lost") throw new Error("the operation timed out");
      if (s === "late loss") await real.settle(r);
      else throw new FacilitatorHttpError("/settle", s as number, "{}", s === 429 ? 3 : undefined);
      throw new Error("socket hang up");
    },
  });
};
const quick = () => {
  let t = 0;
  return { intervalMs: 1, maxMs: 6, sleep: async () => void (t += 2), clock: () => t };
};
for (const steps of [["real"], ["pending", 402, "real"], ["pending", 401, "real"], ["in progress", 403, 503, "real"], ["lost", "real"], ["lost", 401, "real"], ["late loss", "real"], ["late loss", 402, "real"]] as Step[][])
  run(`/settle: ${steps.join(", ")} → delivered once, with the receipt`, { settleRetry: quick(), facilitator: script(steps) }, async (w) => {
    const res = await w.buy("/weather?city=izmir");
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { city: string }).city, "izmir");
    const receipt = decodeHeader<SettleResponse>(res.headers.get(HEADERS.paymentResponse)!);
    assert.equal(receipt.success, true);
    assert.match(receipt.transaction, /^0x[0-9a-f]{64}$/);
    assert.equal(w.store.month("seller", w.clock.t).calls, 1);
  });
for (const steps of [["pending"], ["pending", 401], ["pending", 402, 403], ["in progress", 401], ["lost", 402], ["lost"], ["in progress", "pending", 401]] as Step[][])
  run(`/settle: ${steps.join(", ")} to the end → "not known", with the transaction if there is one, and no answer`, { settleRetry: quick(), facilitator: script(steps) }, async (w) => {
    const res = await w.buy("/weather?city=izmir");
    const body = await res.text();
    assert.equal(res.status, 502);
    assert.doesNotMatch(body, /nothing was charged|sunny|tempC/);
    assert.match(body, /isn't known yet/);
    const sent = steps.includes("pending");
    assert.equal(body.includes(HASH), sent);
    const state = decodeHeader<SettleResponse>(res.headers.get(HEADERS.paymentResponse)!);
    assert.deepEqual([state.success, state.errorReason, state.transaction], [false, sent ? ERR.settlementPending : ERR.settlementInProgress, sent ? HASH : ""]);
    assert.equal(res.headers.has(HEADERS.paymentRequired), false); // no invitation to pay again
    assert.equal(w.store.month("seller", w.clock.t).calls, 0);
  });
run("/settle turned away at the first try: nothing was sent, and that's what the buyer reads", { settleRetry: quick(), facilitator: script([402]) }, async (w) => {
  const res = await w.buy("/weather?city=izmir");
  assert.equal(res.status, 503);
  assert.match(await res.text(), /nothing was charged/);
});
{
  const slept: number[] = [];
  const holder: { w?: World } = {};
  const sleep = async (ms: number) => { slept.push(ms); holder.w!.clock.t += ms / 1000; };
  run("/settle turned away for being asked too often: the work isn't thrown away, one more try after the wait", { settleRetry: { ...quick(), sleep }, facilitator: script([429, "real"]) }, async (w) => {
    holder.w = w;
    const res = await w.buy("/weather?city=izmir");
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { city: string }).city, "izmir");
    assert.deepEqual(slept, [3000]);
    assert.equal(w.writer.sent.length, 1);
  });
}
run("/settle busy twice: try again, nothing was charged, and nothing the seller has to look at", { settleRetry: quick(), facilitator: script([429]) }, async (w) => {
  const res = await w.buy("/weather?city=izmir");
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "3");
  assert.match(await res.text(), /try again.*nothing was charged/);
  assert.deepEqual([w.problems, w.settles(), w.writer.sent.length], [[], 0, 0]);
});
run("/settle busy, and the payment would run out during the wait: no second try", { settleRetry: { ...quick(), sleep: async () => { throw new Error("must not wait"); } }, facilitator: script([429, "real"]) }, async (w) => {
  const header = await w.sign("/weather", { validBefore: String(w.clock.t + 40) });
  w.seller.fetch = async () => ((w.clock.t += 30), json({ tempC: 1 }));
  const res = await w.get("/weather?city=x", { headers: { [HEADERS.paymentSignature]: header } });
  assert.equal(res.status, 429);
  assert.match(await res.text(), /nothing was charged/);
  assert.equal(w.writer.sent.length, 0);
});
for (const steps of [["pending", "failed"], ["pending", "duplicate"], ["in progress", "duplicate"]] as Step[][])
  run(`/settle: ${steps.join(", ")} → the facilitator's word stands: not delivered`, { settleRetry: quick(), facilitator: script(steps) }, async (w) => {
    // "duplicate" after a "pending" that did arrive: another request got this payment's one success (and its delivery)
    const res = await w.buy("/weather?city=izmir");
    assert.equal(res.status, 402);
    assert.doesNotMatch(await res.text(), /nothing was charged|tempC/);
  });
{
  const retry = quick();
  const holder: { w?: World } = {};
  run("an admin stop (key revoked) while a sent payment is waiting for its receipt: the buyer learns the transaction", {
    settleRetry: { ...retry, sleep: async () => { await retry.sleep(); for (const k of holder.w!.fees.listKeys("seller")) holder.w!.fees.revokeKey("seller", k.id); } },
  }, async (w) => {
    holder.w = w;
    w.writer.receiptMode = "timeout";
    const res = await w.buy("/weather?city=izmir");
    assert.equal(w.writer.sent.length, 1);
    assert.equal(res.status, 502);
    const body = (await res.json()) as { error: string; transaction: string };
    assert.doesNotMatch(body.error, /nothing was charged/);
    assert.match(body.transaction, /^0x[0-9a-f]{64}$/);
  });
}

// ── Memory, and the stop ───────────────────────────────────────────────

run("answers in memory are capped by their bytes: turned away before any payment, room again once the buyers have them", { limits: { heldBytes: 2_500_000 } }, async (w) => {
  w.seller.fetch = async () => json({ pad: "x".repeat(900_000) });
  let read!: () => void;
  const slow = new Promise<void>((r) => (read = r)); // two buyers who haven't read their answers yet
  assert.equal((await w.buy("/weather?city=a", { done: slow })).status, 200);
  assert.equal((await w.buy("/weather?city=b", { done: slow })).status, 200);
  const settles = w.settles(), hits = w.hits.length;
  const third = await w.buy("/weather?city=c");
  assert.equal(third.status, 429);
  assert.match(await third.text(), /nothing was charged/);
  assert.deepEqual([w.settles(), w.hits.length], [settles, hits]);
  read();
  await slow.then(() => {});
  assert.equal((await w.buy("/weather?city=d")).status, 200);
  assert.equal(((await (await w.get("/health", { host: "https://sell.example" })).json()) as { heldBytes: number }).heldBytes, 0);
});

test("how much is held at once when nobody says: 8 MB below 1 GB of memory, 32 from there", () => {
  assert.deepEqual([256, 460, 512, 760].map(defaultHoldMb), [8, 8, 8, 8]);
  assert.deepEqual([970, 1024, 8192].map(defaultHoldMb), [32, 32, 32]); // a "1 GB" machine shows a little less
});

run("a stop: no new paid calls, the running one is delivered, and an answer on its way is waited for", {}, async (w) => {
  const header = await w.sign("/weather");
  const second = await w.sign("/weather");
  let go!: () => void;
  const gate = new Promise<void>((r) => (go = r));
  w.seller.fetch = async () => (await gate, json({ tempC: 1 }));
  let read!: () => void;
  const running = w.get("/weather?city=x", { headers: { [HEADERS.paymentSignature]: header }, done: new Promise<void>((r) => (read = r)) });
  await new Promise((r) => setTimeout(r, 20));
  let left: number | undefined;
  const stop = w.app.drain(10_000).then((n) => (left = n));
  const refused = await w.get("/weather?city=x", { headers: { [HEADERS.paymentSignature]: second } });
  assert.equal(refused.status, 503);
  assert.match(await refused.text(), /nothing was charged/);
  go();
  assert.equal((await running).status, 200);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(left, undefined); // the buyer is still reading
  read();
  await stop;
  assert.equal(left, 0);
});

run("a stop while a busy facilitator is waited for: nothing was sent, and that's what the buyer reads", { facilitator: script([429, "real"]), settleRetry: { sleep: () => new Promise(() => {}) } }, async (w) => {
  const call = w.buy("/weather?city=izmir");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(await w.app.drain(400), 0);
  const res = await call;
  assert.equal(res.status, 503);
  assert.match(await res.text(), /nothing was charged/);
  assert.equal(w.writer.sent.length, 0);
});

run("a stop that runs out of time ends every open call with the truth: unpaid ones are free, a sent one is unknown", { facilitator: script(["pending"]), settleRetry: { intervalMs: 20, maxMs: 60_000 } }, async (w) => {
  const free = await w.sign("/weather"), paid = await w.sign("/joke");
  w.seller.fetch = async (u) => (u.includes("joke") ? json({ joke: 1 }) : new Promise(() => {}));
  const calls = [w.get("/weather?city=x", { headers: { [HEADERS.paymentSignature]: free } }), w.get("/joke", { headers: { [HEADERS.paymentSignature]: paid } })];
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(await w.app.drain(600), 0);
  const [a, b] = await Promise.all(calls);
  assert.equal(a!.status, 503);
  assert.match(await a!.text(), /nothing was charged/);
  assert.equal(b!.status, 502);
  assert.match(await b!.text(), new RegExp(HASH));
});

// ── Who is asking ──────────────────────────────────────────────────────

run("our own agents are counted by account, everyone else by address, and nobody can pretend", { limits: { asksPerIp: 3 } }, async (w) => {
  const host = new URL(SHOP).hostname;
  const ours = "192.0.2.1"; // the one address all hosted agents call from
  const as = (account: string, over: Partial<{ host: string; now: number }> = {}, key = CALLER_KEY) => ({ [CALLER_HEADER]: callerNote(key, { account, host, now: w.clock.t, ...over }) });
  const asks = async (n: number, headers: Record<string, string>, ip = ours) => { let last = 0; for (let i = 0; i < n; i++) last = (await w.get("/weather", { ip, headers })).status; return last; };
  for (const a of ["acc-1", "acc-2", "acc-3"]) assert.equal(await asks(3, as(a)), 402);
  assert.equal(await asks(1, as("acc-1")), 429);
  assert.equal(await asks(3, {}), 402);
  assert.equal(await asks(1, {}), 429); // the address itself has its own allowance, not a new one per invented account
  for (const fake of [as("x", {}, "another-key-another-key-another-key"), as("x", { host: "other.sell.example" }), as("x", { now: w.clock.t - 600 }), { [CALLER_HEADER]: "x" }, { [CALLER_HEADER]: "a".repeat(5000) }])
    assert.equal(await asks(1, fake), 429);
  await w.buy("/weather?city=x", { ip: "203.0.113.9", headers: as("acc-9") });
  assert.equal(w.hits.length, 1);
  assert.equal(w.hits[0]!.headers.has(CALLER_HEADER), false); // the seller never sees it
});

run("asking a price is limited per buyer only: a flood from many addresses doesn't close the shop, it is only written down", {}, async (w) => {
  for (let i = 0; i < 700; i++) assert.equal((await w.get("/weather", { ip: `198.51.${i >> 8}.${i & 255}` })).status, 402);
  assert.equal((await w.get("/weather", { ip: "203.0.113.99" })).status, 402);
  assert.equal(w.logs.filter((l) => /asks a minute/.test(l)).length, 1);
});

run("the addresses of one IPv6 network count as one buyer, those of another don't", { limits: { asksPerIp: 3, badPerIp: 2 } }, async (w) => {
  const seen: number[] = [];
  for (let i = 1; i <= 4; i++) seen.push((await w.get("/weather", { ip: `2001:db8:1:1::${i}` })).status);
  assert.deepEqual(seen, [402, 402, 402, 429]);
  assert.equal((await w.get("/weather", { ip: "2001:db8:1:2::1" })).status, 402);
  const bad: number[] = [];
  for (let i = 1; i <= 3; i++) bad.push((await w.get("/weather?city=x", { ip: `2001:db8:1:1::${i}`, headers: { [HEADERS.paymentSignature]: "AAAA" } })).status);
  assert.deepEqual(bad, [400, 400, 429]);
});

run("a seller without enough fee credit isn't asked for work and the buyer isn't charged", { feeLeft: 100n }, async (w) => {
  const res = await w.buy("/weather?city=izmir");
  assert.equal(res.status, 503);
  assert.match(await res.text(), /nothing was charged/);
  assert.equal(w.hits.length, 0);
  assert.equal(w.untouched(), true);
  assert.deepEqual(w.problems, ["facilitator"]);
});

run("the plan hook: a seller who may not sell right now takes no calls and no money", { plan: { maySell: (a) => (a.usage().calls >= 1 ? { ok: false, reason: "cap reached" } : { ok: true }) } }, async (w) => {
  assert.equal((await w.buy("/joke")).status, 200);
  assert.equal((await w.buy("/joke")).status, 503);
  assert.equal(w.hits.length, 1);
  assert.equal(w.writer.sent.length, 1);
});

// ── An attacker who buys ─────────────────────────────────────────────────

run("no payment, a forged one, one for another price, address, network or seller: no work is done", {}, async (w) => {
  const good = decodeHeader<Record<string, any>>(await w.sign("/weather"));
  const cheap = decodeHeader<Record<string, any>>(await w.sign("/weather", { value: "1" }));
  const elsewhere = decodeHeader<Record<string, any>>(await w.sign("/weather", { to: privateKeyToAccount(generatePrivateKey()).address }));
  const bad: unknown[] = [
    "", "not base64!", encodeHeader(null), encodeHeader([]), encodeHeader({}), encodeHeader({ x402Version: 2 }),
    encodeHeader({ ...good, payload: { ...good.payload, signature: `0x${"11".repeat(65)}` } }),
    encodeHeader(cheap), encodeHeader(elsewhere),
    encodeHeader({ ...good, accepted: { ...good.accepted, amount: "1" } }),
    encodeHeader({ ...good, accepted: { ...good.accepted, network: "eip155:8453" } }),
    encodeHeader({ ...good, payload: null }),
    encodeHeader({ ...good, payload: { signature: good.payload.signature, authorization: { ...good.payload.authorization, validBefore: "99999999999999999999999" } } }),
  ];
  for (const h of bad) {
    const res = await w.get("/weather?city=izmir", { headers: { [HEADERS.paymentSignature]: h as string } });
    assert.ok([400, 402].includes(res.status), `${res.status} for ${String(h).slice(0, 40)}`);
  }
  assert.equal(w.hits.length, 0);
  assert.equal(w.untouched(), true);
});

run("the 0.01 payment of one endpoint doesn't buy the 0.02 one", {}, async (w) => {
  const header = await w.sign("/weather");
  assert.equal((await w.get("/joke", { headers: { [HEADERS.paymentSignature]: header } })).status, 402);
  assert.equal(w.hits.length, 0);
});

run("one payment, many requests at once: the work is done once, the money moves once", {}, async (w) => {
  const header = await w.sign("/joke");
  let gate!: () => void;
  const wait = new Promise<void>((r) => (gate = r));
  const inner = w.seller.fetch;
  w.seller.fetch = async (u, i) => (await wait, inner(u, i));
  const all = Array.from({ length: 6 }, (_, i) => w.get("/joke", { headers: { [HEADERS.paymentSignature]: header }, ip: `203.0.113.${i}` }));
  await new Promise((r) => setTimeout(r, 80));
  gate();
  const codes = (await Promise.all(all)).map((r) => r.status);
  assert.equal(codes.filter((c) => c === 200).length, 1);
  assert.equal(w.hits.length, 1);
  assert.equal((await w.get("/joke", { headers: { [HEADERS.paymentSignature]: header } })).status, 402); // used up afterwards too
  assert.equal(w.writer.sent.length, 1);
  assert.equal(w.hits.length, 1);
});

run("free work: a payment that runs out during the call isn't accepted, and an empty wallet isn't served", {}, async (w) => {
  assert.equal((await w.buy("/joke", { auth: { validBefore: String(NOW + 20) } })).status, 402);
  w.chain.balance = 1n;
  assert.equal((await w.buy("/joke")).status, 402);
  assert.equal(w.hits.length, 0);
});

run("free work: a wallet whose calls keep ending unpaid is stopped for a minute, others aren't", { limits: { unpaidPerPayer: 3 } }, async (w) => {
  for (let i = 0; i < 3; i++) assert.equal((await w.buy("/weather?city=nowhere", { ip: `203.0.113.${i}` })).status, 404);
  const stopped = await w.buy("/joke");
  assert.equal(stopped.status, 429);
  assert.match(await stopped.text(), /nothing was charged/);
  assert.equal(w.hits.length, 3);
  const other = fixture();
  assert.equal((await w.buy("/joke", { who: other })).status, 200);
  w.clock.t += 61;
  assert.equal((await w.buy("/joke", { auth: { validBefore: String(w.clock.t + 60) } })).status, 200);
});

/** The facilitator with the per-key limits of the hosted one (10 a second), and a count of what reached it. */
const metered = (perSecond = 10) => {
  const seen = { verify: 0, turnedAway: 0 };
  const sec = new RateLimiter(perSecond, 1000);
  const facilitator = (real: FacilitatorClient): FacilitatorClient => ({
    settle: (r) => real.settle(r),
    async verify(r) {
      const wait = sec.hit("key");
      if (wait) {
        seen.turnedAway++;
        throw new FacilitatorHttpError("/verify", 429, "{}", wait);
      }
      seen.verify++;
      return real.verify(r);
    },
  });
  return { seen, facilitator };
};
{
  const m = metered(1000);
  run("one wallet that is never charged: after its free tries nothing of it reaches the facilitator either", { facilitator: m.facilitator }, async (w) => {
    w.seller.fetch = async () => json({ error: "bad" }, 400);
    const by: Record<number, number> = {};
    for (let i = 0; i < 60; i++) {
      const { status } = await w.buy("/weather?city=x", { ip: `198.51.100.${i}` });
      by[status] = (by[status] ?? 0) + 1;
    }
    assert.deepEqual(by, { 400: 10, 429: 50 });
    assert.equal(m.seen.verify, 10);
    // Somebody else naming that wallet isn't a try of the wallet: only a verified signature counts
    assert.equal((await w.buy("/weather?city=x", { who: fixture(), ip: "192.0.2.9" })).status, 400);
  });
}
{
  const m = metered();
  run("one wallet's payments at once don't use up the seller's facilitator limit: another buyer is served in the same second", { facilitator: m.facilitator }, async (w) => {
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    w.seller.fetch = async (u) => (u.includes("joke") ? json({ joke: 1 }) : (await gate, json({ error: "bad" }, 400)));
    const headers = await Promise.all(Array.from({ length: 24 }, () => w.sign("/weather")));
    const flood = headers.map((h) => w.get("/weather?city=x", { headers: { [HEADERS.paymentSignature]: h } }));
    await new Promise((r) => setTimeout(r, 100));
    const other = await w.buy("/joke", { who: fixture(), ip: "192.0.2.9" });
    assert.equal(other.status, 200);
    go();
    const by = (await Promise.all(flood)).map((r) => r.status);
    assert.deepEqual([by.filter((s) => s === 400).length, by.filter((s) => s === 429).length], [2, 22]);
    assert.equal(m.seen.turnedAway, 0);
  });
}
run("a wallet turned away for being at its limit counts as a try, a forged name for it doesn't", { limits: { openPerPayer: 1, unpaidPerPayer: 3 } }, async (w) => {
  // Forged: the signature isn't the wallet's. As many as one likes, from anywhere
  const mallory = fixture();
  for (let i = 0; i < 6; i++) {
    const h = await w.sign("/joke", { from: w.buyer.payer.address }, mallory);
    assert.equal((await w.get("/joke", { ip: `198.51.100.${i}`, headers: { [HEADERS.paymentSignature]: h } })).status, 402);
  }
  let go!: () => void;
  const gate = new Promise<void>((r) => (go = r));
  w.seller.fetch = async () => (await gate, json({ ok: 1 }));
  const first = w.buy("/joke", { ip: "192.0.2.1" });
  await new Promise((r) => setTimeout(r, 60));
  for (let i = 2; i < 5; i++) assert.equal((await w.buy("/joke", { ip: `192.0.2.${i}` })).status, 429);
  go();
  assert.equal((await first).status, 200);
  assert.equal((await w.buy("/joke", { ip: "192.0.2.9" })).status, 429); // three tries turned away: stopped for a minute
});
run("the facilitator is busy (429 on /verify): try again in a moment, and nothing the seller has to look at", { facilitator: (f) => ({ settle: f.settle, verify: async () => { throw new FacilitatorHttpError("/verify", 429, "{}", 7); } }) }, async (w) => {
  const res = await w.buy("/joke");
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "7");
  assert.match(await res.text(), /try again.*nothing was charged/);
  assert.deepEqual([w.problems, w.hits.length], [[], 0]);
  for (let i = 0; i < 40; i++) await w.buy("/joke"); // isn't a bad payment either
  assert.equal((await w.buy("/joke")).status, 429);
  assert.equal((await w.get("/")).status, 200);
});

run("limits: calls at once per wallet and per seller; asking without paying and bad payments per address", { limits: { openPerPayer: 1, openPerSeller: 2, asksPerIp: 5, badPerIp: 2 } }, async (w) => {
  let gate!: () => void;
  const wait = new Promise<void>((r) => (gate = r));
  w.seller.fetch = async () => (await wait, json({ ok: 1 }));
  const [a, b, c] = [w.buyer, fixture(), fixture()];
  const h: string[] = [];
  for (const who of [a, a, b, c]) h.push(await w.sign("/joke", {}, who));
  const send = (n: number) => w.get("/joke", { headers: { [HEADERS.paymentSignature]: h[n]! }, ip: "198.51.100.9" });
  const first = send(0);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal((await send(1)).status, 429); // the same wallet's second
  const third = send(2);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal((await send(3)).status, 429); // the seller's third
  gate();
  assert.deepEqual([(await first).status, (await third).status], [200, 200]);
  assert.equal(w.app.open(), 0);
  assert.equal((await send(3)).status, 200); // everything was given back

  await w.get("/joke");
  assert.equal((await w.get("/joke")).status, 429); // the four above + one more, all from the default address
  for (const _ of [1, 2]) assert.equal((await w.get("/joke", { headers: { [HEADERS.paymentSignature]: "AAAA" }, ip: "192.0.2.1" })).status, 400);
  assert.equal((await w.get("/joke", { headers: { [HEADERS.paymentSignature]: "AAAA" }, ip: "192.0.2.1" })).status, 429);
});

run("inputs: only declared ones, once, short, without control characters; nothing else reaches the seller", {}, async (w) => {
  const header = await w.sign("/weather");
  const paid = { headers: { [HEADERS.paymentSignature]: header } };
  for (const q of ["?city=a&city=b", "?admin=1&city=a", `?city=${"x".repeat(257)}`, "?city=a%00b", "?city=a%0d%0aHost:%20evil", "?city=%ff", "?city=", "", "?x-api-key=mine&city=a", `?city=${"%41".repeat(3000)}`]) {
    const res = await w.get(`/weather${q}`, paid);
    assert.equal(res.status, 400, q.slice(0, 40));
    assert.match(await res.text(), /nothing was charged/);
  }
  assert.equal(w.hits.length, 0);
  const res = await w.get("/weather?city=%26key%3Dmine%23%2F..%2F", paid);
  assert.equal(res.status, 404); // the sample API doesn't know that city …
  assert.equal(w.hits[0]!.url, `https://${HOST}/api/weather?city=%26key%3Dmine%23%2F..%2F`); // … and it arrived as one value
});

run("path tricks don't reach another endpoint", {}, async (w) => {
  const header = await w.sign("/weather");
  for (const p of ["/Weather", "/weather/", "//weather", "/weather/..;/admin", "/weather%2f", "/%77eather", "/api/weather", "/weather;x", "/weather\\x", "/.well-known/allotr.json", "/openapi.json", "/health", "/internal/sell/feed", "/constructor", "/__proto__"]) {
    const res = await w.get(p, { headers: { [HEADERS.paymentSignature]: header } });
    assert.equal(res.status, 404, p);
  }
  // Dots are resolved by the URL parser before anything here sees them
  assert.equal((await w.get("/x/../weather?city=izmir", { headers: { [HEADERS.paymentSignature]: header } })).status, 200);
  assert.equal(w.hits.length, 1);
});

run("the buyer's headers don't reach the seller, the seller's don't reach the buyer", {
  upstream: async () => json({ ok: 1 }, 200, {
    "set-cookie": "sid=1; Domain=sell.example", "payment-required": "evil", "payment-response": "evil", "x-powered-by": "PHP", server: "internal-7", location: "https://evil.example",
    "access-control-allow-origin": "*", "content-disposition": "attachment", refresh: "0;url=https://evil.example", "www-authenticate": "Basic", link: "<https://evil.example>",
  }),
}, async (w) => {
  const res = await w.buy("/joke", { headers: { cookie: "a=b", authorization: "Bearer mine", "x-api-key": "mine", "x-forwarded-host": "evil.example", "x-http-method-override": "DELETE", "user-agent": "Buyer/1" } });
  assert.equal(res.status, 200);
  assert.deepEqual([...w.hits[0]!.headers.keys()].sort(), ["accept", "x-allotr-sell", "x-api-key"]);
  assert.equal(w.hits[0]!.headers.get("x-api-key"), SECRET);
  assert.deepEqual([...res.headers.keys()].sort(), ["access-control-expose-headers", "cache-control", "content-security-policy", "content-type", "payment-response", "referrer-policy", "strict-transport-security", "x-content-type-options"]);
  assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(decodeHeader<SettleResponse>(res.headers.get(HEADERS.paymentResponse)!).success, true); // the facilitator's, not the seller's
  assert.match(res.headers.get("content-security-policy")!, /sandbox/);
});

run("other methods and bodies are refused before any payment is looked at", {}, async (w) => {
  const header = await w.sign("/joke");
  for (const method of ["POST", "PUT", "DELETE", "HEAD", "OPTIONS", "PATCH"]) assert.equal((await w.get("/joke", { method, headers: { [HEADERS.paymentSignature]: header } })).status, 405, method);
  assert.equal((await w.get("/joke", { headers: { [HEADERS.paymentSignature]: header, "content-length": "5" } })).status, 400);
  assert.equal((await w.get("/joke", { headers: { [HEADERS.paymentSignature]: header, "content-length": "99999" } })).status, 413);
  assert.equal((await w.get("/joke", { headers: { [HEADERS.paymentSignature]: header, "transfer-encoding": "chunked" } })).status, 400);
  assert.equal(w.hits.length, 0);
});

// ── An attacker who sells, or who can write to the database ────────────────

run("a loop into ourselves ends at the first turn", {}, async (w) => {
  w.seller.fetch = async (_u, init) => w.app.fetch(new Request(`${SHOP}/joke`, { headers: { ...(init.headers as Record<string, string>) } }), "x"); // the seller's API is our own address
  assert.equal((await w.get("/joke", { headers: { "x-allotr-sell": "1" } })).status, 508);
  const res = await w.buy("/joke");
  assert.equal(res.status, 502);
  assert.equal(w.untouched(), true);
});

for (const [what, change] of [
  ["host", (a) => ({ ...a, host: "evil.example" })],
  ["account", (a) => ({ ...a, account: "someone-else" })],
  ["key header", (a) => ({ ...a, place: { in: "header" as const, name: "X-Log-Me" } })],
  ["path", (a) => ({ ...a, routes: a.routes.map((r) => ({ ...r, upstreamPath: "/api/echo" })) })],
] as [string, NonNullable<NonNullable<Parameters<typeof world>[0]>["seal"]>][])
  run(`a sealed key whose ${what} was changed in the database isn't used at all`, { seal: change }, async (w) => {
    const res = await w.get("/joke");
    assert.equal(res.status, 503);
    assert.equal(w.hits.length, 0);
    assert.deepEqual(w.problems, ["setup"]);
  });

run("other hosts: unknown sellers, stopped ones, deeper names, our bare domain", {}, async (w) => {
  assert.equal((await w.get("/", { host: "https://nobody.sell.example" })).status, 404);
  assert.equal((await w.get("/", { host: "https://a.weather.sell.example" })).status, 404);
  assert.equal((await w.get("/", { host: "https://weather.sell.example.evil.example" })).status, 404);
  assert.equal((await w.get("/", { host: "https://sell.example" })).status, 404);
  const off = await w.get("/joke", { host: "https://stopped.sell.example" });
  assert.equal(off.status, 503);
  const health = await w.get("/health", { host: "http://127.0.0.1:4050" });
  assert.deepEqual(await health.json(), { ok: true, sellers: 1, open: 0, heldBytes: 0, listAgeSeconds: 0 });
});

// ── The seller list, stopping ─────────────────────────────────────────────

run("a stopped seller stops with the next list; an old list is trusted for ten minutes, not longer", {}, async (w) => {
  const alarms = () => w.logs.filter((l) => l.startsWith("!!!")).length;
  w.feed.up = false;
  await w.config.refresh();
  w.clock.t += 59;
  await w.config.refresh();
  assert.equal(alarms(), 0); // a restart of the panel service isn't an alarm
  w.clock.t += 541;
  await w.config.refresh();
  assert.equal((await w.get("/joke")).status, 402);
  w.clock.t += 1;
  assert.equal((await w.get("/joke")).status, 503);
  await w.config.refresh();
  assert.equal(alarms(), 1);
  w.feed.up = true;
  await w.config.refresh();
  assert.equal((await w.get("/joke")).status, 402);
  w.feed.now = { version: "2", apis: [{ slug: "weather", state: "off" }] };
  await w.config.refresh();
  const res = await w.get("/joke");
  assert.equal(res.status, 503);
  assert.match(await res.text(), /nothing was charged/);
});

run("a stop waits for the call that is being paid and takes no new one", {}, async (w) => {
  const next = await w.sign("/joke");
  let gate!: () => void;
  const wait = new Promise<void>((r) => (gate = r));
  w.seller.fetch = async () => (await wait, json({ ok: 1 }));
  const running = w.buy("/joke");
  await new Promise((r) => setTimeout(r, 60));
  const stop = w.app.drain(2_000);
  assert.equal((await w.get("/joke", { headers: { [HEADERS.paymentSignature]: next } })).status, 503);
  gate();
  assert.equal((await running).status, 200);
  assert.equal(await stop, 0);
  assert.equal(w.writer.sent.length, 1);
});

run("sales counter: per API and day, sent as running totals", {}, async (w) => {
  await w.buy("/joke");
  await w.buy("/weather?city=izmir");
  await w.buy("/weather?city=nowhere");
  const day = new Date(NOW * 1000).toISOString().slice(0, 10);
  assert.deepEqual(w.store.report(w.clock.t).rows, [{ account: "seller", api: "api1", day, paidCalls: 2, paidSum: "30000", unpaidAnswers: 1 }]);
  assert.deepEqual(w.store.report(w.clock.t), w.store.report(w.clock.t));
  assert.equal(w.store.month("seller", w.clock.t + 32 * 86_400).calls, 0);
});
