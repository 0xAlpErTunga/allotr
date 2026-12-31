// Circle Gateway payments: real signatures, a fake Circle that keeps balances and takes a nonce once (like the real one).

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { getAddress, type Address, type Hex } from "viem";
import {
  ERR, GATEWAY_TIMEOUT_SECONDS, GatewayRequestError, NETWORKS, authorizationTypes, gatewayApi, gatewayDomain, gatewayExtra, isGatewayTransferId,
  type FacilitatorRequest, type GatewayApi, type GatewayTransfer, type PaymentPayload, type PaymentRequirements,
} from "@allotrxyz/shared";
import { createFacilitator, MemorySettlementStore, gatewaySettlementKey } from "../src/index.ts";
import { FakeChain, FakeWriter, NETWORK, NOW, fixture, networks, now, randomNonce } from "./helpers.ts";

const SEPOLIA = NETWORKS["base-sepolia"];
const WALLET = getAddress(SEPOLIA.gateway!.wallet);

class FakeCircle implements GatewayApi {
  balance = 1_000_000n;
  transfers = new Map<string, GatewayTransfer>();
  settles = 0;
  verifies = 0;
  balanceDown = false;
  /** What the next settle calls do instead of answering: "lost" = taken but the answer never arrives, "down" = not taken. */
  script: ("lost" | "down" | "bad-request")[] = [];
  lookupDown = false;
  async verify(p: PaymentPayload) {
    this.verifies++;
    return { isValid: true, payer: p.payload.authorization.from }; // the real one says so for an empty wallet and a used nonce too
  }
  async balanceOf() {
    if (this.balanceDown) throw new Error("timeout");
    return this.balance;
  }
  async settle(p: PaymentPayload, r: PaymentRequirements) {
    this.settles++;
    const next = this.script.shift();
    if (next === "down") throw new Error("timeout");
    if (next === "bad-request") throw new GatewayRequestError(400, "Invalid request");
    const a = p.payload.authorization;
    const no = (errorReason: string) => ({ success: false, transaction: "", network: r.network, errorReason, payer: a.from });
    if (this.balance < BigInt(a.value)) return no("insufficient_balance"); // checked before the nonce: the harder order for us
    if (this.transfers.has(a.nonce)) return no("nonce_already_used");
    this.balance -= BigInt(a.value);
    const id = randomUUID();
    this.transfers.set(a.nonce, {
      id, status: "received", fromAddress: a.from.toLowerCase(), toAddress: a.to.toLowerCase(), amount: a.value, nonce: a.nonce,
      sendingNetwork: r.network, recipientNetwork: r.network, txHash: null,
    });
    if (next === "lost") throw new Error("socket hang up");
    return { success: true, transaction: id, network: r.network, payer: a.from };
  }
  async transferByNonce(_n: string, from: Address, nonce: Hex) {
    if (this.lookupDown) throw new Error("timeout");
    const t = this.transfers.get(nonce);
    return t && t.fromAddress === from.toLowerCase() ? t : null;
  }
}

function setup(opts: { gateway?: boolean } = {}) {
  const f = fixture();
  const circle = new FakeCircle();
  const writer = new FakeWriter();
  const store = new MemorySettlementStore();
  const facilitator = createFacilitator({
    chain: new FakeChain(), writer, store, networks, now,
    ...(opts.gateway === false ? {} : { gateway: { wallets: { [NETWORK]: WALLET }, api: circle, balance: () => circle.balanceOf() } }),
  });
  const requirements: PaymentRequirements = { ...f.requirements, amount: "1000", maxTimeoutSeconds: GATEWAY_TIMEOUT_SECONDS, extra: gatewayExtra(SEPOLIA) };
  const request = async (o: { nonce?: Hex; to?: Address; value?: string; validBefore?: number; domain?: object; accepted?: PaymentRequirements; requirements?: PaymentRequirements } = {}): Promise<FacilitatorRequest> => {
    const authorization = {
      from: f.payer.address, to: o.to ?? f.payTo, value: o.value ?? "1000", validAfter: "0",
      validBefore: String(o.validBefore ?? NOW + GATEWAY_TIMEOUT_SECONDS), nonce: o.nonce ?? randomNonce(),
    };
    const signature = await f.payer.signTypedData({
      domain: { ...gatewayDomain(SEPOLIA), ...o.domain }, types: authorizationTypes, primaryType: "TransferWithAuthorization",
      message: { ...authorization, value: BigInt(authorization.value), validAfter: 0n, validBefore: BigInt(authorization.validBefore) },
    });
    const r = o.requirements ?? requirements;
    return { x402Version: 2, paymentRequirements: r, paymentPayload: { x402Version: 2, accepted: o.accepted ?? r, payload: { signature, authorization } } };
  };
  return { f, circle, writer, store, facilitator, requirements, request };
}

