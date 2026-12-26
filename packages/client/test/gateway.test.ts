// Tiny payments through Circle Gateway, client side: which way is chosen, what is signed, and what counts as paid.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { verifyTypedData, type Hex } from "viem";
import { paymentMiddleware, type FacilitatorClient } from "@allotrxyz/server";
import { HEADERS, NETWORKS, authorizationTypes, decodeHeader, encodeHeader, gatewayDomain, isGatewayRequirement, type GatewayTransfer, type PaymentPayload, type PaymentRequired } from "@allotrxyz/shared";
import { NOW } from "../../facilitator/test/helpers.ts";
import { BASE_SEPOLIA_USDC, PolicyRejectedError, createPaidFetch, type PaymentEvent, type Policy } from "../src/index.ts";

const N = NETWORKS["base-sepolia"];
const payTo = privateKeyToAccount(generatePrivateKey()).address;

/** `settle`: "ok"; "lost" = Circle took it, the seller answers an error; "none" = not taken; "lie" = a made-up receipt. */
function world(o: { funds?: bigint | "off"; settle?: "ok" | "lost" | "none" | "lie"; policy?: Partial<Policy>; tamper?: (r: PaymentRequired) => void } = {}) {
  let clock = NOW;
  const transfers = new Map<string, GatewayTransfer>();
  const paid: PaymentPayload[] = [];
  let lookupDown = false, lookups = 0, held = 0n;
  const facilitator: FacilitatorClient = {
    verify: async (r) => ({ isValid: true, payer: r.paymentPayload.payload.authorization.from }),
    settle: async (r) => {
      paid.push(r.paymentPayload);
      const a = r.paymentPayload.payload.authorization;
      if (!isGatewayRequirement(r.paymentRequirements)) return { success: true, transaction: `0x${"ab".repeat(32)}`, network: N.caip2 };
      const id = randomUUID();
      if (o.settle !== "none" && o.settle !== "lie")
        transfers.set(a.nonce, { id, status: "received", fromAddress: a.from.toLowerCase(), toAddress: a.to.toLowerCase(), amount: a.value, nonce: a.nonce, sendingNetwork: N.caip2, recipientNetwork: N.caip2, txHash: null } as GatewayTransfer);
      if (o.settle === "lost" || o.settle === "none") return { success: false, transaction: "", network: N.caip2, errorReason: "unexpected_settle_error" };
      return { success: true, transaction: id, network: N.caip2 };
    },
  };
  const app = new Hono();
  app.use(paymentMiddleware(facilitator, { "GET /tiny": { price: "0.001", payTo, gateway: true }, "GET /cent": { price: "0.01", payTo } }, { now: () => clock, settleRetry: { maxMs: 0 } }));
  app.get("/tiny", (c) => c.text("tiny"));
  app.get("/cent", (c) => c.text("cent"));
  const funds = typeof o.funds === "bigint" ? o.funds : 1_000_000n;
  const events: PaymentEvent[] = [];
  const signer = privateKeyToAccount(generatePrivateKey());
  const topUps: bigint[] = [];
  const pf = createPaidFetch({
    signer, now: () => clock, receiptRecheckMs: 0, onEvent: (e) => events.push(e),
    policy: { assets: [BASE_SEPOLIA_USDC], ...o.policy },
    fetch: (async (i: string | URL, init?: RequestInit) => {
      const res = await app.request(String(i), init);
      const h = res.headers.get(HEADERS.paymentRequired);
      if (!h || !o.tamper) return res;
      const pr = decodeHeader<PaymentRequired>(h);
      o.tamper(pr);
      return new Response(null, { status: 402, headers: { [HEADERS.paymentRequired]: encodeHeader(pr) } });
    }) as typeof fetch,
    isAuthorizationUsed: async () => false,
    verifySettlement: async () => true,
    spendingWallet: { ensure: async (a) => void topUps.push(a) },
    ...(o.funds === "off" ? {} : {
      gateway: {
        network: N,
        reserve: async (a) => (held + a <= funds ? ((held += a), () => void (held -= a)) : null),
        transferByNonce: async (_n, from, nonce: Hex) => {
          lookups++;
          if (lookupDown) throw new Error("timeout");
          const t = transfers.get(nonce);
          return t?.fromAddress === from.toLowerCase() ? t : null;
        },
      },
    }),
  });
  return { pf, paid, events, transfers, topUps, signer, get held() { return held; }, get lookups() { return lookups; }, down: (v: boolean) => (lookupDown = v), advance: (s: number) => (clock += s) };
}
const types = (w: ReturnType<typeof world>) => w.events.map((e) => e.type);

