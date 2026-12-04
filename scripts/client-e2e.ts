// Step 5 live test: our client library, with a spending policy, on the real network.
//   Terminal 1: npm run facilitator   Terminal 2: npm run server   Terminal 3: npm run client:e2e
//
// Policy: at most 0.015 USDC per request, total budget 0.025 USDC, signatures valid for 20 s.

import { createPublicClient, formatUnits, http, type Address, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { USDC, chain, rpcUrl, publicClient, erc20Abi } from "@allotrxyz/shared";
import {
  createPaidFetch, usdc, BASE_SEPOLIA_USDC, viemAuthorizationChecker, BudgetExceededError, PolicyRejectedError,
} from "@allotrxyz/client";

const API = process.env.SERVER_URL ?? `http://localhost:${process.env.SERVER_PORT ?? 4021}`;
const agent = privateKeyToAccount(process.env.AGENT_PRIVATE_KEY as Hex);
const fmt = (v: bigint) => formatUnits(v, USDC.decimals);
const usdcOf = (a: Address) => publicClient.readContract({ address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [a] });
const anyChain: Chain = chain;

const paidFetch = createPaidFetch({
  signer: agent,
  policy: {
    assets: [BASE_SEPOLIA_USDC],
    maxPerRequest: usdc("0.015"),
    budget: { limit: usdc("0.025"), window: "total" },
    maxValiditySeconds: 20,
  },
  isAuthorizationUsed: viemAuthorizationChecker(createPublicClient({ chain: anyChain, transport: http(rpcUrl) })),
  onEvent: (e) => {
    if (e.type === "paid") console.log(`     💸 paid ${fmt(BigInt(e.entry.amount))} USDC, tx ${e.receipt.transaction.slice(0, 14)}…`);
    if (e.type === "unpaid") console.log(`     ⏸  no payment made (HTTP ${e.status}); ${fmt(BigInt(e.entry.amount))} USDC reserved until the check expires`);
  },
});

async function attempt(label: string, path: string) {
  process.stdout.write(`\n  ${label}\n`);
  try {
    const res = await paidFetch(`${API}${path}`);
    console.log(`     → HTTP ${res.status} ${(await res.text()).slice(0, 90)}`);
  } catch (e) {
    if (e instanceof BudgetExceededError) console.log(`     ⛔ budget: ${e.message}`);
    else if (e instanceof PolicyRejectedError) console.log(`     ⛔ politika: ${e.rejections.map((r) => r.reason).join("; ")}`);
    else throw e;
  }
  const remaining = await paidFetch.ledger.remaining();
  console.log(`     remaining budget: ${fmt(remaining ?? 0n)} USDC`);
}

const start = await usdcOf(agent.address);
console.log(`\nAllotr client → ${API}`);
console.log(`policy: ≤ 0.015 per request, ≤ 0.025 USDC total, signatures valid for 20 s`);

await attempt("1. GET /api/joke (0.001)", "/api/joke");
await attempt("2. GET /api/weather?city=izmir (0.01)", "/api/weather?city=izmir");
await attempt("3. GET /api/report (0.02 → exceeds the per-request cap)", "/api/report");
await attempt("4. GET /api/weather?city=paris (0.01 → the server returns 404)", "/api/weather?city=paris");
await attempt("5. GET /api/weather?city=istanbul (0.01 → the budget isn't enough because of paris's reserved amount)", "/api/weather?city=istanbul");

console.log("\n  6. waiting for the paris check to expire (~21 s)...");
await new Promise((r) => setTimeout(r, 21_000));
const rec = await paidFetch.reconcile();
console.log(`     reconcile: ${rec.released.length} released, ${rec.spent.length} secretly spent, ${rec.stillPending.length} pending`);
console.log(`     remaining budget: ${fmt((await paidFetch.ledger.remaining()) ?? 0n)} USDC`);

await attempt("7. GET /api/weather?city=istanbul (0.01 → should be enough now)", "/api/weather?city=istanbul");

console.log("\n  Ledger:");
for (const e of await paidFetch.ledger.entries())
  console.log(`     ${e.status.padEnd(8)} ${fmt(BigInt(e.amount)).padEnd(6)} ${new URL(e.url).pathname}${new URL(e.url).search}  ${e.txHash ? e.txHash.slice(0, 14) + "…" : e.note ?? ""}`);

const end = await usdcOf(agent.address);
console.log(`\n  Agent on-chain: ${fmt(start)} → ${fmt(end)}  (−${fmt(start - end)}; expected 0.021)\n`);
