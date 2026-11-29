// Barındırılan facilitator için API anahtarı yönetimi (geliştirme aracı; yayında panelden, cüzdan imzasıyla yapılır).
//
//   npm run facilitator:key -- create <hesap> <ad> [payTo…]   yeni anahtar (bir kez gösterilir) + izinli payTo'lar
//   npm run facilitator:key -- list <hesap>                   anahtarlar, izinli payTo'lar, son ücretler
//   npm run facilitator:key -- revoke <hesap> <anahtar-id>
//   npm run facilitator:key -- pay-to <hesap> <adres…>        izinli payTo ekle
//   npm run facilitator:key -- fee-grant <hesap> <izin-no>      ücret iznini hesaba bağla (zincirde agent = toplayıcı
//                                                             olmalı; yayında panel ayrıca sahibin hesaba bağlı
//                                                             cüzdan olduğunu doğrular — bu geliştirme aracı DOĞRULAMAZ)
//   npm run facilitator:key -- debt <hesap>                     borç, izin kapasitesi, eşik, tavan, son çekimler
//   npm run facilitator:key -- webhook <hesap> <https-adres> [olay,olay…]   web kancası adresi (sır bir kez gösterilir;
//                                                             FACILITATOR_WEBHOOK_KEY gerekir; yayında panelden, imzayla)
//   npm run facilitator:key -- webhooks <hesap>                 adresler ve son teslimler
//
// Defter: FACILITATOR_BILLING_DB_PATH (varsayılan apps/facilitator/data/billing.db). Facilitator'ı aynı dosyayla başlat:
//   FACILITATOR_BILLING_DB_PATH=apps/facilitator/data/billing.db npm run facilitator

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, formatUnits, getAddress, isAddress, parseUnits, type Address, type Chain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { chain, rpcTransport, USDC } from "@allotr/shared";
import {
  BillingStore, createCredit, DEFAULT_CREDIT_POLICY, DEFAULT_FEE_POLICY, WEBHOOK_EVENTS, newWebhookId, newWebhookSecret, webhookCipher, webhookUrlProblem,
} from "../apps/facilitator/src/billing/index.ts";
import { spendFeeChain } from "../apps/facilitator/src/billing/viem.ts";

const path = process.env.FACILITATOR_BILLING_DB_PATH ?? fileURLToPath(new URL("../apps/facilitator/data/billing.db", import.meta.url));
const [cmd, account, ...rest] = process.argv.slice(2);
const usage = () => {
  console.error("kullanım: facilitator:key -- create <hesap> <ad> [payTo…] | list <hesap> | revoke <hesap> <id> | pay-to <hesap> <adres…> | fee-grant <hesap> <izin-no> | debt <hesap> | webhook <hesap> <url> [olaylar] | webhooks <hesap>");
  process.exit(1);
};
if (!cmd || !account) usage();

const addresses = (xs: string[]): Address[] =>
  xs.map((x) => {
    if (!isAddress(x)) throw new Error(`geçersiz adres: ${x}`);
    return x;
  });

mkdirSync(dirname(path), { recursive: true });
const store = new BillingStore(path);

