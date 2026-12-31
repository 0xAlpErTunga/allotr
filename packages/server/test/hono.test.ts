// Middleware behaviour: the 402 response, the order of the flow, no settlement on a failed request.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { HEADERS, decodeHeader, encodeHeader, ERR, type PaymentRequired, type SettleResponse, type VerifyResponse } from "@allotrxyz/shared";
import { createFacilitator, MemorySettlementStore } from "@allotrxyz/facilitator";
import { FacilitatorHttpError } from "../src/facilitator-client.ts";
import { paymentMiddleware, type FacilitatorClient, type Routes } from "../src/index.ts";
import { FakeChain, FakeWriter, fixture, networks, now } from "../../facilitator/test/helpers.ts";

// A fake facilitator that records the order of calls.
function stubFacilitator(opts: { verify?: Partial<VerifyResponse>; settle?: Partial<SettleResponse> } = {}) {
  const calls: string[] = [];
  const client: FacilitatorClient = {
    async verify() {
      calls.push("verify");
      return { isValid: true, payer: "0xpayer", ...opts.verify };
    },
    async settle() {
      calls.push("settle");
      return { success: true, transaction: `0x${"ab".repeat(32)}`, network: "eip155:84532", payer: "0xpayer", ...opts.settle };
    },
  };
  return { client, calls };
}

async function makeApp(client: FacilitatorClient, calls: string[], payTo: string) {
  const routes: Routes = {
    "GET /paid": { price: "0.01", payTo: payTo as `0x${string}` },
    "GET /upfront": { price: "0.01", payTo: payTo as `0x${string}`, flow: "upfront" },
    "GET /broken": { price: "0.01", payTo: payTo as `0x${string}` },
  };
  const app = new Hono();
  app.use(paymentMiddleware(client, routes, { now }));
  app.get("/free", (c) => c.text("free"));
  app.get("/paid", (c) => { calls.push("handler"); return c.json({ data: "secret data" }); });
  app.get("/upfront", (c) => { calls.push("handler"); return c.json({ data: "expensive data" }); });
  app.get("/broken", (c) => { calls.push("handler"); return c.json({ error: "missing" }, 404); });
  return app;
}

async function paidHeader(f: ReturnType<typeof fixture>) {
  const req = await f.request();
  return { [HEADERS.paymentSignature]: encodeHeader(req.paymentPayload) };
}

test("a free endpoint isn't touched", async () => {
  const { client, calls } = stubFacilitator();
  const app = await makeApp(client, calls, fixture().payTo);
  const res = await app.request("/free");
  assert.equal(res.status, 200);
  assert.deepEqual(calls, []);
});

test("no payment → 402 + price information in the PAYMENT-REQUIRED header", async () => {
  const f = fixture();
  const { client, calls } = stubFacilitator();
  const app = await makeApp(client, calls, f.payTo);
  const res = await app.request("http://api.test/paid");

  assert.equal(res.status, 402);
  const pr = decodeHeader<PaymentRequired>(res.headers.get(HEADERS.paymentRequired)!);
  assert.equal(pr.x402Version, 2);
  assert.equal(pr.resource.url, "http://api.test/paid");
  assert.deepEqual(pr.accepts[0], { ...f.requirements, maxTimeoutSeconds: 120 });
  assert.match(res.headers.get("access-control-expose-headers") ?? "", /PAYMENT-REQUIRED/);
  assert.deepEqual(calls, []); // the facilitator was never called
});

test("malformed PAYMENT-SIGNATURE → 400", async () => {
  const { client, calls } = stubFacilitator();
  const app = await makeApp(client, calls, fixture().payTo);
  const res = await app.request("/paid", { headers: { [HEADERS.paymentSignature]: "not*base64!!" } });
  assert.equal(res.status, 400);
  assert.deepEqual(calls, []);
});

