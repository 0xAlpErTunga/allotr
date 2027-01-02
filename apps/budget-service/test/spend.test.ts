// SpendController relay endpoints: the relay can't redirect money and protects its gas. Fake chain.

import { test } from "node:test";
import assert from "node:assert/strict";
import { BaseError, ContractFunctionRevertedError, createWalletClient, decodeFunctionData, encodeAbiParameters, encodeErrorResult, encodeEventTopics, getAddress, parseAbi, serializeErc6492Signature, zeroHash, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { NETWORKS, USDC, chain as baseChain, gatewayDepositTypedData, gatewaySpecHash, gatewayWithdrawalSpec, parseGatewayAttestation, randomNonce, type NetworkInfo } from "@allotrxyz/shared";
import { createLossBudget } from "../src/loss-budget.ts";
import { memoryOwnGrants } from "../src/own-grants.ts";
import { createBudgetService, type BudgetServiceOptions, type Eip3009Auth, type RelayChain } from "../src/service.ts";
import { WALLET_FACTORIES, type GrantView, type SpendCall, type SpendChain } from "../src/spend.ts";
import { spendControllerAbi, type CycleCost } from "@allotrxyz/spend-controller";
import { viemRelayChain, viemSpendChain, walletGrantCalls } from "../src/viem-chain.ts";
import { MINED, REPLACED, replacedNode } from "../../../packages/shared/test/replaced.ts";

const addr = () => privateKeyToAccount(generatePrivateKey()).address;
const CONTROLLER = addr();
const SIG = `0x${"11".repeat(65)}` as Hex;
const PERMIT_SIG = `0x${"22".repeat(32)}${"33".repeat(32)}1b` as Hex;

const FEE_TO = addr();
const FEE = { min: 3_000n, bps: 25, grant: 20_000n, recipient: FEE_TO };

function setup(over: { stopped?: () => boolean; sendRescue?: SpendChain["sendRescue"]; sanctioned?: (a: string) => Promise<boolean>; maxTopUp?: bigint; maxPerHour?: number; maxGrantsPerHour?: number; sim?: (c: SpendCall) => { ok: true } | { ok: false; message: string }; fee?: typeof FEE; feeFreeAgents?: { agents: Address[]; minBalance: bigint }; balance?: bigint; validSig?: (signer: Address) => boolean; maxGrantTotal?: bigint; gateway?: NetworkInfo; deposits?: boolean; internalKey?: string; confirm?: () => boolean | "pending"; more?: Partial<NonNullable<BudgetServiceOptions["spend"]>>; now?: () => number; log?: (m: string) => void } = {}) {
  const owner = addr();
  const agent = addr();
  const grants = new Map<bigint, GrantView>([[1n, { owner, agent, token: USDC.address, revoked: false }]]);
  const sent: SpendCall[] = [];
  const refunds: Eip3009Auth[] = [];
  const transfers: { from: Address; to: Address; amount: bigint }[] = [];
  let sendDelay = 0;

  const spend: SpendChain = {
    readGrant: async (id) => grants.get(id) ?? null,
    usdcBalance: async () => over.balance ?? 0n,
    // The tests' signatures are placeholders: the "smart wallet" path accepts them (the real ECDSA check has its own test)
    verifySignature: async (signer) => over.validSig?.(signer) ?? true,
    simulate: async (c) => over.sim?.(c) ?? { ok: true },
    send: async (c) => {
      if (sendDelay) await new Promise((r) => setTimeout(r, sendDelay));
      sent.push(c);
      return `0x${sent.length.toString(16).padStart(64, "0")}`;
    },
    confirmGrantCreated: async () => 2n,
    ...(over.sendRescue ? { sendRescue: over.sendRescue } : {}),
  };
  const chain = {
    simulateRedeem: async () => ({ ok: true }),
    sendRedeem: async () => "0x" as Hex,
    simulateRefund: async () => ({ ok: true }),
    sendRefund: async (a: Eip3009Auth) => (refunds.push(a), `0x${"bb".repeat(32)}` as Hex),
    confirmTransfer: async (_h: Hex, from: Address, to: Address, amount: bigint) => (transfers.push({ from, to, amount }), over.confirm?.() ?? true),
    sendUpgrade: async () => ({ txHash: "0x" as Hex, ok: true }),
    confirmSuccess: async () => true,
  } as RelayChain;

  const app = createBudgetService({
    relayer: addr(), chain, maxTopUp: over.maxTopUp ?? 500_000n, maxPerHour: over.maxPerHour ?? 30,
    chainId: baseChain.id, usdc: USDC.address,
    spend: { chain: spend, controller: CONTROLLER, ...(over.stopped ? { stopped: over.stopped } : {}), ...(over.sanctioned ? { sanctioned: over.sanctioned } : {}), maxGrantsPerHour: over.maxGrantsPerHour, fee: over.fee, feeFreeAgents: over.feeFreeAgents, ...(over.gateway ? { gateway: over.gateway, gatewayDeposits: over.deposits ?? true } : {}), ...(over.maxGrantTotal !== undefined ? { maxGrantTotal: over.maxGrantTotal } : {}), ...over.more },
    ...(over.now ? { now: over.now } : {}), ...(over.log ? { log: over.log } : {}),
    corsOrigins: ["http://localhost:5173"],
    ...(over.internalKey ? { internalKey: over.internalKey } : {}),
  });
  const post = (path: string, body: unknown) =>
    app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { app, post, owner, agent, sent, refunds, transfers, grants, setDelay: (ms: number) => (sendDelay = ms), chainRef: chain, spendRef: spend };
}

const params = (agent: Address) => ({ agent, periodLimit: "50000", period: 86400, totalLimit: "0", expiry: 1_900_000_000, canDelegate: false });
const topUpBody = (amount = "10000") => ({ grantId: "1", amount, nonce: randomNonce(), deadline: "1900000000", signature: SIG });

test("/spend/grant: the permit goes in ONE transaction with the grant; spender and token aren't taken from the client", async () => {
  const { post, sent, owner, agent } = setup();
  const res = await post("/spend/grant", {
    owner, params: params(agent), nonce: randomNonce(), deadline: "1900000000", signature: SIG,
    permit: { value: "100000", deadline: "1900000000", nonce: "0", signature: PERMIT_SIG, spender: addr() }, // spender is ignored
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { grantId: "2", txHash: `0x${"1".padStart(64, "0")}`, fee: "0" });
  assert.equal(sent.length, 1); // no separate permit transaction (no burning gas with worthless permits)
  assert.equal(sent[0].functionName, "createGrantWithPermit");
  assert.equal(sent[0].args[1], USDC.address); // token isn't taken from the client
  assert.deepEqual(sent[0].args[8], { value: 100000n, deadline: 1900000000n, nonce: 0n, v: 27, r: `0x${"22".repeat(32)}`, s: `0x${"33".repeat(32)}` });
});

test("/spend/grant and /spend/subgrant: with a tariff the grant fee is required and part of the signature", async () => {
  const { post, sent, owner, agent } = setup({ fee: FEE });
  const body = (extra: object) => ({ owner, params: params(agent), nonce: randomNonce(), deadline: "1900000000", signature: `0x${randomNonce().slice(2)}${"00".repeat(33)}`, ...extra });
  assert.equal((await post("/spend/grant", body({}))).status, 402); // no fee
  assert.equal((await post("/spend/grant", body({ fee: "19999", feeRecipient: FEE_TO }))).status, 402);
  assert.equal((await post("/spend/grant", body({ fee: "20000", feeRecipient: addr() }))).status, 402);
  assert.equal((await post("/spend/grant", body({ fee: "20000", feeRecipient: FEE_TO }))).status, 200);
  assert.equal(sent[0].functionName, "createGrantWithSig");
  assert.deepEqual(sent[0].args.slice(3, 5), [20_000n, getAddress(FEE_TO)]);

  const sub = (extra: object) => ({ parentId: "1", params: params(addr()), nonce: randomNonce(), deadline: "1900000000", signature: `0x${randomNonce().slice(2)}${"00".repeat(33)}`, ...extra });
  assert.equal((await post("/spend/subgrant", sub({}))).status, 402);
  assert.equal((await post("/spend/subgrant", sub({ fee: "20000", feeRecipient: FEE_TO }))).status, 200);
  assert.deepEqual(sent[1].args.slice(2, 4), [20_000n, getAddress(FEE_TO)]);
});

test("/spend/grant: if the chain rejects it (e.g. invalid signature) nothing is sent", async () => {
  const { post, sent, owner, agent } = setup({ sim: () => ({ ok: false, message: "InvalidSignature" }) });
  const res = await post("/spend/grant", { owner, params: params(agent), nonce: randomNonce(), deadline: "1900000000", signature: SIG });
  assert.equal(res.status, 422);
  assert.match(((await res.json()) as { error: string }).error, /InvalidSignature/);
  assert.equal(sent.length, 0);
});

test("/spend/grant: per-user and global grant rate limits", async () => {
  const { post, agent } = setup({ maxGrantsPerHour: 2 });
  const body = () => ({ owner: addr(), params: params(agent), nonce: randomNonce(), deadline: "1900000000", signature: `0x${randomNonce().slice(2)}${"00".repeat(33)}` });
  assert.equal((await post("/spend/grant", body())).status, 200);
  assert.equal((await post("/spend/grant", body())).status, 200);
  assert.equal((await post("/spend/grant", body())).status, 429); // spam with different fresh keys
});

test("/spend/grant: a malformed body is rejected", async () => {
  const { post, owner } = setup();
  assert.equal((await post("/spend/grant", { owner, params: { agent: "x" } })).status, 400);
  assert.equal((await post("/spend/grant", { owner, params: params(addr()), nonce: "0x12", deadline: "1", signature: SIG })).status, 400);
});

test("/spend/topup: amount cap; unknown grant; money from the grant owner to its agent", async () => {
  const { post, sent, transfers, owner, agent } = setup({ maxTopUp: 50_000n });
  assert.equal((await post("/spend/topup", topUpBody("50001"))).status, 400);
  assert.equal((await post("/spend/topup", topUpBody("0"))).status, 400);
  assert.equal((await post("/spend/topup", { ...topUpBody(), grantId: "9" })).status, 404);
  const res = await post("/spend/topup", topUpBody("50000"));
  assert.equal(res.status, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].functionName, "topUpWithSig");
  assert.deepEqual(transfers[0], { from: owner, to: agent, amount: 50_000n }); // the expected transfer in the receipt is checked
});

test("/info announces the fee tariff (null without one)", async () => {
  assert.equal(((await (await setup().app.request("/info")).json()) as { fee: unknown }).fee, null);
  const info = (await (await setup({ fee: FEE }).app.request("/info")).json()) as { fee: unknown };
  assert.deepEqual(info.fee, { min: "3000", bps: 25, grant: "20000", recipient: FEE_TO, basis: "amount" });
});

test("/spend/topup: rejected if the fee is below the tariff or the recipient differs; if correct it goes on-chain with the fee", async () => {
  // 10 USDC → %0.25 = 0.025 (en az 0.003)
  const body = (fee: string, feeRecipient: string | null = FEE_TO) => ({ ...topUpBody("10000000"), fee, feeRecipient });
  const s = setup({ fee: FEE, maxTopUp: 10_000_000n });
  assert.equal((await s.post("/spend/topup", body("24999"))).status, 402);
  assert.equal((await s.post("/spend/topup", body("25000", addr()))).status, 402);
  assert.equal((await s.post("/spend/topup", { ...topUpBody("10000000") })).status, 402); // request without a fee
  const ok = await s.post("/spend/topup", body("25000"));
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as { fee: string }).fee, "25000");
  assert.deepEqual(s.sent[0].args.slice(1, 4), [10_000_000n, 25_000n, getAddress(FEE_TO)]);
});

