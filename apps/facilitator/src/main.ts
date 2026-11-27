// Facilitator servisini başlatır: gerçek zincir bağlantısı + SQLite + HTTP.
//   npm run facilitator        (varsayılan port 4020)
//
// Barındırılan mod (anahtarlı /settle + ücret defteri): FACILITATOR_BILLING_DB_PATH verilince açılır.
//   FACILITATOR_BILLING_DB_PATH  defter dosyası (yayında barındırılan hesap veritabanıyla aynı dosya)
//   FACILITATOR_ETH_USD          yedek ETH/USD fiyatı (Chainlink okunamazsa), ör. 1700
//   FACILITATOR_CHAINLINK=off    Chainlink'i kapat (sadece yedek fiyat)
//   BASE_MAINNET_RPC_URL         Chainlink okuması için ana ağ RPC'si (varsayılan herkese açık)
// Anahtar oluşturma (geliştirme): npm run facilitator:key -- <hesap> <payTo…>

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { parseEther, type Hex } from "viem";
import { chain, createGasMonitor, NETWORK } from "@allotr/shared";
import { createNodeFacilitator } from "@allotr/facilitator/node";
import { createApp } from "./app.ts";
import { BillingStore, chainlinkReader, createBilling, ethUsdSource, parseUsd, type Billing } from "./billing/index.ts";
import { baseMainnetClient, gasReceiptReader } from "./billing/viem.ts";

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

// ── Ücret katmanı (isteğe bağlı) ──────────────────────────────────────────
const billingPath = process.env.FACILITATOR_BILLING_DB_PATH;
let billing: Billing | undefined;
if (billingPath) {
  if (billingPath !== ":memory:") mkdirSync(dirname(billingPath), { recursive: true });
  const fixed = process.env.FACILITATOR_ETH_USD ? parseUsd(process.env.FACILITATOR_ETH_USD) : undefined;
  let warned = false;
  billing = createBilling({
    store: new BillingStore(billingPath),
    receipt: gasReceiptReader(publicClient),
    ethUsd: ethUsdSource({
      read: process.env.FACILITATOR_CHAINLINK === "off" ? undefined : chainlinkReader(baseMainnetClient()),
      fixed,
      onFallback: (reason) => {
        if (!warned) console.warn(`[facilitator/ücret] yedek ETH/USD fiyatı kullanılıyor: ${reason}`);
        warned = true;
      },
    }),
  });
  // Ücreti hesaplanamamış satırları dakikada bir yeniden dene (makbuz gecikmesi, fiyat okunamaması).
  const b = billing;
  setInterval(() => void b.processPending().catch((e) => console.error("[facilitator/ücret] yeniden deneme:", e)), 60_000).unref();
  void b.processPending().catch(() => {});
}

serve({ fetch: createApp(facilitator, { health: () => ({ gas: gas.status() }), billing }).fetch, port, ...(process.env.FACILITATOR_HOST ? { hostname: process.env.FACILITATOR_HOST } : {}) }, () => {
  console.log(`\nAllotr facilitator → http://localhost:${port}`);
  console.log(`  ağ:      ${NETWORK} (${chain.name})`);
  console.log(`  relayer: ${account.address}  (gas bakiyesi: ${eth} ETH, uyarı eşiği ${first.min})`);
  console.log(`  kayıt:   ${dbPath}`);
  console.log(billing ? `  ücret:   açık (/settle API anahtarı ister; defter ${billingPath})\n` : `  ücret:   kapalı (/settle anahtarsız, yerel mod)\n`);
});
