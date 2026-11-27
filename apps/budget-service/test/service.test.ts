// Bütçe hizmeti: gas'ı biz ödediğimiz için kötüye kullanım kuralları. Gerçek imzalı delegasyonlar, sahte zincir.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createDelegation, ScopeType, signDelegation } from "@metamask/smart-accounts-kit";
import { decodeDelegations, encodeDelegations } from "@metamask/smart-accounts-kit/utils";
import { decodeAbiParameters, encodeFunctionData, getAddress, type Address, type Hex } from "viem";
import { SPEND_PERMISSION_MANAGER, spendPermissionManagerAbi } from "@allotr/delegation/coinbase-abi";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { USDC, chain as baseChain } from "@allotr/shared";
import { DELEGATION_MANAGER, STATELESS_7702_IMPL, environment, createPaymentLeaf, type Chain7710 } from "@allotr/delegation";
import { createBudgetService, type Eip3009Auth, type RelayChain } from "../src/service.ts";

const relayer = privateKeyToAccount(generatePrivateKey());

async function setup(over: { maxTopUp?: bigint; maxPerHour?: number; sim?: RelayChain["simulateRedeem"]; health?: () => object } = {}) {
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
    chainId: baseChain.id, usdc: USDC.address, health: over.health,
  });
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

test("/health canlıdır ve isteğe bağlı gas durumunu ekler", async () => {
  const plain = await (await (await setup()).app.request("/health")).json();
  assert.deepEqual(plain, { ok: true });
  const { app } = await setup({ health: () => ({ gas: { low: true, balance: "0.0001" } }) });
  const res = await app.request("/health");
  assert.equal(res.status, 200); // düşük gas canlılık hatası değil
  assert.deepEqual(await res.json(), { ok: true, gas: { low: true, balance: "0.0001" } });
});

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

// ── Coinbase için gas'sız akış ─────────────────────────────────────────────

test("/upgrade: sadece MetaMask akıllı cüzdan koduna ve doğru zincirde yükseltme kabul edilir", async () => {
  const { post, sent } = await setup();
  const agent = privateKeyToAccount(generatePrivateKey());
  const good = await agent.signAuthorization({ chainId: baseChain.id, address: STATELESS_7702_IMPL, nonce: 0 });
  const body = (a: typeof good) => ({ authorization: { address: a.address, chainId: a.chainId, nonce: a.nonce, r: a.r, s: a.s, yParity: a.yParity } });

  const ok = await post("/upgrade", body(good));
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as { account: string }).account, agent.address); // imzalayan doğru çözüldü

  const evil = await agent.signAuthorization({ chainId: baseChain.id, address: relayer.address, nonce: 0 });
  assert.equal((await post("/upgrade", body(evil))).status, 400); // başka bir koda yükseltme yok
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

test("/coinbase/redeem: agent'ın kendi izniyle spend çağrısı agent'ın hesabından gönderilir", async () => {
  const { post, sent } = await setup();
  const { body } = await coinbaseRequest();
  const res = await post("/coinbase/redeem", body);
  assert.equal(res.status, 200);
  const exec = sent.find((s) => s.kind === "redeem")!.executions![0];
  assert.equal(getAddress(`0x${exec.slice(2, 42)}`), getAddress(SPEND_PERMISSION_MANAGER)); // hedef Coinbase kontratı
  assert.ok(exec.toLowerCase().endsWith(body.data.slice(2).toLowerCase())); // çağrı birebir aynı
});

test("/coinbase/redeem: kötüye kullanım denemeleri reddedilir, hiçbir işlem gönderilmez", async () => {
  const { post, sent } = await setup({ maxTopUp: 30_000n });
  const stranger = privateKeyToAccount(generatePrivateKey()).address;
  const cases = await Promise.all([
    coinbaseRequest({ spender: stranger }), // başkasının izni
    coinbaseRequest({ token: "0x0000000000000000000000000000000000000001" }), // USDC değil
    coinbaseRequest({ value: 40_000n }), // tutar sınırı
    coinbaseRequest({ delegateTo: stranger }), // başka relay'e verilmiş
    coinbaseRequest({ target: USDC.address }), // Coinbase kontratı dışında bir hedef
  ]);
  for (const { body } of cases) assert.equal((await post("/coinbase/redeem", body)).status, 400);
  assert.equal(sent.length, 0);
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
