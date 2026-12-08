// Budget service: abuse rules, since we pay the gas. Real signed delegations, fake chain.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createDelegation, ScopeType, signDelegation } from "@metamask/smart-accounts-kit";
import { decodeDelegations, encodeDelegations } from "@metamask/smart-accounts-kit/utils";
import { decodeAbiParameters, encodeFunctionData, getAddress, type Address, type Hex } from "viem";
import { SPEND_PERMISSION_MANAGER, spendPermissionManagerAbi } from "@allotrxyz/delegation/coinbase-abi";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { USDC, chain as baseChain } from "@allotrxyz/shared";
import { DELEGATION_MANAGER, STATELESS_7702_IMPL, environment, createPaymentLeaf, type Chain7710 } from "@allotrxyz/delegation";
import { createBudgetService, type Eip3009Auth, type RelayChain } from "../src/service.ts";

const relayer = privateKeyToAccount(generatePrivateKey());

async function setup(over: { maxTopUp?: bigint; maxPerHour?: number; sim?: RelayChain["simulateRedeem"]; health?: () => object; legacy?: boolean } = {}) {
  const userKey = generatePrivateKey();
  const user = privateKeyToAccount(userKey);
  const agentKey = generatePrivateKey();
  const agent = privateKeyToAccount(agentKey);
  const root = createDelegation({
    environment, from: user.address, to: agent.address,
    scope: { type: ScopeType.Erc20PeriodTransfer as const, tokenAddress: USDC.address, periodAmount: 100_000n, periodDuration: 86400, startDate: 1 },
  });
  const chain: Chain7710 = [{ ...root, signature: await signDelegation({ privateKey: userKey, delegation: root, delegationManager: DELEGATION_MANAGER, chainId: baseChain.id }) }];

  const sent: { kind: string; executions?: Hex[]; auth?: Eip3009Auth }[] = [];
  const fake: RelayChain = {
    simulateRedeem: over.sim ?? (async () => ({ ok: true })),
    sendRedeem: async (_c, _m, x) => { sent.push({ kind: "redeem", executions: x }); return `0x${"aa".repeat(32)}`; },
    simulateRefund: async () => ({ ok: true }),
    sendRefund: async (auth) => { sent.push({ kind: "refund", auth }); return `0x${"bb".repeat(32)}`; },
    confirmTransfer: async () => true,
    sendUpgrade: async () => { sent.push({ kind: "upgrade" }); return { txHash: `0x${"cc".repeat(32)}`, ok: true }; },
    confirmSuccess: async () => true,
  };
  const app = createBudgetService({
    relayer: relayer.address, chain: fake, maxTopUp: over.maxTopUp ?? 500_000n, maxPerHour: over.maxPerHour ?? 30,
    chainId: baseChain.id, usdc: USDC.address, health: over.health, legacy: over.legacy === false ? undefined : await import("../src/legacy.ts"),
  });
  const leafTo = async (to: Address, amount: bigint, payTo: Address = agent.address) =>
    createPaymentLeaf({ chain, agentPrivateKey: agentKey, agentAddress: agent.address, facilitator: to, asset: USDC.address, payTo, amount, validForSeconds: 120 });
  const post = (path: string, body: unknown) =>
    app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { app, user, agent, chain, sent, leafTo, post };
}

// Extract the transfer recipient and amount from the submitted ERC-7579 execution: target(20) ‖ value(32) ‖ calldata.
function decodeTransfer(exec: Hex) {
  const calldata = `0x${exec.slice(2 + 40 + 64)}` as Hex;
  const [to, amount] = decodeAbiParameters([{ type: "address" }, { type: "uint256" }], `0x${calldata.slice(10)}`);
  return { target: getAddress(`0x${exec.slice(2, 42)}`), to: getAddress(to), amount };
}

test("/health is live and adds the optional gas status", async () => {
  const plain = await (await (await setup()).app.request("/health")).json();
  assert.deepEqual(plain, { ok: true });
  const { app } = await setup({ health: () => ({ gas: { low: true, balance: "0.0001" } }) });
  const res = await app.request("/health");
  assert.equal(res.status, 200); // low gas isn't a liveness failure
  assert.deepEqual(await res.json(), { ok: true, gas: { low: true, balance: "0.0001" } });
});

