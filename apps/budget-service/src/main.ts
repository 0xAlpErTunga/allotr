// Allotr bütçe hizmeti (isteğe bağlı): doldurma ve iade relay'i.
//   npm run budget        (varsayılan port 4030)
// Facilitator'dan AYRI bir relayer cüzdanı kullanır (BUDGET_RELAYER_PRIVATE_KEY).

import { serve } from "@hono/node-server";
import { createPublicClient, createWalletClient, getAddress, parseEther, parseUnits, type Address, type Chain, type Hex } from "viem";
import { USDC, chain, createGasMonitor, rpcTransport, serviceAccount } from "@allotr/shared";
import { createBudgetService } from "./service.ts";
import { viemRelayChain, viemSpendChain } from "./viem-chain.ts";
import { SPEND_CONTROLLER } from "@allotr/spend-controller";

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

// Ücretler: doldurma = tutarın %0.25'i, taban YOK (2026-11-30 kararı; önceden en az 0.003). Tampon hedefe tamamlandığı
// için doldurulan tutar normalde son doldurmadan beri harcanana eşittir: ücret fiilen harcananın %0.25'i olur ve boşta
// iade + yeniden doldurma döngüsü kullanıcıya sabit ücret ödetmez. Taban istenirse BUDGET_FEE_MIN ile verilir.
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

const app = createBudgetService({
  health: () => ({ gas: gas.status() }),
  relayer: account.address,
  chain: viemRelayChain(pub, wallet),
  maxTopUp: parseUnits(process.env.BUDGET_MAX_TOPUP ?? "10", 6), // MCP'nin tek doldurma sınırıyla (MCP_MAX_TOPUP) aynı; para güvenliği zincirdeki günlük limitte
  maxPerHour: Number(process.env.BUDGET_MAX_PER_HOUR ?? 30),
  chainId: chain.id,
  usdc: USDC.address,
  spend: { chain: viemSpendChain(pub, wallet, SPEND_CONTROLLER), controller: SPEND_CONTROLLER, fee, feeFreeAgents, maxGrantsPerHour: Number(process.env.BUDGET_MAX_GRANTS_PER_HOUR ?? 100) },
  corsOrigins: (process.env.BUDGET_CORS_ORIGINS ?? "http://localhost:5173").split(","),
  log: (m) => console.log(`  [bütçe] ${m}`),
});

const port = Number(process.env.BUDGET_PORT ?? 4030);
const first = await gas.start();
serve({ fetch: app.fetch, port, ...(process.env.BUDGET_HOST ? { hostname: process.env.BUDGET_HOST } : {}) }, () => {
  console.log(`\nAllotr bütçe hizmeti (isteğe bağlı) → http://localhost:${port}`);
  console.log(`  relayer: ${account.address}  (gas bakiyesi: ${first.balance ?? "?"} ETH, uyarı eşiği ${first.min})`);
  console.log(`  SpendController: ${SPEND_CONTROLLER}  (/spend/*)`);
  console.log(`  doldurma ücreti: ${fee ? `doldurma %${fee.bps / 100} (en az ${Number(fee.min) / 1e6}), izin ${Number(fee.grant) / 1e6} USDC → ${fee.recipient}` : "yok"}\n`);
});
