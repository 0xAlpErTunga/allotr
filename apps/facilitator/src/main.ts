// Facilitator servisini başlatır: gerçek zincir bağlantısı + SQLite + HTTP.
//   npm run facilitator        (varsayılan port 4020)

import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { formatEther, type Hex } from "viem";
import { chain, NETWORK } from "@allotr/shared";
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
const eth = await publicClient.getBalance({ address: account.address });

serve({ fetch: createApp(facilitator).fetch, port, ...(process.env.FACILITATOR_HOST ? { hostname: process.env.FACILITATOR_HOST } : {}) }, () => {
  console.log(`\nAllotr facilitator → http://localhost:${port}`);
  console.log(`  ağ:      ${NETWORK} (${chain.name})`);
  console.log(`  relayer: ${account.address}  (gas bakiyesi: ${formatEther(eth)} ETH)`);
  console.log(`  kayıt:   ${dbPath}\n`);
});
