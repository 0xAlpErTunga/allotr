// Örnek ücretli API'yi başlatır.
//   npm run server                         → facilitator'a HTTP ile bağlanır (varsayılan http://localhost:4020)
//   FACILITATOR_MODE=embedded npm run server → facilitator aynı süreçte çalışır (ayrı servis gerekmez)
//   FACILITATOR_URL=https://x402.org/facilitator npm run server → resmi test facilitator'ı
//   FACILITATOR_API_KEY=alk_test_…                            → anahtar isteyen (barındırılan) facilitator

import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import type { Address, Hex } from "viem";
import { httpFacilitator, type FacilitatorClient } from "@allotr/server";
import { createServerApp } from "./app.ts";

const payTo = process.env.SELLER_ADDRESS as Address | undefined;
if (!payTo) {
  console.error("SELLER_ADDRESS yok. Önce `npm run wallets` çalıştır.");
  process.exit(1);
}

const mode = process.env.FACILITATOR_MODE ?? "http";
let facilitator: FacilitatorClient;
let facilitatorLabel: string;

if (mode === "embedded") {
  const pk = process.env.FACILITATOR_PRIVATE_KEY as Hex | undefined;
  if (!pk) {
    console.error("Gömülü mod için FACILITATOR_PRIVATE_KEY gerekli.");
    process.exit(1);
  }
  const { createNodeFacilitator } = await import("@allotr/facilitator/node");
  const dbPath = process.env.FACILITATOR_DB_PATH ?? fileURLToPath(new URL("../data/settlements.db", import.meta.url));
  facilitator = createNodeFacilitator({ privateKey: pk, dbPath }).facilitator;
  facilitatorLabel = "gömülü (aynı süreç)";
} else {
  const url = process.env.FACILITATOR_URL ?? "http://localhost:4020";
  // Barındırılan (anahtarlı) facilitator için FACILITATOR_API_KEY; anahtar günlüğe yazılmaz.
  const apiKey = process.env.FACILITATOR_API_KEY || undefined;
  facilitator = httpFacilitator(url, { apiKey });
  facilitatorLabel = apiKey ? `${url} (API anahtarıyla)` : url;
}

const port = Number(process.env.SERVER_PORT ?? 4021);
const app = createServerApp(facilitator, payTo, { log: (m) => console.log(`  [x402] ${m}`) });

serve({ fetch: app.fetch, port, ...(process.env.SERVER_HOST ? { hostname: process.env.SERVER_HOST } : {}) }, () => {
  console.log(`\nAllotr ücretli API → http://localhost:${port}`);
  console.log(`  facilitator: ${facilitatorLabel}`);
  console.log(`  ödemeler:    ${payTo}`);
  console.log(`  katalog:     http://localhost:${port}/\n`);
});