test("a valid Gateway payment verifies and settles without a transaction of ours", async () => {
  const s = setup();
  const req = await s.request();
  assert.deepEqual(await s.facilitator.verify(req), { isValid: true, payer: s.f.payer.address });
  const r = await s.facilitator.settle(req);
  assert.equal(r.success, true);
  assert.equal(r.amount, "1000");
  assert.ok(isGatewayTransferId(r.transaction));
  assert.equal(s.writer.sent.length, 0);
  assert.equal((await s.store.get(gatewaySettlementKey(s.f.payer.address, req.paymentPayload.payload.authorization.nonce)))?.status, "success");
});

test("without the option a Gateway payment is refused, and /supported doesn't announce it", async () => {
  const s = setup({ gateway: false });
  const v = await s.facilitator.verify(await s.request());
  assert.equal(v.isValid, false);
  assert.equal(v.invalidReason, ERR.missingDomain);
  assert.equal((await s.facilitator.settle(await s.request())).success, false);
  assert.equal(s.circle.settles, 0);
  assert.equal(s.facilitator.supported().kinds.length, 1);
});

test("/supported lists the ordinary kind first, then Gateway with its contract", () => {
  const { kinds } = setup().facilitator.supported();
  assert.equal(kinds[0]!.extra, undefined);
  assert.equal(kinds[1]!.extra?.verifyingContract, WALLET);
  assert.equal(kinds[1]!.scheme, "exact");
});

test("our own checks come before Circle: another contract, an option the client didn't choose, wrong terms or signature", async () => {
  const s = setup();
  const evil = { ...s.requirements, extra: { ...s.requirements.extra, verifyingContract: s.f.payTo } };
  const cases: [Promise<FacilitatorRequest>, string][] = [
    [s.request({ requirements: evil, domain: { verifyingContract: s.f.payTo } }), ERR.invalidRequirements],
    [s.request({ accepted: { ...s.requirements, extra: { name: "USDC", version: "2" } } }), ERR.acceptedMismatch],
    [s.request({ to: s.f.payer.address }), ERR.recipientMismatch],
    [s.request({ value: "999" }), ERR.valueMismatch],
    [s.request({ validBefore: NOW - 1 }), ERR.validBefore],
    // signed for USDC itself instead of Circle's contract
    [s.request({ domain: { verifyingContract: getAddress(s.requirements.asset) } }), ERR.badSignature],
  ];
  for (const [req, reason] of cases) {
    const r = await req;
    assert.equal((await s.facilitator.verify(r)).invalidReason, reason);
    const out = await s.facilitator.settle(r);
    assert.equal(out.success, false);
    assert.equal(out.errorReason, reason);
  }
  assert.equal(s.circle.settles + s.circle.verifies, 0);
});

test("the boundary: 0.009999 USDC may go through Gateway, 0.01 never does", async () => {
  const s = setup();
  const at = async (amount: string) => s.facilitator.settle(await s.request({ value: amount, requirements: { ...s.requirements, amount } }));
  assert.equal((await at("9999")).success, true);
  const refused = await at("10000");
  assert.equal(refused.success, false);
  assert.equal(refused.errorReason, ERR.invalidRequirements);
  assert.equal(s.circle.settles, 1);
});

test("an ordinary check isn't touched by the Gateway path, and the same nonce there is a separate payment", async () => {
  const s = setup();
  const nonce = randomNonce();
  assert.equal((await s.facilitator.settle(await s.f.request({ auth: { nonce } }))).success, true);
  assert.equal(s.writer.sent.length, 1);
  assert.equal((await s.facilitator.settle(await s.request({ nonce }))).success, true);
  assert.equal(s.circle.settles, 1);
});