test("/spend/topup: a relay without a tariff accepts no fee and sends a free top-up with a zero recipient", async () => {
  const { post, sent } = setup();
  assert.equal((await post("/spend/topup", { ...topUpBody(), fee: "5", feeRecipient: FEE_TO })).status, 400);
  assert.equal((await post("/spend/topup", topUpBody())).status, 200);
  assert.deepEqual(sent[0].args.slice(2, 4), [0n, "0x0000000000000000000000000000000000000000"]);
});

test("a grant for a non-USDC token isn't carried: top-up, sub-grant, revoke, refund", async () => {
  const { post, grants, owner, agent, sent } = setup();
  grants.set(1n, { owner, agent, token: addr(), revoked: false });
  const res = await post("/spend/topup", topUpBody());
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, "relay_usdc_only");
  assert.equal((await post("/spend/subgrant", { parentId: "1", params: params(addr()), nonce: randomNonce(), deadline: "1900000000", signature: SIG })).status, 400);
  assert.equal((await post("/spend/revoke", { grantId: "1", signer: owner, nonce: randomNonce(), deadline: "1900000000", signature: SIG })).status, 400);
  assert.equal(sent.length, 0);
});

test("/spend/topup: per-agent rate limit", async () => {
  const { post } = setup({ maxPerHour: 2 });
  assert.equal((await post("/spend/topup", topUpBody())).status, 200);
  assert.equal((await post("/spend/topup", topUpBody())).status, 200);
  assert.equal((await post("/spend/topup", topUpBody())).status, 429);
});

test("/spend/topup: if the same signature arrives twice concurrently, one transaction is sent", async () => {
  const { post, sent, setDelay } = setup();
  setDelay(20);
  const body = topUpBody();
  const [a, b] = await Promise.all([post("/spend/topup", body), post("/spend/topup", body)]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(sent.length, 1);
});

test("/spend/refund: ONLY from the grant's agent to the grant owner", async () => {
  const { post, refunds, owner, agent } = setup();
  const auth = (from: Address, to: Address) => ({ from, to, value: "5000", validAfter: "0", validBefore: "1900000000", nonce: randomNonce() });
  assert.equal((await post("/spend/refund", { grantId: "1", authorization: auth(agent, addr()), signature: SIG })).status, 400); // other recipient
  assert.equal((await post("/spend/refund", { grantId: "1", authorization: auth(addr(), owner), signature: SIG })).status, 400); // other sender
  const res = await post("/spend/refund", { grantId: "1", authorization: auth(agent, owner), signature: SIG });
  assert.equal(res.status, 200);
  assert.equal(refunds.length, 1);
  assert.equal(getAddress(refunds[0].to), owner);
});

test("/spend/revoke and /spend/subgrant are forwarded to the chain", async () => {
  const { post, sent, owner, agent } = setup();
  assert.equal((await post("/spend/revoke", { grantId: "1", signer: owner, nonce: randomNonce(), deadline: "1900000000", signature: SIG })).status, 200);
  assert.equal((await post("/spend/subgrant", { parentId: "1", params: params(addr()), nonce: randomNonce(), deadline: "1900000000", signature: SIG })).status, 200);
  assert.equal((await post("/spend/subgrant", { parentId: "9", params: params(agent), nonce: randomNonce(), deadline: "1900000000", signature: SIG })).status, 404);
  assert.deepEqual(sent.map((s) => s.functionName), ["revokeWithSig", "createSubGrantWithSig"]);
});

test("CORS: the web page's origin is allowed; /info returns the contract address", async () => {
  const { app } = setup();
  const res = await app.request("/info", { headers: { origin: "http://localhost:5173" } });
  assert.equal(res.headers.get("access-control-allow-origin"), "http://localhost:5173");
  assert.equal(((await res.json()) as { spendController: string }).spendController, CONTROLLER);
  const other = await app.request("/info", { headers: { origin: "https://kotu.example" } });
  assert.notEqual(other.headers.get("access-control-allow-origin"), "https://kotu.example");
});

test("/spend/grant: a grant to the fee collector is fee-free but requires a minimum owner balance; other grants stay paid", async () => {
  const collector = addr();
  const free = { agents: [collector], minBalance: 100_000n };
  const body = (agent: Address, extra: object = {}, p: object = {}) => ({
    owner: addr(), params: { ...params(agent), ...p }, nonce: randomNonce(), deadline: "1900000000",
    signature: `0x${randomNonce().slice(2)}${"00".repeat(33)}`, ...extra,
  });

  const rich = setup({ fee: FEE, feeFreeAgents: free, balance: 100_000n });
  const ok = await rich.post("/spend/grant", body(collector));
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as { fee: string }).fee, "0");
  assert.equal(rich.sent[0].args[3], 0n); // fee in the signature is 0
  assert.equal(rich.sent[0].args[4], "0x0000000000000000000000000000000000000000");
  assert.equal((await rich.post("/spend/grant", body(addr()))).status, 402); // another agent: fee required
  assert.equal((await rich.post("/spend/grant", body(collector, {}, { canDelegate: true }))).status, 400); // a fee-free grant can't create sub-grants
  // paying the fee anyway is allowed (to the tariff's recipient)
  assert.equal((await rich.post("/spend/grant", body(collector, { fee: "20000", feeRecipient: FEE_TO }))).status, 200);

  const poor = setup({ fee: FEE, feeFreeAgents: free, balance: 99_999n });
  const r = await poor.post("/spend/grant", body(collector));
  assert.equal(r.status, 402);
  assert.match(((await r.json()) as { error: string }).error, /at least/);
  assert.equal(poor.sent.length, 0);

  const info = (await (await rich.app.request("/info")).json()) as { feeFreeAgents: unknown };
  assert.deepEqual(info.feeFreeAgents, { agents: [collector], minBalance: "100000" });
});

// ── usage fee (bps% of spent) ────────────────────────────────────────────

function usageSetup(owed: bigint, balance = 1_000_000n, surcharge?: bigint, refundCost?: () => Promise<CycleCost | null>) {
  const paid: { kind: string; owner: Address; fee: bigint; surcharge?: bigint }[] = [];
  let current = owed;
  let sur = surcharge;
  let short: bigint | undefined;
  let onTrack: ((agent: Address, owner: Address) => void) | undefined;
  const usage = {
    track: async (agent: Address, owner: Address) => void onTrack?.(agent, owner),
    bps: 25, recipient: getAddress(FEE_TO), rateFor: () => 25,
    refundMin: surcharge === undefined ? undefined : 10_000n,
    // cycleShort = how far this cycle's fees are below the minimum (= surcharge + debt while a surcharge is due)
    owed: async (_a: Address, cost?: CycleCost) => {
      const gas = cost?.({ topUps: 1, grants: 1 }) ?? 0n;
      if (gas > current + (sur ?? 0n)) return { spent: current * 400n, paid: 0n, owed: current, surcharge: gas - current, cycleShort: gas };
      return { spent: current * 400n, paid: 0n, owed: current, ...(sur !== undefined && { surcharge: sur, cycleShort: short ?? (sur > 0n ? sur + current : 0n) }) };
    },
    recordTopUp: (_a: Address, owner: Address, fee: bigint) => (paid.push({ kind: "topup", owner, fee }), (current -= fee)),
    recordRefund: (_a: Address, owner: Address, fee: bigint, _tx?: Hex, s?: bigint) => {
      paid.push({ kind: "refund", owner, fee, ...(s ? { surcharge: s } : {}) });
      current -= fee - (s ?? 0n);
      if (sur !== undefined) (sur = 0n), (short = 0n); // the refund closes the cycle
    },
  };
  const s = setup({ fee: FEE, balance, maxTopUp: 5_000_000n });
  // the setup's service was built without a usage ledger: rebuild with the ledger on the same fake chain
  const app = createBudgetService({
    relayer: addr(), chain: s.chainRef, maxTopUp: 5_000_000n, maxPerHour: 30, chainId: baseChain.id, usdc: USDC.address,
    spend: { chain: s.spendRef, controller: CONTROLLER, fee: FEE, usage: usage as never, ...(refundCost ? { refundCost } : {}) },
  });
  const post = (path: string, body: unknown) => app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { ...s, app, post, paid, setCycleShort: (v: bigint) => (short = v), track: (fn: (agent: Address, owner: Address) => void) => void (onTrack = fn) };
}

test("usage tariff: /info basis spent, /spend/fee returns the debt", async () => {
  const u = usageSetup(2_500n);
  assert.equal(((await (await u.app.request("/info")).json()) as { fee: { basis: string } }).fee.basis, "spent");
  const q = (await (await u.app.request(`/spend/fee?agent=${u.agent}`)).json()) as { owed: string; bps: number; recipient: string };
  assert.deepEqual([q.owed, q.bps, q.recipient], ["2500", 25, getAddress(FEE_TO)]);
  assert.equal((await u.app.request("/spend/fee?agent=x")).status, 400);
});

test("usage tariff: the top-up fee is independent of the amount, equal to the debt; free without a debt", async () => {
  const u = usageSetup(2_500n);
  const body = (fee: string) => ({ ...topUpBody("1000000"), fee, feeRecipient: FEE_TO });
  const low = await u.post("/spend/topup", body("2499"));
  assert.equal(low.status, 402);
  assert.equal(((await low.json()) as { owed: string }).owed, "2500");
  assert.equal((await u.post("/spend/topup", body("2500"))).status, 200);
  assert.deepEqual(u.sent.at(-1)!.args.slice(1, 4), [1_000_000n, 2_500n, getAddress(FEE_TO)]);
  assert.deepEqual(u.paid[0], { kind: "topup", owner: u.owner, fee: 2_500n }); // written to the relay record (owner = refund address)
  // Debt cleared: a 1 USDC top-up is free (would have been 0.0025 under the old tariff)
  assert.equal((await u.post("/spend/topup", { ...topUpBody("1000000") })).status, 200);
  // The client signs a zero fee with the tariff's recipient: the relay must submit that recipient unchanged (the signature covers it;
  // replacing it with the zero address was rejected on-chain with InvalidSignature, live 2026-12-02)
  assert.equal((await u.post("/spend/topup", body("0"))).status, 200);
  assert.deepEqual(u.sent.at(-1)!.args.slice(1, 4), [1_000_000n, 0n, getAddress(FEE_TO)]);
});

