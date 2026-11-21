// Facilitator servisini başlatır: gerçek zincir bağlantısı + SQLite + HTTP.
//   npm run facilitator        (varsayılan port 4020)

import { mkdirSync } from "node:fs";
import { serve } from "@hono/node-server";
import { createPublicClient, createWalletClient, http, formatEther, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { chain, rpcUrl, NETWORK } from "@40two/shared";
import { createFacilitator, viemChainReader, viemChainWriter } from "@40two/facilitator";
import { SqliteSettlementStore } from "./sqlite-store.ts";
import { createApp } from "./app.ts";

const pk = process.env.FACILITATOR_PRIVATE_KEY as Hex | undefined;
if (!pk) {
  console.error("FACILITATOR_PRIVATE_KEY yok. Önce `npm run wallets` çalıştır.");
  process.exit(1);
}

const account = privateKeyToAccount(pk);
// Zinciri genel `Chain` tipine genişletiyoruz (bkz. packages/facilitator/src/viem-chain.ts).
const anyChain: Chain = chain;
const publicClient = createPublicClient({ chain: anyChain, transport: http(rpcUrl) });
const walletClient = createWalletClient({ account, chain: anyChain, transport: http(rpcUrl) });

const dataDir = new URL("../data/", import.meta.url);
mkdirSync(dataDir, { recursive: true });
const store = new SqliteSettlementStore(new URL("settlements.db", dataDir).pathname);

const facilitator = createFacilitator({
  chain: viemChainReader(publicClient, account.address),
  writer: viemChainWriter(publicClient, walletClient),
  store,
  networks: { [NETWORK]: chain.id },
});

const port = Number(process.env.FACILITATOR_PORT ?? 4020);
const eth = await publicClient.getBalance({ address: account.address });

serve({ fetch: createApp(facilitator).fetch, port }, () => {
  console.log(`\n40two facilitator → http://localhost:${port}`);
  console.log(`  ağ:      ${NETWORK} (${chain.name})`);
  console.log(`  relayer: ${account.address}  (gas bakiyesi: ${formatEther(eth)} ETH)`);
  console.log(`  kayıt:   apps/facilitator/data/settlements.db\n`);
});
