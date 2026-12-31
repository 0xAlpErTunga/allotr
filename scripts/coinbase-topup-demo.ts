// Live test of the hybrid model with a Coinbase Spend Permission.
//   1. Sign a Spend Permission for the orchestrator address with a Base Account
//   2. Save it as data/coinbase-permission.json: { "coinbasePermission": { permission, signature, … } } (CoinbaseSpendPermission)
//   3. Terminal 1: npm run facilitator   Terminal 2: npm run server   Terminal 3: npm run budget   Terminal 4: npm run coinbase:demo
//
// The spender is the orchestrator's address; but the orchestrator holds no ETH: spend() goes through the relay, from the orchestrator's own account.

import { readFileSync } from "node:fs";
import { createPublicClient, erc20Abi, formatEther, formatUnits, http, type Address, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { USDC, chain, rpcUrl } from "@allotrxyz/shared";
import { coinbaseRelayTopUpper, type CoinbaseSpendPermission } from "@allotrxyz/delegation/coinbase";
import { createPaidFetch, createSpendingWallet, usdc, USDC_ASSET } from "@allotrxyz/client";

const API = process.env.SERVER_URL ?? "http://localhost:4021";
const BUDGET = process.env.BUDGET_URL ?? "http://localhost:4030";
const orchestrator = privateKeyToAccount(process.env.ORCHESTRATOR_PRIVATE_KEY as Hex);
const anyChain: Chain = chain;
const pub = createPublicClient({ chain: anyChain, transport: http(rpcUrl) });
const fmt = (v: bigint) => `${formatUnits(v, 6)} USDC`;
const usdcOf = (a: Address) => pub.readContract({ address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [a] });
const step = (n: string, t: string) => console.log(`\n── ${n}. ${t} ${"─".repeat(Math.max(0, 54 - t.length))}`);

const { coinbasePermission } = JSON.parse(readFileSync(new URL("../data/coinbase-permission.json", import.meta.url), "utf8")) as {
  coinbasePermission: CoinbaseSpendPermission;
};
const p = coinbasePermission.permission;
const owner = p.account as Address;

step("0", "Permission");
console.log(`  user (Coinbase account): ${owner}`);
console.log(`  spender (orchestrator):  ${p.spender}`);
console.log(`  limit: ${fmt(BigInt(p.allowance))} every ${p.period / 86400} days, ends ${new Date(p.end * 1000).toLocaleString("en")}`);

step("1", "The orchestrator holds no ETH: the budget service (relay) will submit the top-up");
console.log(`  orchestrator: ${formatEther(await pub.getBalance({ address: orchestrator.address }))} ETH (not needed)`);

const spending = createSpendingWallet({
  balanceOf: () => usdcOf(orchestrator.address),
  // On the first top-up the orchestrator's address is upgraded to 7702 through the relay; then a one-time delegation for each spend().
  topUp: coinbaseRelayTopUpper({ url: BUDGET, permission: coinbasePermission, agent: orchestrator, publicClient: pub, rpcUrl }),
  threshold: usdc("0.005"),
  topUpAmount: usdc("0.02"),
  maxTopUp: BigInt(p.allowance),
  onTopUp: ({ amount, txHash }) => console.log(`     ⛽ top-up (from the user's wallet with the Coinbase permission): +${fmt(amount)}  ${txHash.slice(0, 14)}…`),
});
const paidFetch = createPaidFetch({
  signer: orchestrator,
  policy: { assets: [USDC_ASSET], maxPerRequest: usdc("0.02") },
  spendingWallet: spending,
  onEvent: (e) => {
    if (e.type === "paid") console.log(`     💸 paid ${fmt(BigInt(e.entry.amount))} (EIP-3009)  ${e.receipt.transaction.slice(0, 14)}…`);
  },
});

const start = await usdcOf(owner);
for (const [n, path] of [["2", "/api/joke"], ["3", "/api/weather?city=ankara"]] as const) {
  step(n, `GET ${path}`);
  const res = await paidFetch(`${API}${path}`);
  console.log(`     → HTTP ${res.status} ${(await res.text()).slice(0, 70)}`);
}

step("4", "Result");
console.log(`  The user's Coinbase account: ${fmt(start)} → ${fmt(await usdcOf(owner))}`);
console.log(`  The orchestrator's spending wallet: ${fmt(await usdcOf(orchestrator.address))}\n`);