test("a check written for other terms (a different amount) gets a 402 without going to the facilitator", async () => {
  const f = fixture();
  const { client, calls } = stubFacilitator();
  const app = await makeApp(client, calls, f.payTo);
  const req = await f.request();
  req.paymentPayload.accepted.amount = "1";
  const res = await app.request("/paid", { headers: { [HEADERS.paymentSignature]: encodeHeader(req.paymentPayload) } });
  assert.equal(res.status, 402);
  assert.deepEqual(calls, []);
});

test("if the facilitator rejects the check: 402 with the reason in the 'error' field; the handler doesn't run", async () => {
  const f = fixture();
  const { client, calls } = stubFacilitator({ verify: { isValid: false, invalidReason: ERR.insufficientFunds } });
  const app = await makeApp(client, calls, f.payTo);
  const res = await app.request("/paid", { headers: await paidHeader(f) });
  assert.equal(res.status, 402);
  assert.equal(decodeHeader<PaymentRequired>(res.headers.get(HEADERS.paymentRequired)!).error, ERR.insufficientFunds);
  assert.deepEqual(calls, ["verify"]);
});

test("authorization flow: verify → handler → settle; PAYMENT-RESPONSE in the response", async () => {
  const f = fixture();
  const { client, calls } = stubFacilitator();
  const app = await makeApp(client, calls, f.payTo);
  const res = await app.request("/paid", { headers: await paidHeader(f) });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { data: "secret data" });
  assert.deepEqual(calls, ["verify", "handler", "settle"]);
  const receipt = decodeHeader<SettleResponse>(res.headers.get(HEADERS.paymentResponse)!);
  assert.equal(receipt.success, true);
  assert.equal(receipt.transaction, `0x${"ab".repeat(32)}`);
});

test("a paid answer isn't for a shared cache, whatever the handler says; neither is a price", async () => {
  const f = fixture();
  const { client } = stubFacilitator();
  const app = new Hono();
  app.use(paymentMiddleware(client, { "GET /paid": { price: "0.01", payTo: f.payTo } }, { now }));
  let says: string | undefined;
  app.get("/paid", (c) => (says === undefined ? c.json({ data: 1 }) : c.json({ data: 1 }, 200, { "cache-control": says })));
  app.get("/free", (c) => c.json({ data: 1 }, 200, { "cache-control": "public, max-age=60" }));
  for (const [given, sent] of [[undefined, "no-store"], ["public, max-age=60", "no-store"], ["max-age=60, s-maxage=600", "no-store"], ['private="x-secret", max-age=60', "no-store"], ["private, max-age=60", "private, max-age=60"], ["no-store", "no-store"]] as const) {
    says = given;
    const res = await app.request("/paid", { headers: await paidHeader(f) });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), sent, String(given));
  }
  assert.equal((await app.request("/paid")).headers.get("cache-control"), "no-store");
  assert.equal((await app.request("/free")).headers.get("cache-control"), "public, max-age=60");
});

test("an answer that wasn't paid for leaves nothing of the handler's behind, headers included; what the app set itself stays", async () => {
  const f = fixture();
  for (const settle of [async () => ({ success: false, errorReason: ERR.txFailed, transaction: "", network: "eip155:84532" }), async () => { throw new Error("down"); }]) {
    const app = new Hono();
    app.use(async (c, next) => { c.header("Access-Control-Allow-Origin", "*"); c.header("Set-Cookie", "app=1", { append: true }); await next(); });
    app.use(paymentMiddleware({ ...stubFacilitator().client, settle } as FacilitatorClient, { "GET /paid": { price: "0.01", payTo: f.payTo } }, { now, log: () => {} }));
    app.get("/paid", (c) => {
      c.header("X-Result", "secret");
      c.header("Set-Cookie", "session=secret", { append: true });
      return c.json({ data: "secret" }, 200, { "cache-control": "public, max-age=60", location: "https://files.example/secret" });
    });
    const res = await app.request("/paid", { headers: await paidHeader(f) });
    assert.ok([402, 502].includes(res.status));
    assert.ok(!JSON.stringify([...res.headers]).includes("secret") && !(await res.text()).includes("secret"));
    assert.deepEqual([res.headers.get("cache-control"), res.headers.get("access-control-allow-origin"), res.headers.getSetCookie()], ["no-store", "*", ["app=1"]]);
  }
});