test("a price below 0.01 USDC goes through Gateway when the money is there: signed for Circle's contract, no top-up, Circle's id in the ledger", async () => {
  const w = world();
  assert.equal((await w.pf("http://api.test/tiny")).status, 200);
  const p = w.paid[0]!;
  assert.ok(isGatewayRequirement(p.accepted));
  const a = p.payload.authorization;
  assert.equal(Number(a.validBefore) - NOW, 604_900);
  assert.ok(await verifyTypedData({
    address: w.signer.address, domain: gatewayDomain(N), types: authorizationTypes, primaryType: "TransferWithAuthorization", signature: p.payload.signature,
    message: { from: a.from, to: a.to, value: BigInt(a.value), validAfter: 0n, validBefore: BigInt(a.validBefore), nonce: a.nonce },
  }));
  const [e] = await w.pf.ledger.entries();
  assert.equal(e!.via, "gateway");
  assert.equal(e!.status, "spent");
  assert.equal(e!.txHash, w.transfers.get(a.nonce)!.id);
  assert.deepEqual(w.topUps, []);
  assert.equal(w.held, 0n);
});

test("0.01 USDC and above, not enough money at Circle, or the option left out: the ordinary way", async () => {
  const cent = world();
  await cent.pf("http://api.test/cent");
  assert.ok(!isGatewayRequirement(cent.paid[0]!.accepted));

  const poor = world({ funds: 500n });
  await poor.pf("http://api.test/tiny");
  assert.ok(!isGatewayRequirement(poor.paid[0]!.accepted));
  assert.equal(poor.events.find((e) => e.type === "paid")!.gatewayOffered, true); // so the owner of the balance knows it would be used

  const off = world({ funds: "off" });
  await off.pf("http://api.test/tiny");
  assert.ok(!isGatewayRequirement(off.paid[0]!.accepted));
  assert.equal(off.events.find((e) => e.type === "paid")!.gatewayOffered, undefined);
});

test("an offer naming another contract, a price of 0.01 or more, or too short a validity is never signed for Gateway", async () => {
  const gw = (r: PaymentRequired) => r.accepts.find(isGatewayRequirement)!;
  for (const tamper of [
    (r: PaymentRequired) => (gw(r).extra!.verifyingContract = payTo),
    (r: PaymentRequired) => (gw(r).extra!.version = "2"),
    (r: PaymentRequired) => (gw(r).amount = "10000"),
    (r: PaymentRequired) => (gw(r).amount = "1001"), // dearer than the ordinary offer
    (r: PaymentRequired) => (gw(r).maxTimeoutSeconds = 604_800),
  ]) {
    const w = world({ tamper });
    await w.pf("http://api.test/tiny").catch(() => {});
    assert.ok(w.events.every((e) => e.type !== "signed" || e.entry.via === undefined));
  }
  // Only the Gateway offer, and no money there: refused with a reason, nothing signed
  const only = world({ funds: 0n, tamper: (r) => (r.accepts = [gw(r)]) });
  await assert.rejects(only.pf("http://api.test/tiny"), (e) => e instanceof PolicyRejectedError && /Circle Gateway/.test(e.rejections[0]!.reason));
});

test("a refused approval or an exhausted budget lets go of the money set aside", async () => {
  const no = world({ policy: { confirmAbove: { threshold: 0n, confirm: async () => false } } });
  await assert.rejects(no.pf("http://api.test/tiny"));
  assert.equal(no.held, 0n);
  const broke = world({ policy: { budget: { limit: 500n, window: "total" } } });
  await assert.rejects(broke.pf("http://api.test/tiny"));
  assert.equal(broke.held, 0n);
});

test("a made-up receipt isn't believed: the payment stays pending and is returned after 7 days", async () => {
  const w = world({ settle: "lie" });
  await w.pf("http://api.test/tiny");
  assert.deepEqual(types(w), ["payment-required", "signed", "unpaid"]);
  w.advance(400);
  assert.equal((await w.pf.reconcile()).stillPending.length, 1); // Circle has no such payment, but the signature still works
  w.advance(604_900);
  assert.equal((await w.pf.reconcile()).released.length, 1);
});

test("taken without an answer: found at Circle after 5 minutes, long before it expires; Circle unreachable = still pending", async () => {
  const w = world({ settle: "lost" });
  await w.pf("http://api.test/tiny");
  await w.pf.reconcile();
  assert.equal(w.lookups, 0); // too early
  w.advance(301);
  w.down(true);
  assert.equal((await w.pf.reconcile()).stillPending.length, 1);
  w.down(false);
  await w.pf.reconcile();
  assert.equal(w.lookups, 1); // not asked again within the minute
  w.advance(61);
  const r = await w.pf.reconcile();
  assert.equal(r.spent.length, 1);
  assert.equal(r.spent[0]!.txHash, [...w.transfers.values()][0]!.id);
  assert.equal(w.paid.length, 1); // never paid a second time the ordinary way
});