test("a request body over 64 KB is refused with 413 before any handler reads it", async () => {
  const { app } = await setup();
  const big = JSON.stringify({ pad: "x".repeat(70 * 1024) });
  const res = await app.request("/spend/revoke", { method: "POST", headers: { "content-type": "application/json", "content-length": String(big.length) }, body: big });
  assert.equal(res.status, 413);
});

test("/info returns the relayer address and limits", async () => {
  const { app } = await setup();
  const info = (await (await app.request("/info")).json()) as { relayer: string; maxTopUp: string };
  assert.equal(info.relayer, relayer.address);
  assert.equal(info.maxTopUp, "500000");
});

test("/topup: money goes ONLY to the agent that signed the leaf; the service builds the call", async () => {
  const { post, sent, leafTo, agent, user } = await setup();
  const p = await leafTo(relayer.address, 100_000n);
  const res = await post("/topup", { ...p, amount: "100000" });
  assert.equal(res.status, 200);
  assert.equal(sent.length, 1);
  const t = decodeTransfer(sent[0].executions![0]);
  assert.deepEqual([t.target, t.to, t.amount], [USDC.address, agent.address, 100_000n]);
  assert.equal(getAddress(p.delegator), user.address);
});

test("/topup: a leaf given to another relay is rejected", async () => {
  const { post, sent, leafTo } = await setup();
  const p = await leafTo(privateKeyToAccount(generatePrivateKey()).address, 100_000n);
  assert.equal((await post("/topup", { ...p, amount: "100000" })).status, 400);
  assert.equal(sent.length, 0);
});

test("/topup: rejected if the amount cap is exceeded", async () => {
  const { post, sent, leafTo } = await setup({ maxTopUp: 50_000n });
  const p = await leafTo(relayer.address, 100_000n);
  assert.equal((await post("/topup", { ...p, amount: "100000" })).status, 400);
  assert.equal(sent.length, 0);
});

test("/topup: if the chain rejects it (e.g. daily limit) nothing is sent and the reason is returned", async () => {
  const { post, sent, leafTo } = await setup({ sim: async () => ({ ok: false, message: "ERC20PeriodTransferEnforcer:transfer-amount-exceeded" }) });
  const p = await leafTo(relayer.address, 100_000n);
  const res = await post("/topup", { ...p, amount: "100000" });
  assert.equal(res.status, 422);
  assert.match(((await res.json()) as { error: string }).error, /transfer-amount-exceeded/);
  assert.equal(sent.length, 0);
});

test("/topup: rejected if the delegator field doesn't match the root of the chain", async () => {
  const { post, sent, leafTo } = await setup();
  const p = await leafTo(relayer.address, 100_000n);
  assert.equal((await post("/topup", { ...p, delegator: relayer.address, amount: "100000" })).status, 400);
  assert.equal(sent.length, 0);
});

test("/topup: per-agent rate limit", async () => {
  const { post, leafTo } = await setup({ maxPerHour: 2 });
  for (let i = 0; i < 2; i++) assert.equal((await post("/topup", { ...(await leafTo(relayer.address, 1000n)), amount: "1000" })).status, 200);
  assert.equal((await post("/topup", { ...(await leafTo(relayer.address, 1000n)), amount: "1000" })).status, 429);
});

test("/topup: if the same leaf arrives twice at once, one transaction is sent", async () => {
  const { post, sent, leafTo } = await setup();
  const body = { ...(await leafTo(relayer.address, 1000n)), amount: "1000" };
  const [a, b] = await Promise.all([post("/topup", body), post("/topup", body)]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.equal(sent.length, 1);
});

// ── Gasless flow for Coinbase ──────────────────────────────────────────────

test("/upgrade: only upgrades to the MetaMask smart account code on the right chain are accepted", async () => {
  const { post, sent } = await setup();
  const agent = privateKeyToAccount(generatePrivateKey());
  const good = await agent.signAuthorization({ chainId: baseChain.id, address: STATELESS_7702_IMPL, nonce: 0 });
  const body = (a: typeof good) => ({ authorization: { address: a.address, chainId: a.chainId, nonce: a.nonce, r: a.r, s: a.s, yParity: a.yParity } });

  const ok = await post("/upgrade", body(good));
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as { account: string }).account, agent.address); // signer resolved correctly

  const evil = await agent.signAuthorization({ chainId: baseChain.id, address: relayer.address, nonce: 0 });
  assert.equal((await post("/upgrade", body(evil))).status, 400); // no upgrade to other code
  const wrongChain = await agent.signAuthorization({ chainId: 1, address: STATELESS_7702_IMPL, nonce: 0 });
  assert.equal((await post("/upgrade", body(wrongChain))).status, 400);
  assert.equal(sent.filter((s) => s.kind === "upgrade").length, 1);
});