test("what a handler exposes to browsers stays exposed next to the receipt", async () => {
  const f = fixture();
  const app = new Hono();
  app.use(paymentMiddleware(stubFacilitator().client, { "GET /paid": { price: "0.01", payTo: f.payTo } }, { now }));
  app.get("/paid", (c) => c.json({}, 200, { "access-control-expose-headers": "X-Own" }));
  const res = await app.request("/paid", { headers: await paidHeader(f) });
  assert.equal(res.headers.get("access-control-expose-headers"), "X-Own, PAYMENT-REQUIRED, PAYMENT-RESPONSE");
});

test("a price that comes to nothing fails at startup", () => {
  const { client } = stubFacilitator();
  for (const price of ["0", "0.0000001", "-1"]) assert.throws(() => paymentMiddleware(client, { "GET /paid": { price, payTo: fixture().payTo } }), /must be at least 0\.000001 USDC/, price);
  paymentMiddleware(client, { "GET /paid": { price: "0.000001", payTo: fixture().payTo } });
});

test("if the handler fails (404) nothing is settled and the agent's money stays where it is", async () => {
  const f = fixture();
  const { client, calls } = stubFacilitator();
  const app = await makeApp(client, calls, f.payTo);
  const res = await app.request("/broken", { headers: await paidHeader(f) });
  assert.equal(res.status, 404);
  assert.deepEqual(calls, ["verify", "handler"]);
  assert.equal(res.headers.get(HEADERS.paymentResponse), null);
});

test("if settlement fails the handler's data does NOT go to the agent; 402 + PAYMENT-RESPONSE(success:false)", async () => {
  const f = fixture();
  const { client, calls } = stubFacilitator({ settle: { success: false, errorReason: ERR.nonceUsed, transaction: "" } });
  const app = await makeApp(client, calls, f.payTo);
  const res = await app.request("/paid", { headers: await paidHeader(f) });

  assert.equal(res.status, 402);
  const text = await res.text();
  assert.doesNotMatch(text, /secret data/);
  const receipt = decodeHeader<SettleResponse>(res.headers.get(HEADERS.paymentResponse)!);
  assert.equal(receipt.success, false);
  assert.equal(receipt.errorReason, ERR.nonceUsed);
});

test("a facilitator error (e.g. 402 no fee credit on /settle) → 502, the handler's data isn't sent; a /verify error → 502 before the handler", async () => {
  const f = fixture();
  const calls: string[] = [];
  const failing = (step: "verify" | "settle"): FacilitatorClient => ({
    async verify() {
      calls.push("verify");
      if (step === "verify") throw new Error("facilitator /verify → HTTP 429: rate limited");
      return { isValid: true, payer: "0xpayer" };
    },
    async settle() {
      calls.push("settle");
      throw new Error('facilitator /settle → HTTP 402: {"error":"fee_credit_insufficient"}');
    },
  });
  const logs: string[] = [];
  const app = new Hono();
  app.use(paymentMiddleware(failing("settle"), { "GET /paid": { price: "0.01", payTo: f.payTo as `0x${string}` } }, { log: (m) => logs.push(m), now }));
  app.get("/paid", (c) => { calls.push("handler"); return c.json({ data: "secret data" }); });
  const res = await app.request("/paid", { headers: await paidHeader(f) });
  assert.equal(res.status, 502);
  assert.doesNotMatch(await res.text(), /secret data/);
  assert.deepEqual(calls, ["verify", "handler", "settle"]);
  assert.match(logs.join("\n"), /settle failed: facilitator \/settle → HTTP 402/);
  // a settle error may come after the transaction was sent: the outcome is unknown, never "nothing was charged"
  const body = (await (await app.request("/paid", { headers: await paidHeader(f) })).json()) as { error: string };
  assert.match(body.error, /may or may not have gone through/);
  assert.doesNotMatch(body.error, /nothing was charged/);

  calls.length = 0;
  const app2 = new Hono();
  app2.use(paymentMiddleware(failing("verify"), { "GET /paid": { price: "0.01", payTo: f.payTo as `0x${string}` } }, { now }));
  app2.get("/paid", (c) => { calls.push("handler"); return c.json({ data: "secret data" }); });
  const res2 = await app2.request("/paid", { headers: await paidHeader(f) });
  assert.equal(res2.status, 502);
  assert.match(((await res2.json()) as { error: string }).error, /nothing was charged/);
  assert.deepEqual(calls, ["verify"]); // the work isn't done
});