if (cmd === "create") {
  const [name, ...payTo] = rest;
  if (!name) usage();
  const tos = addresses(payTo);
  const { key, secret } = store.createKey(account!, name!);
  for (const a of tos) store.addPayTo(account!, a);
  console.log(`anahtar ${key.id} (${key.name}) oluşturuldu. Bir kez gösterilir, sonra geri alınamaz:\n\n  ${secret}\n`);
  console.log(`izinli payTo: ${store.listPayTo(account!).join(", ") || "(yok — tahsilatlar 403 alır; pay-to ile ekle)"}`);
} else if (cmd === "list") {
  for (const k of store.listKeys(account!))
    console.log(`${k.id}  ${k.prefix}…  ${k.name}${k.revokedAt ? "  (iptal)" : ""}${k.lastUsedAt ? `  son: ${new Date(k.lastUsedAt * 1000).toISOString()}` : ""}`);
  console.log(`izinli payTo: ${store.listPayTo(account!).join(", ") || "(yok)"}`);
  for (const c of store.listCharges(account!, 10))
    console.log(`  ${new Date(c.createdAt * 1000).toISOString()}  ${c.txHash.slice(0, 12)}…  ödeme ${formatUnits(BigInt(c.amount), 6)}  ücret ${c.fee ? formatUnits(BigInt(c.fee), 6) : `bekliyor${c.feeError ? ` (${c.feeError})` : ""}`}`);
} else if (cmd === "revoke") {
  const [id] = rest;
  if (!id) usage();
  console.log(store.revokeKey(account!, id!) ? `${id} iptal edildi` : `${id} bulunamadı ya da zaten iptal`);
} else if (cmd === "pay-to") {
  for (const a of addresses(rest)) store.addPayTo(account!, a);
  console.log(`izinli payTo: ${store.listPayTo(account!).join(", ")}`);
} else if (cmd === "fee-grant" || cmd === "debt") {
  const key = process.env.FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY as Hex | undefined;
  if (!key) throw new Error("FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY yok");
  const anyChain: Chain = chain;
  const wallet = createWalletClient({ account: privateKeyToAccount(key), chain: anyChain, transport: rpcTransport() });
  const publicClient = createPublicClient({ chain: anyChain, transport: rpcTransport() });
  const feeChain = spendFeeChain({ publicClient, wallet, usdc: USDC.address });
  const u = (x: bigint) => formatUnits(x, 6);
  if (cmd === "fee-grant") {
    const [raw] = rest;
    if (!raw || !/^[0-9]+$/.test(raw)) usage();
    const g = await feeChain.grant(BigInt(raw!));
    if (!g) throw new Error(`#${raw} zincirde yok`);
    if (getAddress(g.agent) !== feeChain.collector) throw new Error(`#${raw} izninin agent'ı ${g.agent}; ücret toplayıcı ${feeChain.collector} olmalı`);
    if (getAddress(g.token) !== getAddress(USDC.address)) throw new Error(`#${raw} USDC izni değil`);
    if (g.revoked) throw new Error(`#${raw} iptal edilmiş`);
    console.log(store.addFeeGrant(account!, BigInt(raw!), g.owner) ? `#${raw} (sahibi ${g.owner}) ${account} hesabına bağlandı` : `#${raw} başka bir hesaba bağlı`);
  } else {
    // Facilitator'la aynı (deneme) ayarları: FACILITATOR_MIN_COLLECT / _COLLECT_GAS_MULTIPLE / _COLLECT_MAX_AGE
    const policy = {
      ...DEFAULT_CREDIT_POLICY,
      ...(process.env.FACILITATOR_MIN_COLLECT && { minThreshold: parseUnits(process.env.FACILITATOR_MIN_COLLECT, 6) }),
      ...(process.env.FACILITATOR_COLLECT_GAS_MULTIPLE && { thresholdGasMultiple: BigInt(process.env.FACILITATOR_COLLECT_GAS_MULTIPLE) }),
    };
    const credit = createCredit({ store, chain: feeChain, fee: DEFAULT_FEE_POLICY, policy });
    const caps = await credit.capacities(account!, true);
    const d = store.debt(account!);
    for (const c of caps) console.log(`izin #${c.grant.grantId} (sahibi ${c.grant.owner}): çekilebilir ${u(c.cap)} USDC`);
    console.log(`borç: ${u(d.computed)} USDC${d.uncomputed ? ` + ${d.uncomputed} hesaplanmamış` : ""}; eşik ${u(credit.threshold())}, tavan ${u(credit.debtCap(account!))} (${credit.trusted(account!) ? "güvenilir" : "yeni"} hesap)`);
    for (const c of store.listCollections(account!, 5)) console.log(`  ${new Date(c.createdAt * 1000).toISOString()}  ${c.id}  #${c.grantId}  ${u(c.amount)}  ${c.status}${c.txHash ? `  ${c.txHash}` : ""}${c.error ? `  (${c.error})` : ""}`);
  }
} else if (cmd === "webhook") {
  const [url, ev] = rest;
  if (!url || webhookUrlProblem(url)) throw new Error(`geçersiz adres: ${url ? webhookUrlProblem(url) : "yok"}`);
  if (!process.env.FACILITATOR_WEBHOOK_KEY) throw new Error("FACILITATOR_WEBHOOK_KEY yok");
  const events = (ev ?? WEBHOOK_EVENTS.join(",")).split(",");
  if (!events.every((e) => (WEBHOOK_EVENTS as readonly string[]).includes(e))) throw new Error(`olaylar: ${WEBHOOK_EVENTS.join(", ")}`);
  const id = newWebhookId();
  const secret = newWebhookSecret();
  store.addWebhook({ id, account: account!, url, events, secretEnc: webhookCipher(process.env.FACILITATOR_WEBHOOK_KEY).encrypt(secret, id, account!), createdAt: Math.floor(Date.now() / 1000) });
  console.log(`web kancası ${id} → ${url} (${events.join(", ")}). İmza sırrı (bir kez gösterilir):\n\n  ${secret}\n`);
} else if (cmd === "webhooks") {
  for (const w of store.listWebhooks(account!)) console.log(`${w.id}  ${w.url}  ${w.events.join(",")}${w.disabledAt ? "  KAPALI" : ""}${w.failingSince ? "  (teslim edilemiyor)" : ""}`);
  for (const d of store.listDeliveries(account!, 10)) console.log(`  ${new Date(d.createdAt * 1000).toISOString()}  ${d.type}  ${d.status}  deneme ${d.attempts}${d.lastStatus ? `  HTTP ${d.lastStatus}` : ""}${d.lastError ? `  (${d.lastError})` : ""}`);
} else usage();

store.close();