async function coinbaseRequest(over: { spender?: Address; token?: Address; value?: bigint; delegateTo?: Address; target?: Address } = {}) {
  const agentKey = generatePrivateKey();
  const agent = privateKeyToAccount(agentKey);
  const owner = privateKeyToAccount(generatePrivateKey()).address;
  const perm = {
    account: owner, spender: over.spender ?? agent.address, token: over.token ?? USDC.address, allowance: 50_000n,
    period: 86400, start: 1, end: 2_000_000_000, salt: 7n, extraData: "0x" as Hex,
  };
  const data = encodeFunctionData({ abi: spendPermissionManagerAbi, functionName: "spend", args: [perm, over.value ?? 20_000n] });
  const delegation = createDelegation({
    environment, from: agent.address, to: over.delegateTo ?? relayer.address,
    scope: { type: ScopeType.FunctionCall as const, targets: [SPEND_PERMISSION_MANAGER], selectors: ["0x00000000"], exactCalldata: { calldata: data } },
  });
  const signature = await signDelegation({ privateKey: agentKey, delegation, delegationManager: DELEGATION_MANAGER, chainId: baseChain.id });
  return { agent, owner, body: { permissionContext: encodeDelegations([{ ...delegation, signature }]), to: over.target ?? SPEND_PERMISSION_MANAGER, data } };
}

test("/coinbase/redeem: a spend call with the agent's own permission is sent from the agent's account", async () => {
  const { post, sent } = await setup();
  const { body } = await coinbaseRequest();
  const res = await post("/coinbase/redeem", body);
  assert.equal(res.status, 200);
  const exec = sent.find((s) => s.kind === "redeem")!.executions![0];
  assert.equal(getAddress(`0x${exec.slice(2, 42)}`), getAddress(SPEND_PERMISSION_MANAGER)); // target is the Coinbase contract
  assert.ok(exec.toLowerCase().endsWith(body.data.slice(2).toLowerCase())); // the call is identical
});

test("/coinbase/redeem: abuse attempts are rejected, nothing is sent", async () => {
  const { post, sent } = await setup({ maxTopUp: 30_000n });
  const stranger = privateKeyToAccount(generatePrivateKey()).address;
  const cases = await Promise.all([
    coinbaseRequest({ spender: stranger }), // someone else's permission
    coinbaseRequest({ token: "0x0000000000000000000000000000000000000001" }), // not USDC
    coinbaseRequest({ value: 40_000n }), // amount cap
    coinbaseRequest({ delegateTo: stranger }), // given to another relay
    coinbaseRequest({ target: USDC.address }), // a target other than the Coinbase contract
  ]);
  for (const { body } of cases) assert.equal((await post("/coinbase/redeem", body)).status, 400);
  assert.equal(sent.length, 0);
});

const auth = (from: Address, to: Address) => ({
  from, to, value: "5000", validAfter: "0", validBefore: String(2_000_000_000), nonce: `0x${"11".repeat(32)}`,
});

test("/refund: only an agent → user (root of the chain) refund is sent", async () => {
  const { post, sent, agent, user, chain } = await setup();
  const agentChain = encodeDelegations(chain);
  const ok = await post("/refund", { authorization: auth(agent.address, user.address), signature: `0x${"22".repeat(65)}`, agentChain });
  assert.equal(ok.status, 200);
  assert.equal(sent[0].auth?.to, user.address);

  const stranger = privateKeyToAccount(generatePrivateKey()).address;
  const bad = await post("/refund", { authorization: auth(agent.address, stranger), signature: `0x${"22".repeat(65)}`, agentChain });
  assert.equal(bad.status, 400); // no "refund" to a third party
  assert.equal(sent.length, 1);
  assert.equal(decodeDelegations(agentChain).length, 1);
});

test("legacy endpoints (/topup, /refund, /upgrade, /coinbase/redeem) are off unless enabled", async () => {
  const { post, sent } = await setup({ legacy: false });
  for (const path of ["/topup", "/refund", "/upgrade", "/coinbase/redeem"]) assert.equal((await post(path, {})).status, 404, path);
  assert.equal(sent.length, 0);
});
