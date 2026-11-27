// Facilitator servisini başlatır: gerçek zincir bağlantısı + SQLite + HTTP.
//   npm run facilitator        (varsayılan port 4020)

import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { parseEther, type Hex } from "viem";
import { chain, createGasMonitor, NETWORK } from "@allotr/shared";
import { createNodeFacilitator } from "@allotr/facilitator/node";
import { createApp } from "./app.ts";

const pk = process.env.FACILITATOR_PRIVATE_KEY as Hex | undefined;
if (!pk) {
  console.error("FACILITATOR_PRIVATE_KEY yok. Önce `npm run wallets` çalıştır.");
  process.exit(1);
}

const dbPath = process.env.FACILITATOR_DB_PATH ?? fileURLToPath(new URL("../data/settlements.db", import.meta.url));
const { facilitator, account, publicClient } = createNodeFacilitator({ privateKey: pk, dbPath });

const port = Number(process.env.FACILITATOR_PORT ?? 4020);
// Gas izleme: tahsilat ~86k gas; 0.001 ETH test ağı fiyatlarında binlerce tahsilata yeter.
const gas = createGasMonitor({
  address: account.address,
  read: () => publicClient.getBalance({ address: account.address }),
  min: parseEther(process.env.FACILITATOR_MIN_GAS_ETH ?? "0.001"),
  label: "facilitator",
});
const first = await gas.start();
const eth = first.balance ?? "?";

serve({ fetch: createApp(facilitator, { health: () => ({ gas: gas.status() }) }).fetch, port, ...(process.env.FACILITATOR_HOST ? { hostname: process.env.FACILITATOR_HOST } : {}) }, () => {
  console.log(`\nAllotr facilitator → http://localhost:${port}`);
  console.log(`  ağ:      ${NETWORK} (${chain.name})`);
  console.log(`  relayer: ${account.address}  (gas bakiyesi: ${eth} ETH, uyarı eşiği ${first.min})`);
  console.log(`  kayıt:   ${dbPath}\n`);
});
