// 40two bütçe hizmeti (isteğe bağlı): doldurma ve iade relay'i.
//   npm run budget        (varsayılan port 4030)
// Facilitator'dan AYRI bir relayer cüzdanı kullanır (BUDGET_RELAYER_PRIVATE_KEY).

import { serve } from "@hono/node-server";
import { createPublicClient, createWalletClient, formatEther, http, parseUnits, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { USDC, chain, rpcUrl } from "@40two/shared";
import { createBudgetService } from "./service.ts";
import { viemRelayChain } from "./viem-chain.ts";

const pk = process.env.BUDGET_RELAYER_PRIVATE_KEY as Hex | undefined;
if (!pk) {
  console.error("BUDGET_RELAYER_PRIVATE_KEY yok. Önce `npm run wallets` çalıştır.");
  process.exit(1);
}
const account = privateKeyToAccount(pk);
const anyChain: Chain = chain;
const pub = createPublicClient({ chain: anyChain, transport: http(rpcUrl) });
const wallet = createWalletClient({ account, chain: anyChain, transport: http(rpcUrl) });

const app = createBudgetService({
  relayer: account.address,
  chain: viemRelayChain(pub, wallet),
  maxTopUp: parseUnits(process.env.BUDGET_MAX_TOPUP ?? "0.50", 6),
  maxPerHour: Number(process.env.BUDGET_MAX_PER_HOUR ?? 30),
  chainId: chain.id,
  usdc: USDC.address,
  log: (m) => console.log(`  [bütçe] ${m}`),
});

const port = Number(process.env.BUDGET_PORT ?? 4030);
const eth = await pub.getBalance({ address: account.address });
serve({ fetch: app.fetch, port }, () => {
  console.log(`\n40two bütçe hizmeti (isteğe bağlı) → http://localhost:${port}`);
  console.log(`  relayer: ${account.address}  (gas bakiyesi: ${formatEther(eth)} ETH)\n`);
});