test("a facilitator that refuses the seller on /verify (key, fee credit, payTo) isn't called unavailable: the buyer hears that only the seller can fix it", async () => {
  const f = fixture();
  const answer = async (status: number) => {
    const app = new Hono();
    const facilitator: FacilitatorClient = {
      async verify() { throw new FacilitatorHttpError("/verify", status, '{"error":"fee_credit_insufficient","message":"unpaid fees"}'); },
      async settle() { throw new Error("unused"); },
    };
    app.use(paymentMiddleware(facilitator, { "GET /paid": { price: "0.01", payTo: f.payTo as `0x${string}` } }, { log: () => {}, now }));
    app.get("/paid", () => assert.fail("the work isn't done"));
    const res = await app.request("/paid", { headers: await paidHeader(f) });
    assert.equal(res.status, 502);
    return ((await res.json()) as { error: string }).error;
  };
  for (const status of [401, 402, 403]) {
    const error = await answer(status);
    assert.match(error, /only the seller can fix.*nothing was charged/, String(status));
    assert.doesNotMatch(error, /unavailable|fee_credit|unpaid/, String(status)); // the reason is the seller's business: it is in their log
  }
  for (const status of [400, 429, 500, 503]) assert.match(await answer(status), /facilitator is unavailable\); nothing was charged/, String(status));
});

test("upfront flow: verify → settle → handler", async () => {
  const f = fixture();
  const { client, calls } = stubFacilitator();
  const app = await makeApp(client, calls, f.payTo);
  const res = await app.request("/upfront", { headers: await paidHeader(f) });
  assert.equal(res.status, 200);
  assert.deepEqual(calls, ["verify", "settle", "handler"]);
  assert.ok(res.headers.get(HEADERS.paymentResponse));
});

test("in the upfront flow, if settlement fails the handler never runs", async () => {
  const f = fixture();
  const { client, calls } = stubFacilitator({ settle: { success: false, errorReason: ERR.insufficientFunds, transaction: "" } });
  const app = await makeApp(client, calls, f.payTo);
  const res = await app.request("/upfront", { headers: await paidHeader(f) });
  assert.equal(res.status, 402);
  assert.deepEqual(calls, ["verify", "settle"]);
});

test("integration: real signature + real facilitator core (embedded) + fake chain", async () => {
  const f = fixture();
  const chain = new FakeChain();
  const writer = new FakeWriter(chain); // the sent check's nonce becomes "used" on the chain
  const embedded = createFacilitator({ chain, writer, store: new MemorySettlementStore(), networks, now });
  const calls: string[] = [];
  const app = await makeApp(embedded, calls, f.payTo);
  const headers = await paidHeader(f);

  const first = await app.request("/paid", { headers });
  assert.equal(first.status, 200);
  assert.equal(writer.sent.length, 1);

  // A second request with the same check (replay): /verify sees the nonce is used → 402, no data is GIVEN,
  // and no new transaction is sent. (Same as the behaviour observed on the live network.)
  const second = await app.request("/paid", { headers });
  assert.equal(second.status, 402);
  assert.equal(decodeHeader<PaymentRequired>(second.headers.get(HEADERS.paymentRequired)!).error, ERR.nonceUsed);
  assert.doesNotMatch(await second.text(), /secret data/);
  assert.equal(writer.sent.length, 1);
  assert.deepEqual(calls, ["handler"]); // the handler only ran on the first (paid) request
});

