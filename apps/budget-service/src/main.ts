// Allotr bütçe hizmeti (isteğe bağlı): doldurma ve iade relay'i.
//   npm run budget        (varsayılan port 4030)
// Facilitator'dan AYRI bir relayer cüzdanı kullanır (BUDGET_RELAYER_PRIVATE_KEY).

import { serve } from "@hono/node-server";
import { createPublicClient, createWalletClient, getAddress, parseEther, parseUnits, type Address, type Chain, type Hex } from "viem";
import { fileURLToPath } from "node:url";
import { USDC, chain, createGasMonitor, rpcTransport, serviceAccount } from "@allotr/shared";
import { createBudgetService } from "./service.ts";
import { viemRelayChain, viemSpendChain } from "./viem-chain.ts";
import { SPEND_CONTROLLER, usageFeeLedger, viemUsageLogs } from "@allotr/spend-controller";
import { openUsageStore } from "./usage-store.ts";

const pk = process.env.BUDGET_RELAYER_PRIVATE_KEY as Hex | undefined;
if (!pk) {
  console.error("BUDGET_RELAYER_PRIVATE_KEY yok. Önce `npm run wallets` çalıştır.");
  process.exit(1);
}
// Nonce yöneticili hesap (bkz. @allotr/shared serviceAccount): relay'de gönderim kuyruğu yok, eşzamanlı doldurma/iade/izin
// işlemleri aynı nonce'la gitmesin. Tüm zincir yazıcıları (relay + SpendController) AYNI hesap nesnesini kullanır.
const account = serviceAccount(pk);
const anyChain: Chain = chain;
const pub = createPublicClient({ chain: anyChain, transport: rpcTransport() });
const wallet = createWalletClient({ account, chain: anyChain, transport: rpcTransport() });

// Gas izleme: relay her doldurma/iade/izin için gas öder (~60–200k); eşik altında uyarı + /health.
const gas = createGasMonitor({
  address: account.address,
  read: () => pub.getBalance({ address: account.address }),
  min: parseEther(process.env.BUDGET_MIN_GAS_ETH ?? "0.001"),
  label: "relay",
});

// Ücretler: kullanım ücreti = agent'ın HARCADIĞININ %0.25'i (2026-12-01 kararı). Borç zincirden hesaplanır
// (`usageFeeLedger`: harcanan × bps − ödenen), doldurmada ve iadede alınır; tamponda bekleyen ya da iade edilen paraya
// ücret düşmez. Önceden doldurulan tutarın %0.25'iydi (ilk doldurma ve iade edilen para da ücretleniyordu).
// BUDGET_FEE_BASIS=amount ile eski tarife (doldurulan tutar, BUDGET_FEE_MIN tabanı).
// İzin/alt izin oluşturma = 0.01 USDC (2026-11-30; önceden 0.02. Gas'a yakın: izin ~262k gas ≈ 0.4–0.8 sent ana ağ tahmini)
// (BUDGET_GRANT_FEE; tek işlemlik permit + izin ~251k gas ve spam'e karşı). Ücret iznin limitinden düşer ve sahipten DOĞRUDAN
// ücret alıcısına gider (varsayılan relay cüzdanı; BUDGET_FEE_RECIPIENT ile ayrı bir hazine adresi). BUDGET_FEE=off: ücretsiz.
const fee =
  process.env.BUDGET_FEE === "off"
    ? undefined
    : {
        min: parseUnits(process.env.BUDGET_FEE_MIN ?? "0", 6),
        bps: Number(process.env.BUDGET_FEE_BPS ?? 25),
        grant: parseUnits(process.env.BUDGET_GRANT_FEE ?? "0.01", 6),
        recipient: getAddress((process.env.BUDGET_FEE_RECIPIENT as Address | undefined) ?? account.address),
      };
if (fee && (!Number.isInteger(fee.bps) || fee.bps < 0 || fee.bps > 1000)) throw new Error("BUDGET_FEE_BPS 0–1000 arası tam sayı olmalı");