test("one payment, one delivery: a repeat and ten parallel copies", async () => {
  const s = setup();
  const req = await s.request();
  const all = await Promise.all(Array.from({ length: 10 }, () => s.facilitator.settle(req)));
  assert.equal(all.filter((r) => r.success).length, 1);
  assert.equal(s.circle.settles, 1);
  const again = await s.facilitator.settle(req);
  assert.equal(again.errorReason, ERR.duplicateSettlement);
  assert.equal(again.transaction, all.find((r) => r.success)!.transaction);
  // Even long after it expired the answer is "duplicate"
  assert.equal(s.circle.balance, 999_000n);
});

test("a nonce somebody else already used at Circle is refused, not delivered a second time", async () => {
  const s = setup();
  const req = await s.request();
  await s.circle.settle(req.paymentPayload, req.paymentRequirements); // settled elsewhere
  const r = await s.facilitator.settle(req);
  assert.equal(r.success, false);
  assert.equal(r.errorReason, ERR.nonceUsed);
});

test("too little money at Circle: insufficient_funds, and the same payment can settle after a deposit", async () => {
  const s = setup();
  s.circle.balance = 0n;
  const req = await s.request();
  assert.equal((await s.facilitator.verify(req)).invalidReason, ERR.insufficientFunds);
  assert.equal((await s.facilitator.settle(req)).errorReason, ERR.insufficientFunds);
  s.circle.balance = 5_000n;
  assert.equal((await s.facilitator.settle(req)).success, true);
});

test("the answer gets lost but Circle took the payment: found by its nonce, success once", async () => {
  const s = setup();
  s.circle.script = ["lost"];
  const r = await s.facilitator.settle(await s.request());
  assert.equal(r.success, true);
  assert.ok(isGatewayTransferId(r.transaction));
  assert.equal(s.circle.settles, 1);
});

test("answer lost and the lookup is down too: in progress, then the next ask finds it without paying twice", async () => {
  const s = setup();
  s.circle.balance = 1_000n; // exactly one payment: a second attempt would be refused for its balance
  s.circle.script = ["lost"];
  s.circle.lookupDown = true;
  const req = await s.request();
  const first = await s.facilitator.settle(req);
  assert.equal(first.errorReason, ERR.settlementInProgress);
  assert.equal(first.transaction, "");
  assert.equal((await s.facilitator.settle(req)).errorReason, ERR.settlementInProgress);
  s.circle.lookupDown = false;
  assert.equal((await s.facilitator.settle(req)).success, true);
  assert.equal((await s.facilitator.settle(req)).errorReason, ERR.duplicateSettlement);
  assert.equal(s.circle.balance, 0n);
});

test("Circle never got it: the next ask hands the same payment in again", async () => {
  const s = setup();
  s.circle.script = ["down"];
  const req = await s.request();
  assert.equal((await s.facilitator.settle(req)).errorReason, ERR.settlementInProgress);
  assert.equal((await s.facilitator.settle(req)).success, true);
  assert.equal(s.circle.transfers.size, 1);
});

test("a repeat refused for its balance because the first one was taken is still a success", async () => {
  const s = setup();
  s.circle.balance = 1_000n;
  const req = await s.request();
  // The first attempt is taken, its answer lost, and Circle's list doesn't show it yet when we look; then it does.
  s.circle.script = ["lost"];
  const real = s.circle.transferByNonce.bind(s.circle);
  let looks = 0;
  s.circle.transferByNonce = async (n, a, x) => (++looks <= 2 ? null : real(n, a, x));
  assert.equal((await s.facilitator.settle(req)).errorReason, ERR.settlementInProgress);
  assert.equal((await s.facilitator.settle(req)).success, true);
  assert.equal(s.circle.settles, 2);
  assert.equal(s.circle.transfers.size, 1);
});