test("HEAD on a paid GET route needs payment too (the GET handler would run for free otherwise)", async () => {
  const f = fixture();
  const { client, calls } = stubFacilitator();
  const app = await makeApp(client, calls, f.payTo);
  const res = await app.request("/paid", { method: "HEAD" });
  assert.equal(res.status, 402);
  assert.deepEqual(calls, []);
});

test("without a log option facilitator errors go to console.warn", async (t) => {
  const f = fixture();
  const warned: string[] = [];
  t.mock.method(console, "warn", (m: string) => warned.push(m));
  const app = new Hono();
  const down: FacilitatorClient = {
    async verify() { throw new Error("facilitator /verify → HTTP 401"); },
    async settle() { throw new Error("unreachable"); },
  };
  app.use(paymentMiddleware(down, { "GET /paid": { price: "0.01", payTo: f.payTo as `0x${string}` } }, { now }));
  app.get("/paid", (c) => c.text("x"));
  const res = await app.request("/paid", { headers: await paidHeader(f) });
  assert.equal(res.status, 502);
  assert.match(warned.join("\n"), /verify failed: facilitator \/verify → HTTP 401/);
});

test("a trailing slash doesn't make a paid route free (strict: false app)", async () => {
  const f = fixture();
  const { client } = stubFacilitator();
  const app = new Hono({ strict: false });
  app.use(paymentMiddleware(client, { "GET /paid": { price: "0.01", payTo: f.payTo as `0x${string}` } }, { now }));
  app.get("/paid", (c) => c.json({ data: "secret data" }));
  assert.equal((await app.request("/paid/")).status, 402);
  assert.equal((await app.request("/paid//")).status, 402);
});

test("the same signed check sent in parallel runs the handler once; the copy gets 409", async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { client, calls } = stubFacilitator();
  const app = new Hono();
  app.use(paymentMiddleware(client, { "GET /slow": { price: "0.01", payTo: f.payTo as `0x${string}` } }, { now }));
  app.get("/slow", async (c) => { calls.push("handler"); await gate; return c.json({ ok: true }); });
  const headers = await paidHeader(f);
  const first = app.request("/slow", { headers });
  await new Promise((r) => setTimeout(r, 5));
  const second = await app.request("/slow", { headers });
  assert.equal(second.status, 409);
  release();
  assert.equal((await first).status, 200);
  assert.deepEqual(calls.filter((x) => x === "handler"), ["handler"]);
  // Once finished, the key is free again (a retry reaches the facilitator, which decides)
  assert.notEqual((await app.request("/slow", { headers })).status, 409);
});

test("an expired or misaddressed authorization is refused locally, without a /verify call", async () => {
  const f = fixture();
  const { client, calls } = stubFacilitator();
  const app = await makeApp(client, calls, f.payTo);
  const expired = await f.request({ auth: { validBefore: String(now() + 3) } });
  const r1 = await app.request("/paid", { headers: { [HEADERS.paymentSignature]: encodeHeader(expired.paymentPayload) } });
  assert.equal(r1.status, 402);
  const other = await f.request({ auth: { to: "0x000000000000000000000000000000000000dEaD" } });
  const r2 = await app.request("/paid", { headers: { [HEADERS.paymentSignature]: encodeHeader(other.paymentPayload) } });
  assert.equal(r2.status, 402);
  assert.deepEqual(calls, []);
});

