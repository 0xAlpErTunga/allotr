// Facilitator servisini başlatır: gerçek zincir bağlantısı + SQLite + HTTP.
//   npm run facilitator        (varsayılan port 4020)
//
// Barındırılan mod (anahtarlı /settle + ücret defteri): FACILITATOR_BILLING_DB_PATH verilince açılır.
//   FACILITATOR_BILLING_DB_PATH  defter dosyası (yayında barındırılan hesap veritabanıyla aynı dosya)
//   FACILITATOR_ETH_USD          yedek ETH/USD fiyatı (Chainlink okunamazsa), ör. 1700
//   FACILITATOR_CHAINLINK=off    Chainlink'i kapat (sadece yedek fiyat)
//   BASE_MAINNET_RPC_URL         Chainlink okuması için ana ağ RPC'si (varsayılan herkese açık)
//   FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY  ücret toplayıcı: verilince kredi kontrolü (ücret izni + borç tavanı) ve
//                                          toplu çekim açılır; verilmezse ücretler sadece deftere yazılır
//   FACILITATOR_COLLECTOR_MIN_GAS_ETH      toplayıcı gas uyarı eşiği (varsayılan 0.0005)
//   FACILITATOR_MIN_COLLECT                çekim eşiğinin tabanı, USDC (varsayılan 0.10; canlı denemede küçültülür —
//                                          borç tavanı da onunla küçülür)
//   FACILITATOR_COLLECT_GAS_MULTIPLE       eşik = max(taban, bu × çekim gas maliyeti) (varsayılan 50; canlı deneme için)
//   FACILITATOR_COLLECT_MAX_AGE            en eski ödenmemiş ücret bu kadar saniye eskiyse eşik beklenmeden çek (varsayılan 86400)
//   FACILITATOR_INTERNAL_KEY               kendi servisimiz (örnek API) için iç anahtar (başlatıcı her açılışta üretir; ücret yok)
//   FACILITATOR_INTERNAL_PAY_TO            iç anahtarın tahsilat yapabileceği adresler (virgülle; örnek API'nin satıcı adresi)
//   FACILITATOR_WEBHOOK_KEY                web kancası sırlarını şifreleyen anahtar (32 bayt hex; MCP paneliyle aynı). Verilince
//                                          satıcılara web kancası olayları gönderilir (F5); verilmezse kapalı
//   FACILITATOR_TRUST_CLIENT_IP=1          istemci IP'si vekilin (MCP servisi) eklediği x-allotr-client-ip başlığından;
//                                          SADECE facilitator 127.0.0.1'de dinlerken açılır (yoksa başlık uydurulabilir)
// Yayında (NODE_ENV=production) ücret katmanı açıksa toplayıcı anahtarı zorunlu: kredi kontrolü olmadan ücretsiz açılan
// her hesap anahtar alıp tahsilatlarla gas'ımızı harcatabilirdi.
// Anahtar oluşturma (geliştirme): npm run facilitator:key -- <hesap> <payTo…>

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { parseEther, parseUnits, type Hex } from "viem";
import { createWalletClient, getAddress, type Chain } from "viem";
import { chain, createGasMonitor, NETWORK, rpcTransport, serviceAccount, USDC } from "@allotr/shared";
import { createNodeFacilitator } from "@allotr/facilitator/node";
import { createApp } from "./app.ts";
import {
  BillingStore, chainlinkReader, checkFeeGrantsLow, createBilling, createCollector, createCredit, createWebhooks, DEFAULT_CREDIT_POLICY,
  DEFAULT_FEE_POLICY, ethUsdSource, parseUsd, webhookCipher, type Billing, type Collector, type Credit, type Webhooks,
} from "./billing/index.ts";
import { baseMainnetClient, gasReceiptReader, spendFeeChain } from "./billing/viem.ts";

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
let collectorAddress: string | undefined;
let collectorGas: (() => object) | undefined;
if (billingPath) {
  if (billingPath !== ":memory:") mkdirSync(dirname(billingPath), { recursive: true });
  const fixed = process.env.FACILITATOR_ETH_USD ? parseUsd(process.env.FACILITATOR_ETH_USD) : undefined;
  let warned = false;
  const store = new BillingStore(billingPath);

  // Web kancaları (isteğe bağlı): olay kutusu aynı defterde, teslim bu süreçte.
  const webhookKey = process.env.FACILITATOR_WEBHOOK_KEY;
  const webhooks: Webhooks | undefined = webhookKey ? createWebhooks({ store, cipher: webhookCipher(webhookKey), network: NETWORK }) : undefined;
  if (webhooks) {
    setInterval(() => void webhooks.deliver().catch((e) => console.error("[facilitator/web kancası]", e)), 5_000).unref();
    setInterval(() => void Promise.resolve().then(() => webhooks.prune()).catch(() => {}), 86_400_000).unref();
  }

  // Ücret toplayıcı (isteğe bağlı): kredi kontrolü + toplu çekim. Nonce yöneticili ayrı servis cüzdanı.
  let credit: Credit | undefined;
  let collector: Collector | undefined;
  const collectorKey = process.env.FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY as Hex | undefined;
  if (process.env.NODE_ENV === "production" && !collectorKey) {
    console.error("Yayında ücret katmanı FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY olmadan açılamaz (kredi kontrolü olmadan gas spam'ine açık).");
    process.exit(1);
  }
  if (collectorKey) {
    const anyChain: Chain = chain;
    const wallet = createWalletClient({ account: serviceAccount(collectorKey), chain: anyChain, transport: rpcTransport() });
    const feeChain = spendFeeChain({ publicClient, wallet, usdc: USDC.address });
    const minCollect = process.env.FACILITATOR_MIN_COLLECT ? parseUnits(process.env.FACILITATOR_MIN_COLLECT, 6) : DEFAULT_CREDIT_POLICY.minThreshold;
    credit = createCredit({
      store, chain: feeChain, fee: DEFAULT_FEE_POLICY,
      policy: {
        ...DEFAULT_CREDIT_POLICY,
        minThreshold: minCollect,
        thresholdGasMultiple: BigInt(process.env.FACILITATOR_COLLECT_GAS_MULTIPLE ?? DEFAULT_CREDIT_POLICY.thresholdGasMultiple),
        maxAgeSeconds: Number(process.env.FACILITATOR_COLLECT_MAX_AGE ?? DEFAULT_CREDIT_POLICY.maxAgeSeconds),
      },
    });
    collector = createCollector({
      store, credit, chain: feeChain,
      ...(webhooks && { onCollected: (c) => webhooks.feesCollected(c, store.countCollectionCharges(c.id)) }),
    });
    collectorAddress = wallet.account.address;
    const cgas = createGasMonitor({
      address: wallet.account.address,
      read: () => publicClient.getBalance({ address: wallet.account.address }),
      min: parseEther(process.env.FACILITATOR_COLLECTOR_MIN_GAS_ETH ?? "0.0005"),
      label: "ücret toplayıcı",
    });
    await cgas.start();
    collectorGas = () => cgas.status();
  }

  const internalKey = process.env.FACILITATOR_INTERNAL_KEY;
  const internalPayTo = (process.env.FACILITATOR_INTERNAL_PAY_TO ?? "").split(",").map((a) => a.trim()).filter(Boolean).map((a) => getAddress(a));
  billing = createBilling({
    store,
    credit,
    webhooks,
    ...(internalKey && { internal: { key: internalKey, payTo: internalPayTo } }),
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
  // Sonra zamanı gelen çekimler (aynı turda: önce ücretler hesaplansın).
  const b = billing;
  const tick = async () => {
    await b.processPending().catch((e) => console.error("[facilitator/ücret] yeniden deneme:", e));
    await collector?.run().catch((e) => console.error("[facilitator/çekim]", e));
    // fee_grant.low: çekimden sonra (kapasite tazelenmiş olsun); sadece abone hesaplar için zincir okunur.
    if (webhooks && credit) {
      const cr = credit;
      await checkFeeGrantsLow({
        store, webhooks, debtCap: (a) => cr.debtCap(a),
        capacity: async (a) => {
          const caps = await cr.capacities(a);
          return { total: caps.reduce((s, c) => s + c.cap, 0n), grants: caps.map((c) => ({ grantId: c.grant.grantId, cap: c.cap })) };
        },
      }).catch((e) => console.error("[facilitator/web kancası] izin kontrolü:", e));
    }
  };
  setInterval(() => void tick(), 60_000).unref();
  void tick();
}

serve({ fetch: createApp(facilitator, {
  health: () => ({ gas: gas.status(), ...(collectorGas && { collectorGas: collectorGas() }) }),
  billing,
  // Ücret katmanı açıkken hız sınırları da açık. İstemci IP'si sadece güvenilen vekilden.
  ...(billing && {
    limits: { clientIp: (req: Request) => (process.env.FACILITATOR_TRUST_CLIENT_IP === "1" ? req.headers.get("x-allotr-client-ip") ?? "unknown" : "local") },
  }),
}).fetch, port, ...(process.env.FACILITATOR_HOST ? { hostname: process.env.FACILITATOR_HOST } : {}) }, () => {
  console.log(`\nAllotr facilitator → http://localhost:${port}`);
  console.log(`  ağ:      ${NETWORK} (${chain.name})`);
  console.log(`  relayer: ${account.address}  (gas bakiyesi: ${eth} ETH, uyarı eşiği ${first.min})`);
  console.log(`  kayıt:   ${dbPath}`);
  console.log(billing ? `  ücret:   açık (/settle API anahtarı ister; defter ${billingPath})` : `  ücret:   kapalı (/settle anahtarsız, yerel mod)`);
  if (billing) console.log(process.env.FACILITATOR_WEBHOOK_KEY ? "  web kancaları: açık" : "  web kancaları: kapalı (FACILITATOR_WEBHOOK_KEY yok)");
  if (billing) console.log(collectorAddress ? `  çekim:   açık (toplayıcı ${collectorAddress}; kredi kontrolü açık)\n` : `  çekim:   kapalı (FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY yok; kredi kontrolü yok)\n`);
  else console.log("");
});
