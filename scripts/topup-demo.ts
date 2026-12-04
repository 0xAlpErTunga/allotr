// Live test of the hybrid model: spending wallet + top-up via delegation (relay) + EIP-3009 payments + refund.
//   Terminal 1: npm run facilitator   Terminal 2: npm run server   Terminal 3: npm run budget
//   Terminal 4: npm run topup:demo     (the user's grant must have been created first with npm run delegation:demo)

import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, erc20Abi, formatEther, formatUnits, http, parseEther, type Address, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { encodeDelegations } from "@metamask/smart-accounts-kit/utils";
import { USDC, chain, rpcUrl, usdcDomain, authorizationTypes, randomNonce } from "@allotrxyz/shared";
import { redelegate, relayTopUpper, type Chain7710 } from "@allotrxyz/delegation";
import { createPaidFetch, createSpendingWallet, usdc, BASE_SEPOLIA_USDC, TopUpError } from "@allotrxyz/client";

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
step("0", "Gas money for the budget relayer (between our own test wallets)");
const relayerEth = await pub.getBalance({ address: budgetRelayer.address });
if (relayerEth < parseEther("0.00002")) {
  const fw = createWalletClient({ account: facilitator, chain: anyChain, transport: http(rpcUrl) });
  const hash = await fw.sendTransaction({ to: budgetRelayer.address, value: parseEther("0.00003") });
  await pub.waitForTransactionReceipt({ hash });
  console.log(`  facilitator → budget relayer 0.00003 ETH: ${hash}`);
}
console.log(`  budget relayer: ${formatEther(await pub.getBalance({ address: budgetRelayer.address }))} ETH`);

// ───────────────────────────────────────────────────────────────────────────
step("1", "The orchestrator gives the sub-agent a daily grant of 0.03 USDC");
const { userGrant } = JSON.parse(readFileSync(new URL("../data/delegations.json", import.meta.url), "utf8")) as { userGrant: Chain7710 };
const now = Math.floor(Date.now() / 1000);
const subChain = await redelegate({
  chain: userGrant, delegatePrivateKey: env("ORCHESTRATOR_PRIVATE_KEY"), delegateAddress: orchestrator.address, to: subagent.address,
  limit: { periodAmount: 30_000n, periodDuration: 86400, expiresAt: now + 86400 },
});
console.log("  (part of the user's daily 0.05 to the orchestrator was spent in A1; both limits are enforced separately on-chain)");

// ───────────────────────────────────────────────────────────────────────────
step("2", "Spending wallet: the sub-agent's own address, topped up by the relay");
const topUp = relayTopUpper({ url: BUDGET, chain: subChain, agentPrivateKey: subagentKey, agentAddress: subagent.address });
const spending = createSpendingWallet({
  balanceOf: () => usdcOf(subagent.address),
  topUp,
  threshold: usdc("0.005"),
  topUpAmount: usdc("0.015"),
  maxTopUp: usdc("0.03"),
  onTopUp: ({ amount, txHash, balanceBefore }) =>
    console.log(`     ⛽ top-up: ${fmt(balanceBefore)} → +${fmt(amount)} (from the user's wallet via delegation)  ${txHash.slice(0, 14)}…`),
});
const paidFetch = createPaidFetch({
  signer: subagent, // payments from the sub-agent's OWN address, with EIP-3009
  policy: { assets: [BASE_SEPOLIA_USDC], maxPerRequest: usdc("0.02") },
  spendingWallet: spending,
  onEvent: (e) => {
    if (e.type === "paid") console.log(`     💸 paid ${fmt(BigInt(e.entry.amount))} (EIP-3009)  ${e.receipt.transaction.slice(0, 14)}…`);
  },
});
console.log(`  sub-agent ${subagent.address}: ${fmt(await usdcOf(subagent.address))}`);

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
  console.log(`     spending wallet: ${fmt(await usdcOf(subagent.address))}`);
}

// ───────────────────────────────────────────────────────────────────────────
step("7", "Is the daily limit used up? Try one more top-up");
try {
  await topUp(usdc("0.015"));
  console.log("  the top-up went through (limit not used up yet)");
} catch (e) {
  console.log(`  ⛔ ${(e as Error).message}`);
}

// ───────────────────────────────────────────────────────────────────────────
step("8", "Refund the remaining money to the user (relay /refund)");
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
  console.log(`  ${res.status === 200 ? "↩  refunded" : "✗"} ${JSON.stringify(await res.json())}`);
}

step("9", "Result");
const end = { user: await usdcOf(user.address), agent: await usdcOf(subagent.address) };
console.log(`  User: ${fmt(start.user)} → ${fmt(end.user)}  (total spent: ${fmt(start.user - end.user)})`);
console.log(`  Sub-agent spending wallet: ${fmt(start.agent)} → ${fmt(end.agent)}`);
console.log(`  The sub-agent and orchestrator held no ETH; the budget relayer paid the gas for top-ups and refunds.\n`);
void TopUpError;