// A facilitator whose /settle gives the listed answers in turn (the last one repeats); an Error entry is thrown.
function scriptedSettle(answers: (Partial<SettleResponse> | Error)[]) {
  const calls: string[] = [];
  const bodies: string[] = [];
  let i = 0;
  const client: FacilitatorClient = {
    async verify() {
      calls.push("verify");
      return { isValid: true, payer: "0xpayer" };
    },
    async settle(req) {
      calls.push("settle");
      bodies.push(JSON.stringify(req));
      const a = answers[Math.min(i++, answers.length - 1)]!;
      if (a instanceof Error) throw a;
      return { success: true, transaction: `0x${"ab".repeat(32)}`, network: "eip155:84532", payer: "0xpayer", ...a };
    },
  };
  return { client, calls, bodies };
}

// A clock that only moves when the middleware sleeps.
function fakeTime() {
  let t = 1_000_000;
  const sleeps: number[] = [];
  return { sleeps, retry: { clock: () => t, sleep: async (ms: number) => void (sleeps.push(ms), (t += ms)) } };
}

function retryApp(client: FacilitatorClient, calls: string[], payTo: string, settleRetry: Parameters<typeof paymentMiddleware>[2] & object) {
  const routes: Routes = {
    "GET /paid": { price: "0.01", payTo: payTo as `0x${string}` },
    "GET /upfront": { price: "0.01", payTo: payTo as `0x${string}`, flow: "upfront" },
  };
  const app = new Hono();
  app.use(paymentMiddleware(client, routes, { now, ...settleRetry }));
  app.get("/paid", (c) => { calls.push("handler"); return c.json({ data: "secret data" }); });
  app.get("/upfront", (c) => { calls.push("handler"); return c.json({ data: "expensive data" }); });
  return app;
}

test("settlement_pending / settlement_in_progress: /settle is asked again with the same check; a later success delivers the response", async () => {
  const f = fixture();
  const time = fakeTime();
  const s = scriptedSettle([
    { success: false, errorReason: ERR.settlementPending, transaction: "" },
    { success: false, errorReason: ERR.settlementInProgress, transaction: "" },
    {},
  ]);
  const app = retryApp(s.client, s.calls, f.payTo, { settleRetry: time.retry });
  const res = await app.request("/paid", { headers: await paidHeader(f) });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { data: "secret data" });
  assert.equal(decodeHeader<SettleResponse>(res.headers.get(HEADERS.paymentResponse)!).success, true);
  assert.deepEqual(s.calls, ["verify", "handler", "settle", "settle", "settle"]); // the handler ran once
  assert.deepEqual(time.sleeps, [4000, 4000]);
  assert.equal(new Set(s.bodies).size, 1); // the same body every time
});

test("settlement still unknown when the retries run out: no delivery, 402 with the facilitator's last answer and no new offer", async () => {
  const f = fixture();
  const time = fakeTime();
  const tx = `0x${"cd".repeat(32)}`;
  const s = scriptedSettle([{ success: false, errorReason: ERR.settlementPending, transaction: tx }]);
  const app = retryApp(s.client, s.calls, f.payTo, { settleRetry: time.retry });
  const res = await app.request("/paid", { headers: await paidHeader(f) });

  assert.equal(res.status, 402);
  assert.equal(res.headers.get(HEADERS.paymentRequired), null); // nothing a client could sign a second payment for
  const body = await res.text();
  assert.doesNotMatch(body, /secret data|accepts/);
  assert.match(body, /before paying again/);
  assert.equal(JSON.parse(body).transaction, tx);
  const receipt = decodeHeader<SettleResponse>(res.headers.get(HEADERS.paymentResponse)!);
  assert.equal(receipt.errorReason, ERR.settlementPending);
  assert.equal(receipt.transaction, tx);
  assert.equal(time.sleeps.length, 11); // every 4 s within 45 s
  assert.equal(s.calls.filter((c) => c === "settle").length, 12);
});