test("usage tariff: on refund the debt goes to the fee recipient first; refund + fee can't exceed the balance", async () => {
  const u = usageSetup(2_500n, 600_000n);
  const auth = (to: Address, value: string) => ({ from: u.agent, to, value, validAfter: "0", validBefore: "1900000000", nonce: randomNonce() });
  // Refunding the whole balance without a fee: rejected (the fee can't be dodged)
  assert.equal((await u.post("/spend/refund", { grantId: "1", authorization: auth(u.owner, "600000"), signature: SIG })).status, 402);
  // Fee to another address: rejected
  assert.equal((await u.post("/spend/refund", { grantId: "1", authorization: auth(u.owner, "597500"), signature: SIG, fee: { authorization: auth(addr(), "2500"), signature: SIG } })).status, 400);
  // Exceeds the total balance
  assert.equal((await u.post("/spend/refund", { grantId: "1", authorization: auth(u.owner, "600000"), signature: SIG, fee: { authorization: auth(FEE_TO, "2500"), signature: SIG } })).status, 400);
  const ok = await u.post("/spend/refund", { grantId: "1", authorization: auth(u.owner, "597500"), signature: SIG, fee: { authorization: auth(FEE_TO, "2500"), signature: SIG } });
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as { fee: string }).fee, "2500");
  assert.deepEqual(u.refunds.map((r) => [getAddress(r.to), r.value]), [[getAddress(FEE_TO), 2_500n], [u.owner, 597_500n]]); // fee first
  assert.deepEqual(u.paid, [{ kind: "refund", owner: u.owner, fee: 2_500n }]); // recording the fee closes the cycle: no second record
});

test("usage tariff: if the debt exceeds the balance, the fee asked is at most the balance", async () => {
  const u = usageSetup(5_000n, 3_000n);
  const auth = (to: Address, value: string) => ({ from: u.agent, to, value, validAfter: "0", validBefore: "1900000000", nonce: randomNonce() });
  // A fee below the balance: rejected
  assert.equal((await u.post("/spend/refund", { grantId: "1", authorization: auth(u.owner, "1"), signature: SIG, fee: { authorization: auth(FEE_TO, "2999"), signature: SIG } })).status, 402);
  // The whole balance to the fee: no refund transaction is sent, the rest of the debt (2000) isn't lost, it's collected later
  const r = await u.post("/spend/refund", { grantId: "1", authorization: auth(u.owner, "0"), signature: SIG, fee: { authorization: auth(FEE_TO, "3000"), signature: SIG } });
  assert.equal(r.status, 200);
  assert.deepEqual(u.refunds.map((x) => [getAddress(x.to), x.value]), [[getAddress(FEE_TO), 3_000n]]);
});

test("signatures are checked before rate limits: garbage revokes can't use up a victim's limit", async () => {
  const victim = addr();
  const s = setup({ maxPerHour: 2, validSig: (signer) => signer !== victim });
  s.grants.set(1n, { owner: victim, agent: s.agent, token: USDC.address, revoked: false });
  const revoke = () => ({ grantId: "1", signer: victim, nonce: randomNonce(), deadline: "1900000000", signature: SIG });
  for (let i = 0; i < 5; i++) assert.equal((await s.post("/spend/revoke", revoke())).status, 401); // forged: rejected, not counted
  assert.equal(s.sent.length, 0);
});

test("a real ECDSA signature passes without the smart-wallet check; a wrong signer is rejected", async () => {
  const { createGrantTypedData } = await import("@allotrxyz/spend-controller");
  const key = generatePrivateKey();
  const owner = privateKeyToAccount(key);
  const s = setup({ validSig: () => false }); // no smart-wallet fallback
  const p = params(s.agent);
  const nonce = randomNonce();
  const td = createGrantTypedData({
    owner: owner.address, token: USDC.address,
    params: { ...p, periodLimit: 50000n, period: 86400, totalLimit: 0n, expiry: 1_900_000_000 },
    fee: 0n, feeRecipient: "0x0000000000000000000000000000000000000000", nonce, deadline: 1_900_000_000n, address: CONTROLLER, chainId: baseChain.id,
  } as never);
  const signature = await owner.signTypedData(td as never);
  const body = { owner: owner.address, params: p, nonce, deadline: "1900000000", signature };
  assert.equal((await s.post("/spend/grant", { ...body, owner: addr() })).status, 401);
  assert.equal((await s.post("/spend/grant", body)).status, 200);
});

test("/spend/grant with a permit: the owner's signature must cover that permit's value, deadline and token nonce", async () => {
  const { createGrantTypedData, createGrantWithPermitTypedData } = await import("@allotrxyz/spend-controller");
  const owner = privateKeyToAccount(generatePrivateKey());
  const s = setup({ validSig: () => false });
  const p = params(s.agent);
  const grant = { owner: owner.address, token: USDC.address, params: { ...p, periodLimit: 50000n, period: 86400, totalLimit: 0n, expiry: 1_900_000_000 }, deadline: 1_900_000_000n, address: CONTROLLER, chainId: baseChain.id };
  const permit = { value: "100000", deadline: "1900000000", nonce: "3", signature: PERMIT_SIG };
  const signed = async (withPermit: boolean, nonce = randomNonce()) => ({
    nonce,
    signature: await owner.signTypedData(
      (withPermit ? createGrantWithPermitTypedData({ ...grant, nonce, permit: { value: 100000n, deadline: 1_900_000_000n, nonce: 3n } } as never) : createGrantTypedData({ ...grant, nonce } as never)) as never,
    ),
  });
  const body = (sig: { nonce: string; signature: string }, pm: object) => ({ owner: owner.address, params: p, deadline: "1900000000", ...sig, permit: pm });
  // A plain CreateGrant signature can't be sent with a permit (and vice versa)
  assert.equal((await s.post("/spend/grant", body(await signed(false), permit))).status, 401);
  // Another permit value than the one signed
  assert.equal((await s.post("/spend/grant", body(await signed(true), { ...permit, value: "200000" }))).status, 401);
  // ... nor another token nonce; a permit without a nonce is malformed
  assert.equal((await s.post("/spend/grant", body(await signed(true), { ...permit, nonce: "4" }))).status, 401);
  const { nonce: _n, ...noNonce } = permit;
  assert.equal((await s.post("/spend/grant", body(await signed(true), noNonce))).status, 400);
  assert.equal((await s.post("/spend/grant", body(await signed(true), permit))).status, 200);
  assert.equal(s.sent.at(-1)!.functionName, "createGrantWithPermit");
});

test("revoking an already revoked grant is refused without a transaction", async () => {
  const s = setup();
  s.grants.set(1n, { owner: s.owner, agent: s.agent, token: USDC.address, revoked: true });
  const res = await s.post("/spend/revoke", { grantId: "1", signer: s.owner, nonce: randomNonce(), deadline: "1900000000", signature: SIG });
  assert.equal(res.status, 409);
  assert.equal(s.sent.length, 0);
});

test("errors the panel shows carry a code + human-readable params (translated there)", async () => {
  const collector = addr();
  const s = setup({ feeFreeAgents: { agents: [collector], minBalance: 100_000n }, balance: 50_000n });
  const res = await s.post("/spend/grant", { owner: s.owner, params: params(collector), nonce: randomNonce(), deadline: "1900000000", signature: SIG });
  assert.equal(res.status, 402);
  const body = (await res.json()) as { error: string; code: string; params: Record<string, string> };
  assert.equal(body.code, "fee_free_min_balance");
  assert.deepEqual(body.params, { min: "0.1" }); // USDC, not raw µUSDC
  assert.match(body.error, /at least 0\.1 USDC/);
});

test("refund minimum: the surcharge is paid with the debt; it can't be left in the wallet; the surcharge part is recorded apart", async () => {
  const u = usageSetup(2_500n, 600_000n, 7_500n);
  const auth = (to: Address, value: string) => ({ from: u.agent, to, value, validAfter: "0", validBefore: "1900000000", nonce: randomNonce() });
  const q = (await (await u.app.request(`/spend/fee?agent=${u.agent}`)).json()) as { surcharge: string };
  assert.equal(q.surcharge, "7500");
  assert.equal(((await (await u.app.request("/info")).json()) as { fee: { refundMin: string } }).fee.refundMin, "10000");
  // Only the debt: 402, the body says the full fee
  const short = await u.post("/spend/refund", { grantId: "1", authorization: auth(u.owner, "597500"), signature: SIG, fee: { authorization: auth(FEE_TO, "2500"), signature: SIG } });
  assert.equal(short.status, 402);
  assert.equal(((await short.json()) as { owed: string }).owed, "10000");
  // Leaving money in the wallet doesn't replace the surcharge (the debt could be left, the minimum can't)
  assert.equal((await u.post("/spend/refund", { grantId: "1", authorization: auth(u.owner, "100000"), signature: SIG })).status, 402);
  const ok = await u.post("/spend/refund", { grantId: "1", authorization: auth(u.owner, "590000"), signature: SIG, fee: { authorization: auth(FEE_TO, "10000"), signature: SIG } });
  assert.equal(ok.status, 200);
  assert.deepEqual(u.paid, [{ kind: "refund", owner: u.owner, fee: 10_000n, surcharge: 7_500n }]);
});

test("refund minimum: it follows the gas price; the quote is the full cost, a rise of up to a quarter after it is let go", async () => {
  let perCycle: bigint | null = 40_000n;
  const u = usageSetup(2_000n, 600_000n, 3_000n, async () => (perCycle === null ? null : () => perCycle!));
  const auth = (to: Address, value: string) => ({ from: u.agent, to, value, validAfter: "0", validBefore: "1900000000", nonce: randomNonce() });
  const quote = async () => ((await (await u.app.request(`/spend/fee?agent=${u.agent}`)).json()) as { surcharge: string }).surcharge;
  const refund = (fee: number) => u.post("/spend/refund", { grantId: "1", authorization: auth(u.owner, String(600_000 - fee)), signature: SIG, fee: { authorization: auth(FEE_TO, String(fee)), signature: SIG } });
  assert.equal(await quote(), "38000"); // 2000 of the 40000 is the usage fee
  assert.equal((await refund(31_999)).status, 402);
  perCycle = null; // prices can't be read: the fixed minimum
  assert.equal(await quote(), "3000");
  perCycle = 50_000n; // a quarter more than the 40000 the user agreed to
  assert.equal((await refund(39_999)).status, 402);
  assert.equal((await refund(40_000)).status, 200);
  assert.deepEqual(u.paid, [{ kind: "refund", owner: u.owner, fee: 40_000n, surcharge: 38_000n }]);
});

