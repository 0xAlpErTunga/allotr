// Bütçe hizmeti: gas'ı biz ödediğimiz için kötüye kullanım kuralları. Gerçek imzalı delegasyonlar, sahte zincir.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createDelegation, ScopeType, signDelegation } from "@metamask/smart-accounts-kit";
import { decodeDelegations, encodeDelegations } from "@metamask/smart-accounts-kit/utils";
import { decodeAbiParameters, getAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { USDC, chain as baseChain } from "@40two/shared";
import { DELEGATION_MANAGER, environment, createPaymentLeaf, type Chain7710 } from "@40two/delegation";
import { createBudgetService, type Eip3009Auth, type RelayChain } from "../src/service.ts";

const relayer = privateKeyToAccount(generatePrivateKey());

async function setup(over: { maxTopUp?: bigint; maxPerHour?: number; sim?: RelayChain["simulateRedeem"] } = {}) {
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
  };
  const app = createBudgetService({ relayer: relayer.address, chain: fake, maxTopUp: over.maxTopUp ?? 500_000n, maxPerHour: over.maxPerHour ?? 30 });
  const leafTo = async (to: Address, amount: bigint, payTo: Address = agent.address) =>
    createPaymentLeaf({ chain, agentPrivateKey: agentKey, agentAddress: agent.address, facilitator: to, asset: USDC.address, payTo, amount, validForSeconds: 120 });
  const post = (path: string, body: unknown) =>
    app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { app, user, agent, chain, sent, leafTo, post };
}

// Gönderilen ERC-7579 yürütmesinden transfer alıcısını ve tutarını çıkar: target(20) ‖ value(32) ‖ calldata.
function decodeTransfer(exec: Hex) {
  const calldata = `0x${exec.slice(2 + 40 + 64)}` as Hex;
  const [to, amount] = decodeAbiParameters([{ type: "address" }, { type: "uint256" }], `0x${calldata.slice(10)}`);
  return { target: getAddress(`0x${exec.slice(2, 42)}`), to: getAddress(to), amount };
}

test("/info relayer adresini ve sınırları verir", async () => {
  const { app } = await setup();
  const info = (await (await app.request("/info")).json()) as { relayer: string; maxTopUp: string };
  assert.equal(info.relayer, relayer.address);
  assert.equal(info.maxTopUp, "500000");
});

test("/topup: para SADECE yaprağı imzalayan agent'a gider; çağrıyı servis kurar", async () => {
  const { post, sent, leafTo, agent, user } = await setup();
  const p = await leafTo(relayer.address, 100_000n);
  const res = await post("/topup", { ...p, amount: "100000" });
  assert.equal(res.status, 200);
  assert.equal(sent.length, 1);
  const t = decodeTransfer(sent[0].executions![0]);
  assert.deepEqual([t.target, t.to, t.amount], [USDC.address, agent.address, 100_000n]);
  assert.equal(getAddress(p.delegator), user.address);
});

test("/topup: başka bir relay'e verilmiş yaprak reddedilir", async () => {
  const { post, sent, leafTo } = await setup();
  const p = await leafTo(privateKeyToAccount(generatePrivateKey()).address, 100_000n);
  assert.equal((await post("/topup", { ...p, amount: "100000" })).status, 400);
  assert.equal(sent.length, 0);
});

test("/topup: tutar sınırı aşılırsa reddedilir", async () => {
  const { post, sent, leafTo } = await setup({ maxTopUp: 50_000n });
  const p = await leafTo(relayer.address, 100_000n);
  assert.equal((await post("/topup", { ...p, amount: "100000" })).status, 400);
  assert.equal(sent.length, 0);
});

test("/topup: zincir reddederse (ör. günlük limit) işlem gönderilmez, gerekçe döner", async () => {
  const { post, sent, leafTo } = await setup({ sim: async () => ({ ok: false, message: "ERC20PeriodTransferEnforcer:transfer-amount-exceeded" }) });
  const p = await leafTo(relayer.address, 100_000n);
  const res = await post("/topup", { ...p, amount: "100000" });
  assert.equal(res.status, 422);
  assert.match(((await res.json()) as { error: string }).error, /transfer-amount-exceeded/);
  assert.equal(sent.length, 0);
});

test("/topup: delegator alanı zincirin köküyle uyuşmazsa reddedilir", async () => {
  const { post, sent, leafTo } = await setup();
  const p = await leafTo(relayer.address, 100_000n);
  assert.equal((await post("/topup", { ...p, delegator: relayer.address, amount: "100000" })).status, 400);
  assert.equal(sent.length, 0);
});

test("/topup: agent başına hız sınırı", async () => {
  const { post, leafTo } = await setup({ maxPerHour: 2 });
  for (let i = 0; i < 2; i++) assert.equal((await post("/topup", { ...(await leafTo(relayer.address, 1000n)), amount: "1000" })).status, 200);
  assert.equal((await post("/topup", { ...(await leafTo(relayer.address, 1000n)), amount: "1000" })).status, 429);
});

test("/topup: aynı yaprak aynı anda iki kez gelirse tek işlem gönderilir", async () => {
  const { post, sent, leafTo } = await setup();
  const body = { ...(await leafTo(relayer.address, 1000n)), amount: "1000" };
  const [a, b] = await Promise.all([post("/topup", body), post("/topup", body)]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.equal(sent.length, 1);
});

const auth = (from: Address, to: Address) => ({
  from, to, value: "5000", validAfter: "0", validBefore: String(2_000_000_000), nonce: `0x${"11".repeat(32)}`,
});

test("/refund: sadece agent → kullanıcı (zincirin kökü) iadesi gönderilir", async () => {
  const { post, sent, agent, user, chain } = await setup();
  const agentChain = encodeDelegations(chain);
  const ok = await post("/refund", { authorization: auth(agent.address, user.address), signature: `0x${"22".repeat(65)}`, agentChain });
  assert.equal(ok.status, 200);
  assert.equal(sent[0].auth?.to, user.address);

  const stranger = privateKeyToAccount(generatePrivateKey()).address;
  const bad = await post("/refund", { authorization: auth(agent.address, stranger), signature: `0x${"22".repeat(65)}`, agentChain });
  assert.equal(bad.status, 400); // üçüncü kişiye "iade" yok
  assert.equal(sent.length, 1);
  assert.equal(decodeDelegations(agentChain).length, 1);
});