test("settle retries: duplicate_settlement and other failures end the wait at once; an error on a repeat doesn't lose the answer", async () => {
  const f = fixture();
  const time = fakeTime();
  const dup = scriptedSettle([
    { success: false, errorReason: ERR.settlementInProgress, transaction: "" },
    { success: false, errorReason: ERR.duplicateSettlement, transaction: `0x${"ef".repeat(32)}` },
  ]);
  const res = await retryApp(dup.client, dup.calls, f.payTo, { settleRetry: time.retry }).request("/paid", { headers: await paidHeader(f) });
  assert.equal(res.status, 402);
  assert.equal(decodeHeader<SettleResponse>(res.headers.get(HEADERS.paymentResponse)!).errorReason, ERR.duplicateSettlement);
  assert.equal(dup.calls.filter((c) => c === "settle").length, 2);

  // a plain failure isn't retried at all
  const f2 = fixture();
  const fail = scriptedSettle([{ success: false, errorReason: ERR.nonceUsed, transaction: "" }]);
  await retryApp(fail.client, fail.calls, f2.payTo, { settleRetry: fakeTime().retry }).request("/paid", { headers: await paidHeader(f2) });
  assert.equal(fail.calls.filter((c) => c === "settle").length, 1);

  // the facilitator drops one repeat, then reports success: still a normal success
  const f3 = fixture();
  const flaky = scriptedSettle([{ success: false, errorReason: ERR.settlementPending, transaction: "" }, new Error("facilitator /settle → HTTP 503"), {}]);
  const ok = await retryApp(flaky.client, flaky.calls, f3.payTo, { settleRetry: fakeTime().retry }).request("/paid", { headers: await paidHeader(f3) });
  assert.equal(ok.status, 200);

  // the first call failing is still a 502 (outcome unknown)
  const f4 = fixture();
  const down = scriptedSettle([new Error("facilitator /settle → HTTP 503")]);
  const bad = await retryApp(down.client, down.calls, f4.payTo, { settleRetry: fakeTime().retry }).request("/paid", { headers: await paidHeader(f4) });
  assert.equal(bad.status, 502);
});

test("upfront flow: a pending settlement that succeeds on a repeat runs the handler; configurable interval and limit", async () => {
  const f = fixture();
  const time = fakeTime();
  const s = scriptedSettle([{ success: false, errorReason: ERR.settlementPending, transaction: "" }, {}]);
  const app = retryApp(s.client, s.calls, f.payTo, { settleRetry: { ...time.retry, intervalMs: 1000, maxMs: 3000 } });
  const res = await app.request("/upfront", { headers: await paidHeader(f) });
  assert.equal(res.status, 200);
  assert.deepEqual(s.calls, ["verify", "settle", "settle", "handler"]);
  assert.deepEqual(time.sleeps, [1000]);

  const f2 = fixture();
  const time2 = fakeTime();
  const never = scriptedSettle([{ success: false, errorReason: ERR.settlementPending, transaction: "" }]);
  const res2 = await retryApp(never.client, never.calls, f2.payTo, { settleRetry: { ...time2.retry, intervalMs: 1000, maxMs: 3000 } }).request("/upfront", { headers: await paidHeader(f2) });
  assert.equal(res2.status, 402);
  assert.deepEqual(never.calls, ["verify", "settle", "settle", "settle", "settle"]); // the handler never ran
  assert.equal(res2.headers.get(HEADERS.paymentRequired), null);
});

test("outcome unknown without a transaction hash: no new offer either; a payment that surely failed does get one", async () => {
  const run = async (errorReason: string) => {
    const f = fixture();
    const s = scriptedSettle([{ success: false, errorReason, transaction: "" }]);
    return retryApp(s.client, s.calls, f.payTo, { settleRetry: fakeTime().retry }).request("/paid", { headers: await paidHeader(f) });
  };
  const unknown = await run(ERR.settlementInProgress);
  assert.equal(unknown.status, 402);
  assert.equal(unknown.headers.get(HEADERS.paymentRequired), null);
  assert.equal(decodeHeader<SettleResponse>(unknown.headers.get(HEADERS.paymentResponse)!).errorReason, ERR.settlementInProgress);
  assert.deepEqual(Object.keys((await unknown.json()) as object), ["error"]);

  const failed = await run(ERR.insufficientFunds);
  assert.equal(failed.status, 402);
  assert.equal(decodeHeader<PaymentRequired>(failed.headers.get(HEADERS.paymentRequired)!).error, ERR.insufficientFunds);
});