test("refund minimum: a balance below the surcharge all goes to the fee", async () => {
  const u = usageSetup(0n, 4_000n, 10_000n);
  const auth = (to: Address, value: string) => ({ from: u.agent, to, value, validAfter: "0", validBefore: "1900000000", nonce: randomNonce() });
  assert.equal((await u.post("/spend/refund", { grantId: "1", authorization: auth(u.owner, "4000"), signature: SIG })).status, 402);
  const r = await u.post("/spend/refund", { grantId: "1", authorization: auth(u.owner, "0"), signature: SIG, fee: { authorization: auth(FEE_TO, "4000"), signature: SIG } });
  assert.equal(r.status, 200);
  assert.deepEqual(u.paid, [{ kind: "refund", owner: u.owner, fee: 4_000n, surcharge: 4_000n }]);
});

test("dedupe: the same refund twice at once is one transfer (nonce case doesn't matter); two revokes of one grant are one transaction; fee: null isn't a crash", async () => {
  const s = setup();
  s.chainRef.sendRefund = async (a: Eip3009Auth) => (await new Promise((r) => setTimeout(r, 20)), s.refunds.push(a), `0x${"bb".repeat(32)}` as Hex);
  const nonce = randomNonce();
  const body = (n: string) => ({ grantId: "1", authorization: { from: s.agent, to: s.owner, value: "5000", validAfter: "0", validBefore: "1900000000", nonce: n }, signature: SIG });
  const [a, b] = await Promise.all([s.post("/spend/refund", body(nonce)), s.post("/spend/refund", body(nonce.toUpperCase().replace("0X", "0x")))]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.equal(s.refunds.length, 1);

  s.setDelay(20);
  const revoke = () => ({ grantId: "1", signer: s.owner, nonce: randomNonce(), deadline: "1900000000", signature: SIG });
  const [r1, r2] = await Promise.all([s.post("/spend/revoke", revoke()), s.post("/spend/revoke", revoke())]);
  assert.deepEqual([r1.status, r2.status], [200, 200]);
  assert.equal(s.sent.filter((c) => c.functionName === "revokeWithSig").length, 1);

  s.grants.set(1n, { ...s.grants.get(1n)!, revoked: false });
  const nul = await s.post("/spend/refund", { ...body(randomNonce()), fee: null });
  assert.equal(nul.status, 200); // no fee tariff on this relay: a plain refund
  assert.equal((await s.post("/spend/refund", { ...body(randomNonce()), fee: 5 })).status, 400);
});

test("refund minimum counts fees actually paid: leaving the debt in the wallet doesn't count toward it", async () => {
  // debt 6000 (≥ the 4000 still short of the minimum: no surcharge on a full payment), minimum short 6000 this cycle
  const u = usageSetup(6_000n, 600_000n, 0n);
  const auth = (to: Address, value: string) => ({ from: u.agent, to, value, validAfter: "0", validBefore: "1900000000", nonce: randomNonce() });
  // A partial refund that leaves the debt in the wallet and pays only 1000: below what this cycle still owes the minimum
  u.setCycleShort(6_000n);
  const r = await u.post("/spend/refund", { grantId: "1", authorization: auth(u.owner, "100000"), signature: SIG, fee: { authorization: auth(FEE_TO, "1000"), signature: SIG } });
  assert.equal(r.status, 402);
  assert.equal(((await r.json()) as { required: string }).required, "6000");
  const ok = await u.post("/spend/refund", { grantId: "1", authorization: auth(u.owner, "100000"), signature: SIG, fee: { authorization: auth(FEE_TO, "6000"), signature: SIG } });
  assert.equal(ok.status, 200);
  assert.deepEqual(u.paid, [{ kind: "refund", owner: u.owner, fee: 6_000n }]); // all of it usage debt: no surcharge part
});

test("a value that passes the shape check but can't be parsed is a 400, not a 500", async () => {
  const s = setup();
  // 64 bytes of hex: isHex passes, parsing as a 65-byte signature doesn't
  const r = await s.post("/spend/topup", { ...topUpBody(), signature: `0x${"11".repeat(10)}` });
  assert.ok(r.status < 500, `status ${r.status}`);
});

test("/spend/grant (beta cap): a grant needs a total limit at or under the cap; /info announces it; nothing sent otherwise", async () => {
  const { app, post, sent, owner, agent } = setup({ maxGrantTotal: 20_000_000n });
  const grant = (totalLimit: string) => post("/spend/grant", { owner, params: { ...params(agent), totalLimit }, nonce: randomNonce(), deadline: "1900000000", signature: SIG });
  for (const total of ["0", "20000001"]) {
    const r = await grant(total);
    assert.equal(r.status, 400);
    assert.deepEqual(await r.json(), { error: "during the beta a grant's total budget can be at most 20 USDC", code: "grant_too_large", params: { max: "20" } });
  }
  assert.equal(sent.length, 0);
  assert.equal((await grant("20000000")).status, 200);
  assert.equal(((await (await app.request("/info")).json()) as { maxGrantTotal: string }).maxGrantTotal, "20000000");
});

// ── gas protection: short-lived grants, smart-wallet signers, quotas ─────────────────

const sig = () => `0x${randomNonce().slice(2)}${"00".repeat(33)}` as Hex;
const soon = (s: number) => Math.floor(Date.now() / 1000) + s;

test("/spend/grant and /spend/subgrant: a grant that expires within 10 minutes is refused without a transaction", async () => {
  const { post, sent, owner, agent } = setup();
  const grant = (expiry: number) => post("/spend/grant", { owner, params: { ...params(agent), expiry }, nonce: randomNonce(), deadline: "1900000000", signature: sig() });
  const short = await grant(soon(590));
  assert.equal(short.status, 400);
  assert.deepEqual(((await short.json()) as { code: string; params: object }), { error: "the grant expires too soon (its expiry must be at least 10 minutes from now)", code: "grant_expiry_too_soon", params: { minutes: 10 } });
  assert.equal((await post("/spend/subgrant", { parentId: "1", params: { ...params(addr()), expiry: soon(2) }, nonce: randomNonce(), deadline: "1900000000", signature: sig() })).status, 400);
  assert.equal(sent.length, 0);
  assert.equal((await grant(soon(660))).status, 200);
});

test("signers with code have their own small limits: they never use up the general grant and revoke counters", async () => {
  const s = setup({ maxGrantsPerHour: 2 });
  const wallets = new Set<Address>();
  s.spendRef.isContract = async (a) => wallets.has(a);
  const wallet = () => {
    const a = addr();
    wallets.add(a);
    return a;
  };
  const grant = (owner: Address) => s.post("/spend/grant", { owner, params: params(s.agent), nonce: randomNonce(), deadline: "1900000000", signature: sig() });
  const w = wallet();
  for (let i = 0; i < 3; i++) assert.equal((await grant(w)).status, 200);
  assert.equal((await grant(w)).status, 429); // 3 per hour for one smart wallet
  // 10 per hour across all smart wallets that give their first one (w's second and third are counted apart)
  for (let i = 0; i < 9; i++) assert.equal((await grant(wallet())).status, 200);
  assert.equal((await grant(wallet())).status, 429);
  // Plain keys are untouched by all of that: their own counter (2 here) is still empty
  assert.equal((await grant(addr())).status, 200);
  assert.equal((await grant(addr())).status, 200);
  assert.equal((await grant(addr())).status, 429);
  assert.equal(s.sent.length, 14);
});

test("a smart wallet whose relay transaction failed on-chain is refused afterwards; a plain key isn't", async () => {
  const s = setup();
  const wallet = addr();
  s.spendRef.isContract = async (a) => a === wallet;
  s.spendRef.confirmGrantCreated = async () => null; // mined, reverted: the simulation had passed
  const grant = (owner: Address) => s.post("/spend/grant", { owner, params: params(s.agent), nonce: randomNonce(), deadline: "1900000000", signature: sig() });
  assert.equal((await grant(wallet)).status, 502);
  assert.equal((await grant(wallet)).status, 429);
  assert.equal(s.sent.length, 1);
  // The same wallet can't burn gas through a revoke of a grant it is only the agent of
  s.grants.set(5n, { owner: addr(), agent: wallet, token: USDC.address, revoked: false });
  assert.equal((await s.post("/spend/revoke", { grantId: "5", signer: wallet, nonce: randomNonce(), deadline: "1900000000", signature: sig() })).status, 429);
  const key = addr();
  assert.equal((await grant(key)).status, 502);
  assert.equal((await grant(key)).status, 502);

  // A failed revoke by a smart-wallet agent blocks it the same way
  const r = setup();
  r.grants.set(1n, { owner: r.owner, agent: wallet, token: USDC.address, revoked: false });
  r.spendRef.isContract = async (a) => a === wallet;
  r.chainRef.confirmSuccess = async () => false;
  const revoke = () => r.post("/spend/revoke", { grantId: "1", signer: wallet, nonce: randomNonce(), deadline: "1900000000", signature: sig() });
  assert.equal((await revoke()).status, 502);
  assert.equal((await revoke()).status, 429);
  assert.equal(r.sent.length, 1);
});

test("/spend/revoke: a smart-wallet signer must be the grant's owner or agent", async () => {
  const s = setup();
  const stranger = addr();
  s.spendRef.isContract = async () => true;
  const revoke = (signer: Address) => s.post("/spend/revoke", { grantId: "1", signer, nonce: randomNonce(), deadline: "1900000000", signature: sig() });
  const res = await revoke(stranger);
  assert.equal(res.status, 403);
  assert.equal(((await res.json()) as { code: string }).code, "revoke_signer_not_party");
  assert.equal(s.sent.length, 0);
  assert.equal((await revoke(s.agent)).status, 200);
  assert.equal(s.sent.length, 1);
});

test("/spend/revoke: a stranger's rejected request in flight is never the answer the owner's revoke gets", async () => {
  const stranger = addr();
  const s = setup({ sim: (c) => (c.args[1] === stranger ? { ok: false, message: "NotAuthorized" } : { ok: true }) });
  // The stranger's simulation is slow: its request is still running when the owner's arrives
  const simulate = s.spendRef.simulate;
  s.spendRef.simulate = async (c) => {
    if (c.args[1] === stranger) await new Promise((r) => setTimeout(r, 40));
    return simulate(c);
  };
  const revoke = (signer: Address) => s.post("/spend/revoke", { grantId: "1", signer, nonce: randomNonce(), deadline: "1900000000", signature: sig() });
  const [bad, good] = await Promise.all([revoke(stranger), revoke(s.owner)]);
  assert.equal(bad.status, 422);
  assert.equal(good.status, 200);
  assert.equal(s.sent.length, 1);
  // The agent still joins the owner's running transaction
  s.setDelay(30);
  s.grants.set(2n, { ...s.grants.get(1n)! });
  const second = (signer: Address) => s.post("/spend/revoke", { grantId: "2", signer, nonce: randomNonce(), deadline: "1900000000", signature: sig() });
  const both = await Promise.all([second(s.owner), second(s.agent)]);
  assert.deepEqual(both.map((r) => r.status), [200, 200]);
  assert.equal(s.sent.length, 2);
});

test("fee-free grants: one owner gets 2 per hour, so a single wallet can't take the whole quota", async () => {
  const collector = addr();
  const s = setup({ fee: FEE, feeFreeAgents: { agents: [collector], minBalance: 100_000n }, balance: 100_000n });
  const grant = (owner: Address) => s.post("/spend/grant", { owner, params: params(collector), nonce: randomNonce(), deadline: "1900000000", signature: sig() });
  assert.equal((await grant(s.owner)).status, 200);
  assert.equal((await grant(s.owner)).status, 200);
  assert.equal((await grant(s.owner)).status, 429);
  assert.equal((await grant(addr())).status, 200); // others still get theirs
  // Paying the fee is still possible for that owner
  assert.equal((await s.post("/spend/grant", { owner: s.owner, params: params(collector), fee: "20000", feeRecipient: FEE_TO, nonce: randomNonce(), deadline: "1900000000", signature: sig() })).status, 200);
});

test("fee-free grants used up for the hour: /info asks for the fee, and a new seller's grant with the fee goes through", async () => {
  const collector = addr();
  const s = setup({ fee: FEE, feeFreeAgents: { agents: [collector], minBalance: 100_000n }, balance: 100_000n });
  const grant = (more: object = {}) => s.post("/spend/grant", { owner: addr(), params: params(collector), nonce: randomNonce(), deadline: "1900000000", signature: sig(), ...more });
  const free = async () => ((await (await s.app.request("/info")).json()) as { feeFreeAgents: unknown }).feeFreeAgents;
  for (let i = 0; i < 10; i++) assert.equal((await grant()).status, 200); // each from another wallet
  assert.equal((await grant()).status, 429);
  assert.equal(await free(), null);
  assert.equal((await grant({ fee: "20000", feeRecipient: FEE_TO })).status, 200);
});

// ── a transaction sent but not confirmed in time is "pending", never "failed" ─────────────

test("/spend/topup: a receipt that can't be read in time answers 202 pending with the hash; nothing is recorded", async () => {
  const u = usageSetup(0n);
  u.chainRef.confirmTransfer = async () => {
    throw new Error("Timed out while waiting for transaction");
  };
  const res = await u.post("/spend/topup", topUpBody("1000000"));
  assert.equal(res.status, 202);
  const b = (await res.json()) as { pending: boolean; txHash: string; code: string };
  assert.deepEqual([b.pending, b.code, b.txHash], [true, "tx_pending", `0x${"1".padStart(64, "0")}`]);
  assert.equal(u.paid.length, 0);
  // A send that ends without a clear result may have reached the network: pending without a hash. A sure failure stays an error.
  u.spendRef.send = async () => {
    throw new Error("socket hang up");
  };
  const lost = await u.post("/spend/topup", topUpBody("1000000"));
  assert.equal(lost.status, 202);
  assert.deepEqual(((await lost.json()) as { pending: boolean; txHash?: string }).txHash, undefined);
  u.spendRef.send = async () => {
    throw new Error("execution reverted: NonceAlreadyUsed");
  };
  assert.equal((await u.post("/spend/topup", topUpBody("1000000"))).status, 500);
});

test("/spend/refund: a pending fee transfer stops before the refund; a pending refund names its transfer and the confirmed fee", async () => {
  const auth = (u: { agent: Address }, to: Address, value: string) => ({ from: u.agent, to, value, validAfter: "0", validBefore: "1900000000", nonce: randomNonce() });
  const body = (u: { agent: Address; owner: Address }) => ({ grantId: "1", authorization: auth(u, u.owner, "500000"), signature: SIG, fee: { authorization: auth(u, FEE_TO, "2500"), signature: SIG } });
  const timeout = async (): Promise<boolean> => {
    throw new Error("Timed out while waiting for transaction");
  };

  const a = usageSetup(2_500n, 600_000n);
  a.chainRef.confirmTransfer = timeout;
  const feePending = await a.post("/spend/refund", body(a));
  assert.equal(feePending.status, 202);
  assert.deepEqual(await feePending.json(), { error: "the transaction was sent and is awaiting confirmation: check it before signing again", code: "tx_pending", pending: true, txHash: `0x${"bb".repeat(32)}`, leg: "fee" });
  assert.equal(a.refunds.length, 1); // only the fee transfer went out
  assert.equal(a.paid.length, 0);

  const b = usageSetup(2_500n, 600_000n);
  b.chainRef.confirmTransfer = async (_h, _f, to) => (to === getAddress(FEE_TO) ? true : timeout());
  const refundPending = await b.post("/spend/refund", body(b));
  assert.equal(refundPending.status, 202);
  const j = (await refundPending.json()) as { pending: boolean; leg: string; txHash: string; feeTxHash: string };
  assert.deepEqual([j.pending, j.leg, j.txHash, j.feeTxHash], [true, "refund", `0x${"bb".repeat(32)}`, `0x${"bb".repeat(32)}`]);
  assert.equal(b.refunds.length, 2);
  assert.equal(b.paid.length, 1); // the confirmed fee is recorded
});

test("/spend/revoke: the grant's owner is never held back by the smart-wallet limits or an earlier failed transaction", async () => {
  const s = setup();
  const wallet = addr();
  s.spendRef.isContract = async (a) => a === wallet;
  // A failed grant blocks the smart wallet for new grants…
  s.spendRef.confirmGrantCreated = async () => null;
  const grant = () => s.post("/spend/grant", { owner: wallet, params: params(s.agent), nonce: randomNonce(), deadline: "1900000000", signature: sig() });
  assert.equal((await grant()).status, 502);
  assert.equal((await grant()).status, 429);
  // …but it still revokes every grant it owns, more than the 3 per hour a smart-wallet signer otherwise gets
  for (let id = 10n; id < 15n; id++) {
    s.grants.set(id, { owner: wallet, agent: addr(), token: USDC.address, revoked: false });
    assert.equal((await s.post("/spend/revoke", { grantId: id.toString(), signer: wallet, nonce: randomNonce(), deadline: "1900000000", signature: sig() })).status, 200);
  }
  // As a grant's agent (not its owner) the same wallet stays refused
  s.grants.set(20n, { owner: addr(), agent: wallet, token: USDC.address, revoked: false });
  assert.equal((await s.post("/spend/revoke", { grantId: "20", signer: wallet, nonce: randomNonce(), deadline: "1900000000", signature: sig() })).status, 429);
});

test("/spend/revoke: the owner never gets the answer to a request of the agent's key", async () => {
  // Whoever holds the agent's key repeats a revoke with a used nonce: signed properly, always rejected, never counted
  const s = setup({ sim: (c) => (c.args[1] === s.agent ? { ok: false, message: "NonceAlreadyUsed" } : { ok: true }) });
  const simulate = s.spendRef.simulate;
  s.spendRef.simulate = async (c) => {
    if (c.args[1] === s.agent) await new Promise((r) => setTimeout(r, 40));
    return simulate(c);
  };
  const revoke = (signer: Address) => s.post("/spend/revoke", { grantId: "1", signer, nonce: randomNonce(), deadline: "1900000000", signature: sig() });
  const [bad, good] = await Promise.all([revoke(s.agent), revoke(s.owner)]);
  assert.deepEqual([bad.status, good.status], [422, 200]);
});

test("/spend/revoke: the owner of a grant the relay made waits for no limit, whatever others used up", async () => {
  const lines: string[] = [];
  let t = 1_800_000_000;
  const now = () => t;
  const ownGrants = memoryOwnGrants();
  const losses = createLossBudget({ maxWei: 1_000_000n, now, log: (m) => lines.push(m) });
  const s = setup({ maxPerHour: 1000, now, more: { ownGrants, losses, maxRevokesPerHour: 5 } });
  s.spendRef.costOf = async () => 50_000n;
  const revoke = (id: bigint, signer: Address) => s.post("/spend/revoke", { grantId: id.toString(), signer, nonce: randomNonce(), deadline: "1900000000", signature: sig() });
  // Strangers stop grants they made themselves on-chain: 5 an hour together, and 200,000 wei a day (20% of the daily limit)
  let id = 100n;
  const strangers = async () => {
    let n = 0;
    for (let i = 0; i < 6; i++, id++) {
      const owner = addr();
      s.grants.set(id, { owner, agent: owner, token: USDC.address, revoked: false });
      if ((await revoke(id, owner)).status === 200) n++;
    }
    return n;
  };
  assert.equal(await strangers(), 4);
  assert.equal(lines.filter((l) => /^!!! URGENT .*limit for lost gas is used up/.test(l)).length, 1);
  assert.equal(await strangers(), 0);
  // The relay's own grants: plain key and smart wallet, more than any limit allows
  const contracts = new Set<Address>();
  s.spendRef.isContract = async (a) => contracts.has(a);
  for (let i = 0; i < 40; i++, id++) {
    const owner = i % 2 ? s.owner : addr();
    if (!(i % 2)) contracts.add(owner);
    s.grants.set(id, { owner, agent: addr(), token: USDC.address, revoked: false });
    ownGrants.add(id, owner);
    assert.equal((await revoke(id, owner)).status, 200);
  }
  // A day later there's room for strangers again
  t += 86_401;
  assert.equal(await strangers(), 4);
});

test("/spend/revoke: a revoke that keeps failing on-chain costs three transactions, then the limits apply; nobody else notices", async () => {
  const now = () => 1_800_000_000;
  const ownGrants = memoryOwnGrants();
  const losses = createLossBudget({ maxWei: 1_000_000n, now, log: () => {} });
  const s = setup({ now, more: { ownGrants, losses } });
  s.spendRef.isContract = async () => true;
  s.spendRef.costOf = async () => 60_000n;
  s.chainRef.confirmSuccess = async () => false;
  ownGrants.add(1n, s.owner);
  const revoke = () => s.post("/spend/revoke", { grantId: "1", signer: s.owner, nonce: randomNonce(), deadline: "1900000000", signature: sig() });
  const got: number[] = [];
  for (let i = 0; i < 8; i++) got.push((await revoke()).status);
  assert.deepEqual(got, [502, 502, 502, 502, 429, 429, 429, 429]); // 4 x 60,000: the revokes' part (200,000) is used up
  const honest = addr();
  s.grants.set(2n, { owner: honest, agent: addr(), token: USDC.address, revoked: false });
  ownGrants.add(2n, honest);
  s.chainRef.confirmSuccess = async () => true;
  assert.equal((await s.post("/spend/revoke", { grantId: "2", signer: honest, nonce: randomNonce(), deadline: "1900000000", signature: sig() })).status, 200);
});

test("/spend/revoke: a grant whose receipt came late is recognized as the relay's; a receipt that doesn't come is pending, not failed", async () => {
  const s = setup({ more: { maxRevokesPerHour: 0 } }); // no room for strangers
  const revoke = () => s.post("/spend/revoke", { grantId: "1", signer: s.owner, nonce: randomNonce(), deadline: "1900000000", signature: sig() });
  assert.equal((await revoke()).status, 429);
  const late = async (): Promise<never> => {
    throw new Error("Timed out while waiting for transaction");
  };
  s.spendRef.confirmGrantCreated = late;
  assert.equal((await s.post("/spend/grant", { owner: s.owner, params: params(s.agent), nonce: randomNonce(), deadline: "1900000000", signature: sig() })).status, 202);
  assert.equal((await revoke()).status, 429);
  s.spendRef.confirmGrantCreated = async () => 1n;
  s.chainRef.confirmSuccess = late;
  const pending = await revoke();
  assert.equal(pending.status, 202);
  assert.deepEqual(((({ pending, code }) => ({ pending, code }))((await pending.json()) as { pending: boolean; code: string })), { pending: true, code: "tx_pending" });
  s.chainRef.confirmSuccess = async () => true;
  assert.equal((await revoke()).status, 200);
  assert.equal((await revoke()).status, 409); // a node a little behind still calls it active: no second transaction
});

test("/spend/grant: one wallet's grants go one after another, so only the first of many on the same USDC is sent", async () => {
  // 10,000 µUSDC in the wallet, 10,000 a grant: a grant that isn't mined yet doesn't show in the next one's simulation
  let mined = 0, sent = 0;
  const s = setup({ fee: FEE, sim: () => (mined ? { ok: false, message: "ERC20: transfer amount exceeds balance" } : { ok: true }) });
  s.spendRef.send = async () => (sent++, `0x${sent.toString(16).padStart(64, "0")}` as Hex);
  s.spendRef.confirmGrantCreated = async (tx) => (await new Promise((r) => setTimeout(r, 5)), mined++, BigInt(tx) === 1n ? 7n : null);
  const grant = () => s.post("/spend/grant", { owner: s.owner, params: params(s.agent), fee: "20000", feeRecipient: FEE_TO, nonce: randomNonce(), deadline: "1900000000", signature: sig() });
  const all = (await Promise.all(Array.from({ length: 10 }, grant))).map((r) => r.status).sort();
  assert.deepEqual(all, [200, ...Array(9).fill(422)]);
  assert.equal(sent, 1);
});

test("daily limit for lost gas: used up by new smart wallets it stops only them; wallets with an earlier grant and plain keys go on", async () => {
  let t = 1_800_000_000;
  const now = () => t;
  const losses = createLossBudget({ maxWei: 1_000_000n, now, log: () => {} });
  const known = addr(), burners = new Set<Address>();
  const s = setup({ now, more: { losses, maxContractGrantsPerHour: 50 } });
  s.spendRef.isContract = async (a) => a === known || burners.has(a);
  s.spendRef.costOf = async () => 150_000n;
  let last: Address = known;
  s.spendRef.send = async (c) => ((last = c.args[0] as Address), `0x${"1".padStart(64, "0")}`);
  s.spendRef.confirmGrantCreated = async () => (burners.has(last) ? null : 9n);
  const grant = async (owner: Address) => (await s.post("/spend/grant", { owner, params: params(s.agent), nonce: randomNonce(), deadline: "1900000000", signature: sig() })).status;
  const burner = () => {
    const a = addr();
    burners.add(a);
    return a;
  };
  assert.equal(await grant(known), 200);
  assert.deepEqual([await grant(burner()), await grant(burner()), await grant(burner()), await grant(burner())], [502, 502, 502, 429]); // 400,000 of the million
  assert.equal(await grant(known), 200);
  assert.equal(await grant(addr()), 200);
  t += 86_401;
  assert.equal(await grant(burner()), 502);
});

test("little gas left: no grants and no top-ups, but revokes and refunds go on", async () => {
  let low = true;
  const s = setup({ more: { gasLow: () => low } });
  const grant = () => s.post("/spend/grant", { owner: s.owner, params: params(s.agent), nonce: randomNonce(), deadline: "1900000000", signature: sig() });
  for (const r of [await grant(), await s.post("/spend/topup", topUpBody())]) {
    assert.equal(r.status, 503);
    assert.equal(((await r.json()) as { code: string }).code, "relay_low_gas");
  }
  const auth = { from: s.agent, to: s.owner, value: "5000", validAfter: "0", validBefore: "1900000000", nonce: randomNonce() };
  assert.equal((await s.post("/spend/refund", { grantId: "1", authorization: auth, signature: SIG })).status, 200);
  assert.equal((await s.post("/spend/revoke", { grantId: "1", signer: s.owner, nonce: randomNonce(), deadline: "1900000000", signature: sig() })).status, 200);
  low = false;
  assert.equal((await grant()).status, 200);
});

test("viem: a node that doesn't answer isn't \"no such grant\", and a receipt that doesn't come lets the wallet's nonce start again from the chain", async () => {
  let fail: Error;
  const resets: unknown[] = [];
  const pub = {
    readContract: async () => { throw fail; },
    waitForTransactionReceipt: async (p: { timeout: number }) => { throw new Error(p.timeout < 60_000 ? "Timed out" : "too late for the panel"); },
  };
  const account = { address: addr(), nonceManager: { reset: (p: unknown) => resets.push(p) } };
  const wallet = { account, chain: baseChain };
  const spend = viemSpendChain(pub as never, wallet as never, CONTROLLER), relay = viemRelayChain(pub as never, wallet as never);
  fail = new BaseError("x", { cause: new ContractFunctionRevertedError({ abi: spendControllerAbi, functionName: "getGrant", data: encodeErrorResult({ abi: spendControllerAbi, errorName: "UnknownGrant", args: [1n] }) }) });
  assert.equal(await spend.readGrant(1n), null);
  fail = new Error("fetch failed");
  await assert.rejects(spend.readGrant(1n), /fetch failed/);
  await assert.rejects(relay.confirmSuccess("0x1"), /Timed out/);
  await assert.rejects(spend.confirmGrantCreated("0x1"), /Timed out/);
  assert.deepEqual(resets, Array(2).fill({ address: account.address, chainId: baseChain.id }));
});

test("/spend/topup: our transaction reverted but the signature was used by someone else's: not marked as failed", async () => {
  const s = setup({ confirm: () => false });
  s.chainRef.reverted = async () => true;
  s.spendRef.nonceUsed = async (via, signer) => (assert.deepEqual([via, signer], ["spend", s.agent]), true);
  const landed = (await (await s.post("/spend/topup", topUpBody())).json()) as { failed?: boolean };
  assert.equal(landed.failed, undefined); // the client looks the nonce up on-chain
  s.spendRef.nonceUsed = async () => false;
  assert.equal(((await (await s.post("/spend/topup", topUpBody())).json()) as { failed?: boolean }).failed, true);
});

test("/spend/topup pending: the agent is followed by the ledger from then on (no fee, no cycle); a reverted receipt is marked failed", async () => {
  const u = usageSetup(0n);
  const tracked: { agent: Address; owner: Address }[] = [];
  const timeout = async (): Promise<boolean> => {
    throw new Error("Timed out while waiting for transaction");
  };
  u.chainRef.confirmTransfer = timeout;
  u.track((agent, owner) => tracked.push({ agent, owner }));
  assert.equal((await u.post("/spend/topup", topUpBody("1000000"))).status, 202);
  assert.deepEqual(tracked, [{ agent: u.agent, owner: u.owner }]);
  assert.equal(u.paid.length, 0);

  // The receipt was read and says reverted: a definite failure, marked so. Without that proof the hash comes back unmarked.
  u.chainRef.confirmTransfer = async () => false;
  u.chainRef.reverted = async () => true;
  const failed = await u.post("/spend/topup", topUpBody("1000000"));
  assert.equal(failed.status, 502);
  const fb = (await failed.json()) as { failed?: boolean; pending?: boolean; txHash: string };
  assert.deepEqual([fb.failed, fb.pending, typeof fb.txHash], [true, undefined, "string"]);
  u.chainRef.reverted = async () => false;
  const odd = (await (await u.post("/spend/topup", topUpBody("1000000"))).json()) as { failed?: boolean };
  assert.equal(odd.failed, undefined);
  u.chainRef.reverted = async () => {
    throw new Error("RPC down");
  };
  assert.equal(((await (await u.post("/spend/topup", topUpBody("1000000"))).json()) as { failed?: boolean }).failed, undefined);
});

// ── smart wallets (e.g. a Base Account) ──────────────────────────────────────────────

const WALLET_SIG = `0x${"ab".repeat(224)}` as Hex; // a wallet's own format, no v/r/s in it
const WALLET_PERMIT = `0x${"cd".repeat(224)}` as Hex;
const wrapped = (signature: Hex, factory: Address = WALLET_FACTORIES[0], data: Hex = "0x3ffba36f") => serializeErc6492Signature({ address: factory, data, signature });
const walletBody = (owner: Address, agent: Address, signature: Hex, permitSignature: Hex) => ({
  owner, params: params(agent), nonce: randomNonce(), deadline: "1900000000", signature,
  permit: { value: "100000", deadline: "1900000000", nonce: "7", signature: permitSignature },
});

test("/spend/grant: a smart wallet's permit goes to USDC in the wallet's own format, in the same transaction as the grant", async () => {
  const s = setup();
  s.spendRef.isContract = async (a) => a === s.owner;
  assert.equal((await s.post("/spend/grant", walletBody(s.owner, s.agent, WALLET_SIG, WALLET_PERMIT))).status, 200);
  assert.equal(s.sent.length, 1);
  const [call] = s.sent;
  assert.equal(call.functionName, "createGrantWithPermit");
  assert.deepEqual(call.wallet, { permitSignature: WALLET_PERMIT });
  assert.deepEqual(call.args[8], { value: 100000n, deadline: 1900000000n, nonce: 7n, v: 0, r: zeroHash, s: zeroHash });

  const calls = walletGrantCalls({ ...call, wallet: call.wallet! }, CONTROLLER);
  assert.deepEqual(calls.map((c) => [c.target, c.allowFailure]), [[USDC.address, true], [CONTROLLER, false]]);
  const permit = decodeFunctionData({ abi: parseAbi(["function permit(address,address,uint256,uint256,bytes)"]), data: calls[0].callData });
  assert.deepEqual(permit.args, [s.owner, CONTROLLER, 100000n, 1900000000n, WALLET_PERMIT]); // spender is always the contract
});

test("/spend/grant: a smart wallet that isn't on-chain yet is created first, only by a known factory", async () => {
  const s = setup();
  s.spendRef.isContract = async () => false;
  const seen: Hex[] = [];
  s.spendRef.verifySignature = async (_a, _t, signature) => (seen.push(signature), true);
  const ok = walletBody(s.owner, s.agent, wrapped(WALLET_SIG), wrapped(WALLET_PERMIT));
  assert.equal((await s.post("/spend/grant", ok)).status, 200);
  const [call] = s.sent;
  assert.deepEqual(call.wallet, { permitSignature: WALLET_PERMIT, deploy: { factory: WALLET_FACTORIES[0], data: "0x3ffba36f" } });
  assert.equal(call.args[7], WALLET_SIG); // the contract gets the wallet's own signature, not the wrapper
  assert.deepEqual(seen, [ok.signature]); // the off-chain check gets the wrapper
  assert.deepEqual(walletGrantCalls({ ...call, wallet: call.wallet! }, CONTROLLER).map((c) => c.target), [WALLET_FACTORIES[0], USDC.address, CONTROLLER]);

  // Anyone else's factory would be a stranger's code run at the relay's cost
  const res = await s.post("/spend/grant", walletBody(s.owner, s.agent, wrapped(WALLET_SIG, addr()), wrapped(WALLET_PERMIT)));
  assert.equal(res.status, 401);
  assert.equal(s.sent.length, 1);

  // Created in the meantime: the wrapper is dropped and nothing is created again
  s.spendRef.isContract = async () => true;
  assert.equal((await s.post("/spend/grant", walletBody(s.owner, s.agent, wrapped(WALLET_SIG), wrapped(WALLET_PERMIT)))).status, 200);
  assert.deepEqual(s.sent[1].wallet, { permitSignature: WALLET_PERMIT });
});

test("/spend/grant: an address without code can't send a permit in a smart wallet's format; a 7702 account's regular one goes as before", async () => {
  const s = setup();
  s.spendRef.isContract = async () => false;
  const res = await s.post("/spend/grant", walletBody(s.owner, s.agent, SIG, WALLET_PERMIT));
  assert.equal(res.status, 401);
  assert.equal(((await res.json()) as { code: string }).code, "invalid_signature");
  assert.equal(s.sent.length, 0);

  s.spendRef.isContract = async () => true;
  assert.equal((await s.post("/spend/grant", walletBody(s.owner, s.agent, SIG, PERMIT_SIG))).status, 200);
  assert.equal(s.sent[0].wallet, undefined);
  assert.equal((s.sent[0].args[8] as { v: number }).v, 27);
});

test("sanctions list: no grant and no top-up for a listed owner; revoking still works", async () => {
  let listed = "", down = false;
  const h = setup({ sanctioned: async (a) => { if (down) throw new Error("rpc"); return a === listed; } });
  const grant = () => h.post("/spend/grant", { owner: h.owner, params: params(h.agent), nonce: randomNonce(), deadline: "1900000000", signature: SIG });
  const code = async (r: Response | Promise<Response>) => `${(await r).status} ${((await (await r).json()) as { code: string }).code}`;
  listed = h.owner;
  assert.equal(await code(grant()), "403 wallet_sanctioned");
  assert.equal(await code(h.post("/spend/topup", topUpBody())), "403 wallet_sanctioned");
  down = true;
  assert.equal(await code(h.post("/spend/topup", topUpBody())), "503 sanctions_unavailable");
  assert.equal(h.sent.length, 0);
  assert.equal((await h.post("/spend/revoke", { grantId: "1", signer: h.owner, nonce: randomNonce(), deadline: "1900000000", signature: SIG })).status, 200);
  down = false;
  listed = "";
  assert.equal((await h.post("/spend/topup", topUpBody())).status, 200);
});

// ── Circle Gateway ──────────────────────────────────────────────────────

const NET = NETWORKS["base-sepolia"];
const depositBody = (over: Record<string, unknown> = {}) => ({ grantId: "1", value: "500000", validBefore: "1900000000", nonce: randomNonce(), signature: SIG, ...over });
/** The bytes Circle would sign for a withdrawal (the layout is checked against a real one in packages/shared). */
function attestationFor(from: Address, to: Address, value: bigint): Hex {
  const s = gatewayWithdrawalSpec(NET, from, value, randomNonce());
  const spec = { ...s, destinationRecipient: gatewayWithdrawalSpec(NET, to, value, s.salt).destinationRecipient };
  const n = (v: number | bigint, size: number) => v.toString(16).padStart(size * 2, "0");
  const h = (v: Hex) => v.slice(2);
  return `0xff6fb334${n(99n, 32)}${n(340, 4)}ca85def7${n(spec.version, 4)}${n(spec.sourceDomain, 4)}${n(spec.destinationDomain, 4)}${h(spec.sourceContract)}${h(spec.destinationContract)}${h(spec.sourceToken)}${h(spec.destinationToken)}${h(spec.sourceDepositor)}${h(spec.destinationRecipient)}${h(spec.sourceSigner)}${h(spec.destinationCaller)}${n(value, 32)}${h(spec.salt)}${n(0, 4)}`;
}

test("/spend/gateway: not there unless it's configured", async () => {
  const { post } = setup();
  assert.equal((await post("/spend/gateway/deposit", depositBody())).status, 404);
  assert.equal((await post("/spend/gateway/withdraw", {})).status, 404);
  const off = setup({ gateway: NET, deposits: false }); // turned off by the operator: no new money, but what's there can come back
  assert.equal((await off.post("/spend/gateway/deposit", depositBody())).status, 404);
  assert.equal((await off.post("/spend/gateway/withdraw", { grantId: "1", attestation: attestationFor(off.agent, off.agent, 5n), signature: "0x11" })).status, 200);
});

test("/spend/gateway/deposit: the grant's agent moves its own USDC into its own balance at Circle's contract, within the limits", async () => {
  const s = setup({ gateway: NET });
  const res = await s.post("/spend/gateway/deposit", depositBody());
  assert.equal(res.status, 200);
  assert.equal(s.sent[0]!.functionName, "depositWithAuthorization");
  assert.deepEqual(s.sent[0]!.args.slice(0, 3), [USDC.address, getAddress(s.agent), 500_000n]);
  assert.deepEqual(s.transfers[0], { from: getAddress(s.agent), to: getAddress(NET.gateway!.wallet), amount: 500_000n });

  assert.equal((await s.post("/spend/gateway/deposit", depositBody({ value: "249999" }))).status, 400);
  assert.equal((await s.post("/spend/gateway/deposit", depositBody({ value: "1000001" }))).status, 400);
  assert.equal((await s.post("/spend/gateway/deposit", depositBody({ validBefore: "1" }))).status, 400);
  assert.equal((await s.post("/spend/gateway/deposit", depositBody({ grantId: "9" }))).status, 404);
  // The same nonce twice at once is one transaction; three an hour at most
  const twice = depositBody();
  assert.deepEqual((await Promise.all([s.post("/spend/gateway/deposit", twice), s.post("/spend/gateway/deposit", twice)])).map((r) => r.status), [200, 200]);
  assert.equal(s.sent.length, 2);
  assert.equal((await s.post("/spend/gateway/deposit", depositBody())).status, 200);
  assert.equal((await s.post("/spend/gateway/deposit", depositBody())).status, 429);

  s.grants.set(1n, { ...s.grants.get(1n)!, revoked: true });
  assert.equal((await s.post("/spend/gateway/deposit", depositBody())).status, 409);
});

test("/spend/gateway/deposit: a signature that isn't the agent's is refused before anything is sent; a listed address too", async () => {
  const key = privateKeyToAccount(generatePrivateKey());
  const s = setup({ gateway: NET, validSig: () => false });
  s.grants.set(1n, { owner: s.owner, agent: key.address, token: USDC.address, revoked: false });
  const b = depositBody();
  assert.equal((await s.post("/spend/gateway/deposit", b)).status, 401);
  const td = gatewayDepositTypedData(NET, { from: key.address, value: 500_000n, validBefore: 1_900_000_000n, nonce: b.nonce });
  assert.equal((await s.post("/spend/gateway/deposit", { ...b, signature: await key.signTypedData(td) })).status, 200);
  const listed = setup({ gateway: NET, sanctioned: async () => true });
  assert.equal((await listed.post("/spend/gateway/deposit", depositBody())).status, 403);
  assert.equal(listed.sent.length, 0);
});

test("/spend/gateway/withdraw: only the agent's own balance into its own wallet; also for a revoked grant", async () => {
  const s = setup({ gateway: NET });
  s.grants.set(1n, { ...s.grants.get(1n)!, revoked: true });
  const attestation = attestationFor(s.agent, s.agent, 400_000n);
  assert.ok(parseGatewayAttestation(attestation)); // the test's own encoding is right
  assert.match(gatewaySpecHash(parseGatewayAttestation(attestation)!.spec), /^0x/);
  assert.equal((await s.post("/spend/gateway/withdraw", { grantId: "1", attestation, signature: "0x11" })).status, 200);
  assert.equal(s.sent[0]!.functionName, "gatewayMint");
  assert.deepEqual(s.transfers[0], { from: "0x0000000000000000000000000000000000000000", to: getAddress(s.agent), amount: 400_000n });
  assert.equal((await s.post("/spend/gateway/withdraw", { grantId: "1", attestation: attestationFor(s.agent, addr(), 400_000n), signature: "0x11" })).status, 400);
  assert.equal((await s.post("/spend/gateway/withdraw", { grantId: "1", attestation: attestationFor(addr(), s.agent, 400_000n), signature: "0x11" })).status, 400);
  assert.equal((await s.post("/spend/gateway/withdraw", { grantId: "1", attestation: "0x1234", signature: "0x11" })).status, 400);
  assert.equal(s.sent.length, 1);
});

test("/spend/gateway: a receipt that can't be read in time is 202 with the hash, not a failure", async () => {
  const s = setup({ gateway: NET, confirm: () => "pending" });
  const res = await s.post("/spend/gateway/deposit", depositBody());
  assert.equal(res.status, 202);
  assert.match(((await res.json()) as { txHash: string }).txHash, /^0x/);
});

test("/internal/gateway/withdraw: a seller's own balance to its own wallet, only with the shared key", async () => {
  const key = "k".repeat(40);
  const s = setup({ gateway: NET, internalKey: key });
  const seller = addr();
  const call = (body: unknown, auth = `Bearer ${key}`) =>
    s.app.request("/internal/gateway/withdraw", { method: "POST", headers: { "content-type": "application/json", authorization: auth }, body: JSON.stringify(body) });
  const body = (from = seller, to = seller) => ({ owner: seller, attestation: attestationFor(from, to, 400_000n), signature: "0x11" });
  assert.equal((await call(body(), "Bearer nope")).status, 401);
  assert.equal((await call(body(addr()))).status, 400); // another address's balance
  assert.equal((await call(body(seller, addr()))).status, 400); // to another wallet
  assert.equal(s.sent.length, 0);
  assert.equal((await call(body())).status, 200);
  assert.equal(s.sent[0]!.functionName, "gatewayMint");
  assert.deepEqual(s.transfers[0], { from: "0x0000000000000000000000000000000000000000", to: getAddress(seller), amount: 400_000n });
  for (let i = 0; i < 5; i++) assert.equal((await call(body())).status, 200);
  assert.equal((await call(body())).status, 429); // six an hour per seller
  // Without the key set on the server it doesn't exist
  assert.equal((await setup({ gateway: NET }).post("/internal/gateway/withdraw", body())).status, 404);
});

test("the receipt of a transaction that took the nonce of ours says nothing about ours: no revoke, transfer or grant is reported as done", async () => {
  const from = privateKeyToAccount(generatePrivateKey()).address, to = privateKeyToAccount(generatePrivateKey()).address;
  const controller = getAddress(`0x${"c0".repeat(20)}`);
  // The other one moved the same amount between the same two, and created a grant
  const data = encodeAbiParameters(
    [{ type: "address" }, { type: "address" }, { type: "uint96" }, { type: "uint32" }, { type: "uint96" }, { type: "uint40" }, { type: "bool" }],
    [to, USDC.address, 0n, 0, 1n, 1, false],
  );
  const topics = encodeEventTopics({ abi: spendControllerAbi, eventName: "GrantCreated", args: { grantId: 7n, parentId: 0n, owner: from } }) as Hex[];
  const { client, transport } = replacedNode(baseChain, { transfer: { token: USDC.address, from, to, value: 5n }, logs: [{ address: controller, topics, data }] });
  const wallet = createWalletClient({ account: privateKeyToAccount(generatePrivateKey()), chain: baseChain, transport });
  const relay = viemRelayChain(client as never, wallet as never), spend = viemSpendChain(client as never, wallet as never, controller);
  assert.deepEqual([await relay.confirmSuccess(MINED), await relay.confirmTransfer(MINED, from, to, 5n), await spend.confirmGrantCreated(MINED)], [true, true, 7n]);
  await assert.rejects(relay.confirmSuccess(REPLACED), /Timed out/);
  await assert.rejects(relay.confirmTransfer(REPLACED, from, to, 5n), /Timed out/);
  await assert.rejects(spend.confirmGrantCreated(REPLACED), /Timed out/);
});

// ── The security engine (apps/mcp/src/guard.ts) ──────────────────────────

test("/internal/rescue: only the MCP service may ask, at most 50 signed steps, and what isn't one refuses the whole request", async () => {
  const KEY = "k".repeat(40);
  const got: unknown[][] = [];
  let fail = false;
  const { app, agent, owner } = setup({ internalKey: KEY, sendRescue: async (calls) => { if (fail) throw new Error("exceeds the balance of the account"); got.push(calls); return `0x${"ab".repeat(32)}`; } });
  const revoke = { kind: "revoke", grantId: "1", signer: agent, nonce: randomNonce(), deadline: "1900000000", signature: SIG };
  const refund = { kind: "refund", from: agent, to: owner, value: "5000", validBefore: "1900000000", nonce: randomNonce(), signature: SIG };
  const post = async (calls: unknown, key: string | null = KEY) => {
    const r = await app.request("/internal/rescue", { method: "POST", headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify({ calls }) });
    return { status: r.status, body: (await r.json()) as { txHash?: string } };
  };
  for (const key of [null, "", "k", `${KEY}x`]) assert.equal((await post([revoke], key)).status, 401);
  for (const calls of [undefined, [], {}, [revoke, null], [{ ...revoke, signature: "x" }], [{ ...revoke, nonce: "0x1" }], [{ ...revoke, grantId: "-1" }], [{ ...refund, to: "0x1" }], [{ ...refund, value: "1.5" }], [{ ...refund, kind: "mint" }], Array(51).fill(revoke)])
    assert.equal((await post(calls)).status, 400, JSON.stringify(calls)?.slice(0, 80));
  assert.equal(got.length, 0);
  assert.equal((await post([revoke, refund])).body.txHash, `0x${"ab".repeat(32)}`);
  assert.deepEqual(got[0], [
    { ...revoke, grantId: 1n, deadline: 1900000000n, signer: getAddress(agent) },
    { ...refund, value: 5000n, validBefore: 1900000000n, from: getAddress(agent), to: getAddress(owner) },
  ]);
  const plain = { kind: "plain", signer: agent, number: 2, signature: SIG };
  for (const x of [{ ...plain, number: -1 }, { ...plain, number: "2" }, { ...plain, signature: "0x12" }, { ...plain, signer: "0x1" }]) assert.equal((await post([x])).status, 400, JSON.stringify(x));
  assert.equal((await post([plain, revoke])).status, 200);
  assert.deepEqual(got[1]![0], { ...plain, signer: getAddress(agent) });
  for (let i = 0; i < 60; i++) assert.equal((await post(Array(50).fill(revoke))).status, 200); // thousands of accounts, no limit in the way
  fail = true;
  assert.equal((await post([revoke])).status, 502); // the caller makes smaller parts of it (rescue.ts)
});

test("a rescue the network drops is sent again under its own number, at twice the price, until it is in a block; what comes after doesn't wait", async () => {
  const calls = [{ kind: "revoke" as const, grantId: 1n, signer: addr(), nonce: randomNonce(), deadline: 1n, signature: SIG }], from = addr();
  let counter = 7, mined = 7, resets = 0;
  const sent: { nonce: number; maxFeePerGas: bigint; gas: bigint }[] = [], lost = new Set([0, 1]);
  const account = { address: from, nonceManager: { consume: async () => counter++, reset: () => void (resets++, (counter = mined)) } };
  const pub = { estimateFeesPerGas: async () => ({ maxFeePerGas: 10n, maxPriorityFeePerGas: 1n }), getTransactionCount: async () => mined };
  const wallet = { account, chain: { id: 8453, contracts: { multicall3: { address: addr() } } }, writeContract: async (tx: (typeof sent)[number]) => {
    sent.push(tx);
    const taken = sent.length - 1;
    if (!lost.has(taken) && tx.nonce === mined) mined = counter; // and those waiting behind it
    return `0x${taken.toString(16).padStart(64, "0")}` as Hex;
  } };
  const spend = viemSpendChain(pub as never, wallet as never, addr(), { rescueLook: 20 });
  await Promise.all([spend.sendRescue!(calls), spend.sendRescue!(calls)]);
  for (const end = Date.now() + 3_000; mined === 7 && Date.now() < end; ) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(sent.map((s) => [s.nonce, s.maxFeePerGas]), [[7, 10n], [8, 10n], [7, 20n]]);
  assert.deepEqual([mined, resets], [9, 0]);
  assert.equal(sent[0]!.gas, 160_000n);
});

test("an ordinary transaction lost just before a rescue doesn't hold it up: an empty one takes its number, once, and at twice the price if that isn't enough", async () => {
  const calls = [{ kind: "revoke" as const, grantId: 1n, signer: addr(), nonce: randomNonce(), deadline: 1n, signature: SIG }], from = addr();
  let counter = 8, mined = 7; // number 7 was lost
  const sent = new Set<number>(), empty: { to: Address; value: bigint; nonce: number; maxFeePerGas: bigint }[] = [];
  const account = { address: from, nonceManager: { consume: async () => counter++, reset: () => {} } };
  const pub = { estimateFeesPerGas: async () => ({ maxFeePerGas: 10n, maxPriorityFeePerGas: 1n }), getTransactionCount: async () => mined };
  const wallet = {
    account, chain: { id: 8453, contracts: { multicall3: { address: addr() } } },
    writeContract: async (tx: { nonce: number }) => (sent.add(tx.nonce), "0x1" as Hex),
    sendTransaction: async (tx: (typeof empty)[number]) => {
      empty.push(tx);
      if (empty.length === 1) throw new Error("replacement transaction underpriced");
      mined = tx.nonce + 1;
      while (sent.has(mined)) mined++;
      return "0x2" as Hex;
    },
  };
  const spend = viemSpendChain(pub as never, wallet as never, addr(), { rescueLook: 10 });
  await Promise.all([spend.sendRescue!(calls), spend.sendRescue!(calls)]);
  for (const end = Date.now() + 3_000; mined === 7 && Date.now() < end; ) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(mined, 10);
  assert.deepEqual(empty.map((t) => [t.to, t.value, t.nonce, t.maxFeePerGas]), [[from, 0n, 7, 20n], [from, 0n, 7, 40n]]);
});

test("/internal/rescue doesn't exist without the shared key", async () => {
  const { app } = setup({ sendRescue: async () => "0x" });
  assert.equal((await app.request("/internal/rescue", { method: "POST", headers: { authorization: "Bearer " }, body: "{}" })).status, 404);
});

test("stopped: no new money comes in, and every way out stays open", async () => {
  let stopped = true;
  const { post, sent, owner, agent } = setup({ stopped: () => stopped });
  const grant = { owner, params: params(agent), nonce: randomNonce(), deadline: "1900000000", signature: SIG, permit: { value: "10000000", deadline: "1900000000", nonce: "0", signature: PERMIT_SIG } };
  for (const [path, body] of [["/spend/grant", grant], ["/spend/topup", topUpBody()]] as const) {
    const r = await post(path, body);
    assert.deepEqual([r.status, ((await r.json()) as { code?: string }).code], [503, "paused"], path);
  }
  assert.equal(sent.length, 0);
  assert.equal((await post("/spend/revoke", { grantId: "1", signer: agent, nonce: randomNonce(), deadline: "1900000000", signature: SIG })).status, 200);
  assert.deepEqual(sent.map((c) => c.functionName), ["revokeWithSig"]);
  stopped = false;
  assert.equal((await post("/spend/topup", topUpBody())).status, 200);
});
