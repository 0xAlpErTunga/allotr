// Karma model canlı deneme: harcama cüzdanı + delegasyonla doldurma (relay) + EIP-3009 ödemeler + iade.
//   Terminal 1: npm run facilitator   Terminal 2: npm run server   Terminal 3: npm run budget
//   Terminal 4: npm run topup:demo     (önce npm run delegation:demo ile kullanıcının izni oluşturulmuş olmalı)

import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, erc20Abi, formatEther, formatUnits, http, parseEther, type Address, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { encodeDelegations } from "@metamask/smart-accounts-kit/utils";
import { USDC, chain, rpcUrl, usdcDomain, authorizationTypes, randomNonce } from "@40two/shared";
import { redelegate, relayTopUpper, type Chain7710 } from "@40two/delegation";
import { createPaidFetch, createSpendingWallet, usdc, BASE_SEPOLIA_USDC, TopUpError } from "@40two/x402-client";

const API = process.env.SERVER_URL ?? "http://localhost:4021";
const BUDGET = process.env.BUDGET_URL ?? "http://localhost:4030";
const env = (k: string) => process.env[k] as Hex;
const user = privateKeyToAccount(env("USER_PRIVATE_KEY"));
const orchestrator = privateKeyToAccount(env("ORCHESTRATOR_PRIVATE_KEY"));
const subagentKey = env("SUBAGENT_PRIVATE_KEY");
const subagent = privateKeyToAccount(subagentKey);
const facilitator = privateKeyToAccount(env("FACILITATOR_PRIVATE_KEY"));
const budgetRelayer = privateKeyToAccount(env("BUDGET_RELAYER_PRIVATE_KEY"));

const anyChain: Chain = chain;
const pub = createPublicClient({ chain: anyChain, transport: http(rpcUrl) });
const fmt = (v: bigint) => `${formatUnits(v, 6)} USDC`;
const usdcOf = (a: Address) => pub.readContract({ address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [a] });
const step = (n: string, t: string) => console.log(`\n── ${n}. ${t} ${"─".repeat(Math.max(0, 54 - t.length))}`);

// ───────────────────────────────────────────────────────────────────────────
step("0", "Bütçe relayer'ına gas parası (bizim test cüzdanlarımız arasında)");
const relayerEth = await pub.getBalance({ address: budgetRelayer.address });
if (relayerEth < parseEther("0.00002")) {
  const fw = createWalletClient({ account: facilitator, chain: anyChain, transport: http(rpcUrl) });
  const hash = await fw.sendTransaction({ to: budgetRelayer.address, value: parseEther("0.00003") });
  await pub.waitForTransactionReceipt({ hash });
  console.log(`  facilitator → bütçe relayer'ı 0.00003 ETH: ${hash}`);
}
console.log(`  bütçe relayer'ı: ${formatEther(await pub.getBalance({ address: budgetRelayer.address }))} ETH`);

// ───────────────────────────────────────────────────────────────────────────
step("1", "Orkestratör alt agent'a günlük 0.03 USDC izin verir");
const { userGrant } = JSON.parse(readFileSync(new URL("../data/delegations.json", import.meta.url), "utf8")) as { userGrant: Chain7710 };
const now = Math.floor(Date.now() / 1000);
const subChain = await redelegate({
  chain: userGrant, delegatePrivateKey: env("ORCHESTRATOR_PRIVATE_KEY"), delegateAddress: orchestrator.address, to: subagent.address,
  limit: { periodAmount: 30_000n, periodDuration: 86400, expiresAt: now + 86400 },
});
console.log("  (kullanıcının orkestratöre verdiği günlük 0.05'in bir kısmı A1'de harcanmıştı; iki sınır da zincirde ayrı ayrı uygulanır)");

// ───────────────────────────────────────────────────────────────────────────
step("2", "Harcama cüzdanı: alt agent'ın kendi adresi, relay ile doldurulur");
const topUp = relayTopUpper({ url: BUDGET, chain: subChain, agentPrivateKey: subagentKey, agentAddress: subagent.address });
const spending = createSpendingWallet({
  balanceOf: () => usdcOf(subagent.address),
  topUp,
  threshold: usdc("0.005"),
  topUpAmount: usdc("0.015"),
  maxTopUp: usdc("0.03"),
  onTopUp: ({ amount, txHash, balanceBefore }) =>
    console.log(`     ⛽ doldurma: ${fmt(balanceBefore)} → +${fmt(amount)} (delegasyonla kullanıcının cüzdanından)  ${txHash.slice(0, 14)}…`),
});
const paidFetch = createPaidFetch({
  signer: subagent, // ödemeler alt agent'ın KENDİ adresinden, EIP-3009 ile
  policy: { assets: [BASE_SEPOLIA_USDC], maxPerRequest: usdc("0.02") },
  spendingWallet: spending,
  onEvent: (e) => {
    if (e.type === "paid") console.log(`     💸 ödendi ${fmt(BigInt(e.entry.amount))} (EIP-3009)  ${e.receipt.transaction.slice(0, 14)}…`);
  },
});
console.log(`  alt agent ${subagent.address}: ${fmt(await usdcOf(subagent.address))}`);

const start = { user: await usdcOf(user.address), agent: await usdcOf(subagent.address) };
for (const [label, path] of [
  ["3", "/api/joke"],
  ["4", "/api/weather?city=izmir"],
  ["5", "/api/quote"],
  ["6", "/api/joke"],
] as const) {
  step(label, `GET ${path}`);
  const res = await paidFetch(`${API}${path}`);
  console.log(`     → HTTP ${res.status} ${(await res.text()).slice(0, 70)}`);
  console.log(`     harcama cüzdanı: ${fmt(await usdcOf(subagent.address))}`);
}

// ───────────────────────────────────────────────────────────────────────────
step("7", "Günlük limit doldu mu? Bir doldurma daha denensin");
try {
  await topUp(usdc("0.015"));
  console.log("  doldurma geçti (limit henüz dolmamış)");
} catch (e) {
  console.log(`  ⛔ ${(e as Error).message}`);
}

// ───────────────────────────────────────────────────────────────────────────
step("8", "Kalan parayı kullanıcıya iade et (relay /refund)");
const left = await usdcOf(subagent.address);
if (left > 0n) {
  const a = { from: subagent.address, to: user.address, value: left, validAfter: 0n, validBefore: BigInt(now + 600), nonce: randomNonce() };
  const signature = await subagent.signTypedData({ domain: usdcDomain, types: authorizationTypes, primaryType: "TransferWithAuthorization", message: a });
  const res = await fetch(`${BUDGET}/refund`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      authorization: { ...a, value: a.value.toString(), validAfter: "0", validBefore: a.validBefore.toString() },
      signature, agentChain: encodeDelegations(subChain),
    }),
  });
  console.log(`  ${res.status === 200 ? "↩  iade edildi" : "✗"} ${JSON.stringify(await res.json())}`);
}

step("9", "Sonuç");
const end = { user: await usdcOf(user.address), agent: await usdcOf(subagent.address) };
console.log(`  Kullanıcı: ${fmt(start.user)} → ${fmt(end.user)}  (toplam harcanan: ${fmt(start.user - end.user)})`);
console.log(`  Alt agent harcama cüzdanı: ${fmt(start.agent)} → ${fmt(end.agent)}`);
console.log(`  Alt agent ve orkestratör hiç ETH tutmadı; doldurma ve iade gas'ını bütçe relayer'ı ödedi.\n`);
void TopUpError;