test("an upfront route says so in its offer (extra.paymentFlow); the default flow isn't spelled out", async () => {
  const f = fixture();
  const { client, calls } = stubFacilitator();
  const app = await makeApp(client, calls, f.payTo);
  const extraOf = async (path: string) => decodeHeader<PaymentRequired>((await app.request(path)).headers.get(HEADERS.paymentRequired)!).accepts[0]!.extra;
  assert.deepEqual(await extraOf("/upfront"), { name: "USDC", version: "2", paymentFlow: "upfront" });
  assert.deepEqual(await extraOf("/paid"), { name: "USDC", version: "2" });
});

test("the facilitator couldn't check the payment (its chain can't be read): 502, no new offer, the handler never runs", async () => {
  const f = fixture();
  const { client, calls } = stubFacilitator();
  client.verify = async () => ({ isValid: false, invalidReason: ERR.unexpectedVerify });
  const app = await makeApp(client, calls, f.payTo);
  const res = await app.request("/paid", { headers: await paidHeader(f) });
  assert.equal(res.status, 502);
  assert.equal(res.headers.get(HEADERS.paymentRequired), null);
  assert.deepEqual(calls, []);
});

test("a route key that no request can match fails at startup instead of leaving the endpoint free", () => {
  const price = { price: "0.01", payTo: fixture().payTo as `0x${string}` };
  for (const key of [
    "GET /w/:city", "GET /files/*", "GET /paid/", "/paid", "get /paid", "GET  /paid", "GET /paid ", "GET paid", "HEAD /paid",
    "GET /annual%20report", "GET /paid?plan=pro", "GET /paid#top", "GET /a/../paid", "GET /a\\b", "GET /5%ab",
  ]) {
    assert.throws(() => paymentMiddleware({} as FacilitatorClient, { [key]: price }), /served without payment/, key);
  }
});

test("a listed path is charged however the request spells it, also when a handler with a parameter answers it", async () => {
  const f = fixture();
  const { client, calls } = stubFacilitator();
  const price = { price: "0.01", payTo: f.payTo as `0x${string}` };
  const values = ["annual report", "café", "12:30", "a/b", "50%", "a+b=c"];
  const routes = Object.fromEntries(["GET /", ...values.map((v) => `GET /w/${v.replace("%", "%25")}`)].map((k) => [k, price]));
  for (const strict of [true, false]) {
    const app = new Hono({ strict });
    app.use(paymentMiddleware(client, routes, { now }));
    app.get("/", (c) => c.text("home"));
    app.get("/w/:value{.+}", (c) => { calls.push("handler"); return c.text(c.req.param("value")); });
    const everyByte = (v: string) => [...new TextEncoder().encode(v)].map((b) => `%${b.toString(16).padStart(2, "0")}`).join("");
    for (const v of values) {
      for (const spelled of [encodeURI(v), encodeURIComponent(v), everyByte(v), everyByte(v).toUpperCase()]) {
        assert.equal((await app.request(`http://api.test/w/${spelled}`)).status, 402, `${v} as ${spelled}`);
      }
    }
    assert.equal((await app.request("http://api.test/w/50%")).status, 402);
    assert.equal((await app.request("http://api.test/")).status, 402);
    assert.deepEqual(calls, []);
    assert.equal(await (await app.request("http://api.test/w/other")).text(), "other"); // not listed: free
    calls.length = 0;
  }
});
