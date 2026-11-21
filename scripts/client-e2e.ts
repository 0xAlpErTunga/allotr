// 5. adım canlı deneme: bizim istemci kütüphanemiz, harcama politikasıyla, gerçek ağda.
//   Terminal 1: npm run facilitator   Terminal 2: npm run server   Terminal 3: npm run client:e2e
//
// Politika: istek başına en fazla 0.015 USDC, toplam bütçe 0.025 USDC, imzalar 20 sn geçerli.

import { createPublicClient, formatUnits, http, type Address, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { USDC, chain, rpcUrl, publicClient, erc20Abi } from "@40two/shared";
import {
  createPaidFetch, usdc, BASE_SEPOLIA_USDC, viemAuthorizationChecker, BudgetExceededError, PolicyRejectedError,
} from "@40two/x402-client";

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
    if (e.type === "paid") console.log(`     💸 ödendi ${fmt(BigInt(e.entry.amount))} USDC, tx ${e.receipt.transaction.slice(0, 14)}…`);
    if (e.type === "unpaid") console.log(`     ⏸  ödeme yapılmadı (HTTP ${e.status}); ${fmt(BigInt(e.entry.amount))} USDC çekin süresi dolana kadar ayrılmış`);
  },
});

async function attempt(label: string, path: string) {
  process.stdout.write(`\n  ${label}\n`);
  try {
    const res = await paidFetch(`${API}${path}`);
    console.log(`     → HTTP ${res.status} ${(await res.text()).slice(0, 90)}`);
  } catch (e) {
    if (e instanceof BudgetExceededError) console.log(`     ⛔ bütçe: ${e.message}`);
    else if (e instanceof PolicyRejectedError) console.log(`     ⛔ politika: ${e.rejections.map((r) => r.reason).join("; ")}`);
    else throw e;
  }
  const remaining = await paidFetch.ledger.remaining();
  console.log(`     kalan bütçe: ${fmt(remaining ?? 0n)} USDC`);
}

const start = await usdcOf(agent.address);
console.log(`\n40two istemcisi → ${API}`);
console.log(`politika: istek başına ≤ 0.015, toplam ≤ 0.025 USDC, imza geçerliliği 20 sn`);

await attempt("1. GET /api/joke (0.001)", "/api/joke");
await attempt("2. GET /api/weather?city=izmir (0.01)", "/api/weather?city=izmir");
await attempt("3. GET /api/report (0.02 → istek başına sınırı aşar)", "/api/report");
await attempt("4. GET /api/weather?city=paris (0.01 → sunucu 404 döner)", "/api/weather?city=paris");
await attempt("5. GET /api/weather?city=istanbul (0.01 → paris'in ayrılmış tutarı yüzünden bütçe yetmez)", "/api/weather?city=istanbul");

console.log("\n  6. paris çekinin süresinin dolması bekleniyor (~21 sn)...");
await new Promise((r) => setTimeout(r, 21_000));
const rec = await paidFetch.reconcile();
console.log(`     reconcile: ${rec.released.length} geri verildi, ${rec.spent.length} gizlice harcanmış, ${rec.stillPending.length} beklemede`);
console.log(`     kalan bütçe: ${fmt((await paidFetch.ledger.remaining()) ?? 0n)} USDC`);

await attempt("7. GET /api/weather?city=istanbul (0.01 → şimdi yetmeli)", "/api/weather?city=istanbul");

console.log("\n  Defter:");
for (const e of await paidFetch.ledger.entries())
  console.log(`     ${e.status.padEnd(8)} ${fmt(BigInt(e.amount)).padEnd(6)} ${new URL(e.url).pathname}${new URL(e.url).search}  ${e.txHash ? e.txHash.slice(0, 14) + "…" : e.note ?? ""}`);

const end = await usdcOf(agent.address);
console.log(`\n  Zincirde agent: ${fmt(start)} → ${fmt(end)}  (−${fmt(start - end)}; beklenen 0.021)\n`);