test("a repeat refused for its balance while Circle's record isn't visible yet stays undecided, then succeeds", async () => {
  const s = setup();
  s.circle.balance = 1_000n;
  s.circle.script = ["lost"];
  const real = s.circle.transferByNonce.bind(s.circle);
  let visible = false;
  s.circle.transferByNonce = async (n, a, x) => (visible ? real(n, a, x) : null);
  const req = await s.request();
  await s.facilitator.settle(req);
  assert.equal((await s.facilitator.settle(req)).errorReason, ERR.settlementInProgress); // refused for the balance, not called failed
  visible = true;
  const both = await Promise.all([s.facilitator.settle(req), s.facilitator.settle(req)]);
  assert.equal(both.filter((r) => r.success).length, 1);
});

test("a transfer Circle marked failed was never charged: failed", async () => {
  const s = setup();
  s.circle.script = ["lost"];
  s.circle.lookupDown = true;
  const req = await s.request();
  await s.facilitator.settle(req);
  s.circle.lookupDown = false;
  s.circle.transfers.get(req.paymentPayload.payload.authorization.nonce)!.status = "failed";
  assert.equal((await s.facilitator.settle(req)).errorReason, ERR.txFailed);
});

test("someone else's request can't collect a pending payment (other terms, other signature)", async () => {
  const s = setup();
  s.circle.script = ["lost"];
  s.circle.lookupDown = true;
  const req = await s.request();
  await s.facilitator.settle(req);
  s.circle.lookupDown = false;
  const forged = structuredClone(req);
  forged.paymentPayload.payload.signature = (await s.request()).paymentPayload.payload.signature;
  assert.equal((await s.facilitator.settle(forged)).errorReason, ERR.duplicateSettlement);
  const other = structuredClone(req);
  other.paymentRequirements.amount = other.paymentPayload.accepted.amount = "5";
  assert.equal((await s.facilitator.settle(other)).errorReason, ERR.duplicateSettlement);
  assert.equal((await s.facilitator.settle(req)).success, true);
});

test("Circle unreachable on /verify is an error, not an invalid payment; a 4xx is an invalid one", async () => {
  const s = setup();
  s.circle.verify = async () => { throw new Error("timeout"); };
  await assert.rejects(s.facilitator.verify(await s.request()), /timeout/);
  s.circle.verify = async () => { throw new GatewayRequestError(400, "Invalid request"); };
  assert.equal((await s.facilitator.verify(await s.request())).isValid, false);
  s.circle.script = ["bad-request"];
  assert.equal((await s.facilitator.settle(await s.request())).errorReason, ERR.badEvmPayload);
});

test("Circle's HTTP client: what is sent, and which answers count as an answer", async () => {
  const s = setup();
  const req = await s.request();
  req.paymentPayload.resource = { url: "https://seller.example/private?q=1" };
  req.paymentPayload.extensions = { bazaar: {} };
  let sent: { url: string; body: string } | undefined;
  let answer: () => Response = () => Response.json({ success: true, transaction: randomUUID(), network: NETWORK });
  const api = gatewayApi("https://circle.test/", { fetch: (async (url: string, init?: RequestInit) => { sent = { url, body: String(init?.body) }; return answer(); }) as typeof fetch });
  assert.equal((await api.settle(req.paymentPayload, req.paymentRequirements)).success, true);
  assert.equal(sent!.url, "https://circle.test/v1/x402/settle");
  assert.deepEqual(JSON.parse(sent!.body).paymentPayload.resource, { url: "https://seller.example/", description: "", mimeType: "application/json" });
  assert.equal(/private|bazaar/.test(sent!.body), false); // what was bought stays with us
  delete req.paymentPayload.resource; // Circle refuses a payment without a resource: there's always one
  await api.settle(req.paymentPayload, req.paymentRequirements);
  assert.equal(JSON.parse(sent!.body).paymentPayload.resource.url, "about:blank");
  for (const [make, type] of [
    [() => new Response("<html>", { status: 200 }), Error],
    [() => Response.json({ success: true, transaction: "" }), Error],
    [() => Response.json({ message: "x" }, { status: 503 }), Error],
    [() => Response.json({ message: "slow down" }, { status: 429 }), Error],
    [() => Response.json({ message: "Invalid request" }, { status: 400 }), GatewayRequestError],
  ] as [() => Response, typeof Error][]) {
    answer = make;
    await assert.rejects(api.settle(req.paymentPayload, req.paymentRequirements), (e: Error) => e instanceof type && (type !== Error || !(e instanceof GatewayRequestError)));
  }
  // A list that ignores our filter must not hand us somebody else's transfer
  answer = () => Response.json({ transfers: [{ id: randomUUID(), nonce: randomNonce(), fromAddress: s.f.payer.address, amount: "1000", toAddress: s.f.payTo }] });
  assert.equal(await api.transferByNonce(NETWORK, s.f.payer.address, randomNonce()), null);
});