// İzin ücreti alınmayan agent'lar: barındırılan facilitator'ın ücret toplayıcısı (BUDGET_FEE_FREE_AGENTS, virgülle).
// Spam'e karşı sahibin en az BUDGET_FEE_FREE_MIN_BALANCE (varsayılan 0.10) USDC tutması gerekir.
const freeAgents = (process.env.BUDGET_FEE_FREE_AGENTS ?? "").split(",").map((a) => a.trim()).filter(Boolean).map((a) => getAddress(a));
const feeFreeAgents = freeAgents.length ? { agents: freeAgents, minBalance: parseUnits(process.env.BUDGET_FEE_FREE_MIN_BALANCE ?? "0.10", 6) } : undefined;

// Kullanım ücreti kaydı: agent başına ödenen ücretler, iade adresleri ve zincirden taranan çıkan transferler
// (BUDGET_DB_PATH, varsayılan data/budget.db; yayında /data altında). Tarama BUDGET_USAGE_SCAN_SECONDS'ta bir (15),
// getLogs BUDGET_LOG_CHUNK bloklık aralıklarla (200: herkese açık RPC'lerin sınırı).
const usage =
  fee && process.env.BUDGET_FEE_BASIS !== "amount"
    ? usageFeeLedger({
        store: openUsageStore(process.env.BUDGET_DB_PATH ?? fileURLToPath(new URL("../../../data/budget.db", import.meta.url))),
        logs: viemUsageLogs(pub, USDC.address),
        bps: fee.bps, recipient: fee.recipient,
        chunk: BigInt(process.env.BUDGET_LOG_CHUNK ?? 200),
      })
    : undefined;
if (usage) {
  let failing = false;
  const scan = () =>
    usage.tick().then(
      () => (failing && console.log("  [bütçe] kullanım taraması düzeldi"), (failing = false)),
      (e) => (!failing && console.error(`  [bütçe] kullanım taraması başarısız (sonraki turda tekrar): ${(e as Error).message.split("\n")[0]}`), (failing = true)),
    );
  void scan();
  setInterval(scan, Number(process.env.BUDGET_USAGE_SCAN_SECONDS ?? 15) * 1000).unref();
}

const app = createBudgetService({
  health: () => ({ gas: gas.status() }),
  relayer: account.address,
  chain: viemRelayChain(pub, wallet),
  maxTopUp: parseUnits(process.env.BUDGET_MAX_TOPUP ?? "10", 6), // MCP'nin tek doldurma sınırıyla (MCP_MAX_TOPUP) aynı; para güvenliği zincirdeki günlük limitte
  maxPerHour: Number(process.env.BUDGET_MAX_PER_HOUR ?? 30),
  chainId: chain.id,
  usdc: USDC.address,
  spend: { chain: viemSpendChain(pub, wallet, SPEND_CONTROLLER), controller: SPEND_CONTROLLER, fee, feeFreeAgents, ...(usage ? { usage } : {}), maxGrantsPerHour: Number(process.env.BUDGET_MAX_GRANTS_PER_HOUR ?? 100) },
  corsOrigins: (process.env.BUDGET_CORS_ORIGINS ?? "http://localhost:5173").split(","),
  log: (m) => console.log(`  [bütçe] ${m}`),
});

const port = Number(process.env.BUDGET_PORT ?? 4030);
const first = await gas.start();
serve({ fetch: app.fetch, port, ...(process.env.BUDGET_HOST ? { hostname: process.env.BUDGET_HOST } : {}) }, () => {
  console.log(`\nAllotr bütçe hizmeti (isteğe bağlı) → http://localhost:${port}`);
  console.log(`  relayer: ${account.address}  (gas bakiyesi: ${first.balance ?? "?"} ETH, uyarı eşiği ${first.min})`);
  console.log(`  SpendController: ${SPEND_CONTROLLER}  (/spend/*)`);
  console.log(`  ücret: ${fee ? `${usage ? `harcananın %${fee.bps / 100}'i (doldurma/iadede)` : `doldurma %${fee.bps / 100} (en az ${Number(fee.min) / 1e6})`}, izin ${Number(fee.grant) / 1e6} USDC → ${fee.recipient}` : "yok"}\n`);
});
