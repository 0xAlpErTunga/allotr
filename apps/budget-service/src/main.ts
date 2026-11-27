// Allotr bütçe hizmeti (isteğe bağlı): doldurma ve iade relay'i.
//   npm run budget        (varsayılan port 4030)
// Facilitator'dan AYRI bir relayer cüzdanı kullanır (BUDGET_RELAYER_PRIVATE_KEY).

import { serve } from "@hono/node-server";
import { createPublicClient, createWalletClient, formatEther, parseUnits, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { USDC, chain, rpcTransport } from "@allotr/shared";
import { createBudgetService } from "./service.ts";
import { viemRelayChain, viemSpendChain } from "./viem-chain.ts";
import { SPEND_CONTROLLER } from "@allotr/spend-controller";

const pk = process.env.BUDGET_RELAYER_PRIVATE_KEY as Hex | undefined;
if (!pk) {
  console.error("BUDGET_RELAYER_PRIVATE_KEY yok. Önce `npm run wallets` çalıştır.");
  process.exit(1);
}
const account = privateKeyToAccount(pk);
const anyChain: Chain = chain;
const pub = createPublicClient({ chain: anyChain, transport: rpcTransport() });
const wallet = createWalletClient({ account, chain: anyChain, transport: rpcTransport() });

const app = createBudgetService({
  relayer: account.address,
  chain: viemRelayChain(pub, wallet),
  maxTopUp: parseUnits(process.env.BUDGET_MAX_TOPUP ?? "10", 6), // MCP'nin tek doldurma sınırıyla (MCP_MAX_TOPUP) aynı; para güvenliği zincirdeki günlük limitte
  maxPerHour: Number(process.env.BUDGET_MAX_PER_HOUR ?? 30),
  chainId: chain.id,
  usdc: USDC.address,
  spend: { chain: viemSpendChain(pub, wallet, SPEND_CONTROLLER), controller: SPEND_CONTROLLER, maxGrantsPerHour: Number(process.env.BUDGET_MAX_GRANTS_PER_HOUR ?? 100) },
  corsOrigins: (process.env.BUDGET_CORS_ORIGINS ?? "http://localhost:5173").split(","),
  log: (m) => console.log(`  [bütçe] ${m}`),
});

const port = Number(process.env.BUDGET_PORT ?? 4030);
const eth = await pub.getBalance({ address: account.address });
serve({ fetch: app.fetch, port, ...(process.env.BUDGET_HOST ? { hostname: process.env.BUDGET_HOST } : {}) }, () => {
  console.log(`\nAllotr bütçe hizmeti (isteğe bağlı) → http://localhost:${port}`);
  console.log(`  relayer: ${account.address}  (gas bakiyesi: ${formatEther(eth)} ETH)`);
  console.log(`  SpendController: ${SPEND_CONTROLLER}  (/spend/*)\n`);
});