test("several callers: a payment without a clear answer is finished by the caller that handed it in", async () => {
  const s = setup();
  const [a, b] = [{ owner: "a" }, { owner: "b" }];
  s.circle.script = ["lost"];
  s.circle.lookupDown = true;
  const req = await s.request();
  assert.equal((await s.facilitator.settle(req, a)).errorReason, ERR.settlementInProgress);
  s.circle.lookupDown = false;
  assert.equal((await s.facilitator.settle(req, b)).errorReason, ERR.duplicateSettlement);
  assert.equal((await s.facilitator.settle(req)).errorReason, ERR.duplicateSettlement);
  const mine = await s.facilitator.settle(req, a);
  assert.equal(mine.success, true);
  const late = await s.facilitator.settle(req, b);
  assert.deepEqual([late.errorReason, late.transaction], [ERR.duplicateSettlement, mine.transaction]);
  assert.equal(s.circle.settles, 1);
});

test("several callers: a refused payment can be handed in by another one, which then owns it", async () => {
  const s = setup();
  s.circle.balance = 0n;
  const req = await s.request();
  assert.equal((await s.facilitator.settle(req, { owner: "a" })).success, false);
  s.circle.balance = 1_000n;
  s.circle.script = ["down"];
  assert.equal((await s.facilitator.settle(req, { owner: "b" })).errorReason, ERR.settlementInProgress);
  assert.equal((await s.facilitator.settle(req, { owner: "a" })).errorReason, ERR.duplicateSettlement);
  assert.equal((await s.facilitator.settle(req, { owner: "b" })).success, true);
});

test("before the seller works for it: an empty balance and a used payment are refused on /verify, though Circle's check calls them valid", async () => {
  const s = setup();
  const req = await s.request();
  assert.equal((await s.facilitator.settle(req)).success, true);
  s.circle.lookupDown = true; // our own record is enough
  assert.equal((await s.facilitator.verify(req)).invalidReason, ERR.nonceUsed);
  s.circle.lookupDown = false;
  const elsewhere = await s.request();
  await s.circle.settle(elsewhere.paymentPayload, elsewhere.paymentRequirements); // handed to Circle past us
  assert.equal((await s.facilitator.verify(elsewhere)).invalidReason, ERR.nonceUsed);
  s.circle.balance = 999n;
  const poor = await s.request();
  assert.equal((await s.facilitator.verify(poor)).invalidReason, ERR.insufficientFunds);
  assert.equal(await s.facilitator.worthless(poor, false), null);
  assert.equal((await s.facilitator.worthless(poor, true))?.invalidReason, ERR.insufficientFunds);
  s.circle.balanceDown = s.circle.lookupDown = true; // no answer to these two: Circle's check stands, settling decides
  assert.equal((await s.facilitator.verify(poor)).isValid, true);
  assert.equal(await s.facilitator.worthless(poor, true), null);
});

test("a payment without a clear answer can be asked about again: its money being gone doesn't stop it on /verify", async () => {
  const s = setup();
  s.circle.balance = 1_000n;
  s.circle.script = ["lost"];
  s.circle.lookupDown = true;
  const req = await s.request();
  assert.equal((await s.facilitator.settle(req)).errorReason, ERR.settlementInProgress);
  s.circle.lookupDown = false;
  assert.equal((await s.facilitator.verify(req)).isValid, true);
  assert.equal((await s.facilitator.settle(req)).success, true);
  assert.equal((await s.facilitator.verify(req)).invalidReason, ERR.nonceUsed);
});
