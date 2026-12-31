// The `gateway: true` route option: two offers in the 402, and the chosen one is what gets verified and settled.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import {
  HEADERS, GATEWAY_NAME, NETWORKS, authorizationTypes, decodeHeader, encodeHeader, gatewayDomain, isGatewayRequirement,
  type FacilitatorRequest, type PaymentRequired, type PaymentRequirements, type SettleResponse,
} from "@allotrxyz/shared";
import { buildAccepts, paymentMiddleware, type FacilitatorClient } from "../src/index.ts";
import { NOW, fixture, now, randomNonce } from "../../facilitator/test/helpers.ts";

const N = NETWORKS["base-sepolia"];

function app() {
  const f = fixture();
  const seen: FacilitatorRequest[] = [];
  const client: FacilitatorClient = {
    verify: async (r) => (seen.push(r), { isValid: true, payer: f.payer.address }),
    settle: async (r) => (seen.push(r), { success: true, transaction: isGatewayRequirement(r.paymentRequirements) ? randomUUID() : `0x${"ab".repeat(32)}`, network: N.caip2 }),
  };
  const a = new Hono();
  a.use(paymentMiddleware(client, { "GET /tiny": { price: "0.001", payTo: f.payTo, gateway: true }, "GET /plain": { price: "0.001", payTo: f.payTo } }, { now }));
  a.get("/tiny", (c) => c.json({ ok: true }));
  a.get("/plain", (c) => c.json({ ok: true }));
  const offers = async (path: string) => decodeHeader<PaymentRequired>((await a.request(path)).headers.get(HEADERS.paymentRequired)!).accepts;
  const pay = async (path: string, accepted: PaymentRequirements) => {
    const authorization = { from: f.payer.address, to: f.payTo, value: accepted.amount, validAfter: "0", validBefore: String(NOW + accepted.maxTimeoutSeconds), nonce: randomNonce() };
    const signature = await f.payer.signTypedData({
      domain: gatewayDomain(N), types: authorizationTypes, primaryType: "TransferWithAuthorization",
      message: { ...authorization, value: BigInt(authorization.value), validAfter: 0n, validBefore: BigInt(authorization.validBefore) },
    });
    return a.request(path, { headers: { [HEADERS.paymentSignature]: encodeHeader({ x402Version: 2, accepted, payload: { signature, authorization } }) } });
  };
  return { f, seen, offers, pay };
}

test("the ordinary offer comes first, Gateway second; a route without the option has one offer", async () => {
  const { offers } = app();
  const two = await offers("/tiny");
  assert.equal(two.length, 2);
  assert.equal(two[0]!.extra?.name, "USDC");
  assert.deepEqual(two[1]!.extra, { name: GATEWAY_NAME, version: "1", verifyingContract: N.gateway!.wallet });
  assert.equal(two[1]!.maxTimeoutSeconds, 604_900);
  assert.equal(two[1]!.amount, two[0]!.amount);
  assert.equal((await offers("/plain")).length, 1);
});

test("a Gateway payment is verified and settled as the Gateway offer; the receipt carries Circle's id", async () => {
  const { offers, pay, seen } = app();
  const res = await pay("/tiny", (await offers("/tiny"))[1]!);
  assert.equal(res.status, 200);
  assert.equal(seen.length, 2);
  assert.ok(seen.every((r) => isGatewayRequirement(r.paymentRequirements)));
  assert.match(decodeHeader<SettleResponse>(res.headers.get(HEADERS.paymentResponse)!).transaction, /^[0-9a-f-]{36}$/);
});

test("an ordinary payment on the same route goes the ordinary way", async () => {
  const { offers, pay, seen } = app();
  assert.equal((await pay("/tiny", (await offers("/tiny"))[0]!)).status, 200);
  assert.ok(seen.every((r) => !isGatewayRequirement(r.paymentRequirements)));
});

test("a Gateway payment for a route that doesn't take it gets a 402 without asking the facilitator", async () => {
  const { offers, pay, seen } = app();
  assert.equal((await pay("/plain", (await offers("/tiny"))[1]!)).status, 402);
  assert.equal(seen.length, 0);
});

test("buildAccepts without the option is just the ordinary requirement", () => {
  assert.equal(buildAccepts({ price: "0.01", payTo: fixture().payTo }).length, 1);
});

test("on an upfront route both offers announce the flow", () => {
  const offers = buildAccepts({ price: "0.001", payTo: fixture().payTo, gateway: true, flow: "upfront" });
  assert.deepEqual(offers.map((o) => o.extra?.paymentFlow), ["upfront", "upfront"]);
});

test("a price of 0.01 USDC or more can't be offered through Gateway: an error at startup, not at the first payment", () => {
  const payTo = fixture().payTo;
  assert.equal(buildAccepts({ price: "0.009999", payTo, gateway: true }).length, 2);
  assert.throws(() => buildAccepts({ price: "0.01", payTo, gateway: true }), /below 0\.01 USDC/);
  assert.throws(() => paymentMiddleware({} as FacilitatorClient, { "GET /x": { price: "0.5", payTo, gateway: true } }), /below 0\.01 USDC/);
});
