// Barındırılan facilitator için API anahtarı yönetimi (geliştirme aracı; yayında panelden, cüzdan imzasıyla yapılır).
//
//   npm run facilitator:key -- create <hesap> <ad> [payTo…]   yeni anahtar (bir kez gösterilir) + izinli payTo'lar
//   npm run facilitator:key -- list <hesap>                   anahtarlar, izinli payTo'lar, son ücretler
//   npm run facilitator:key -- revoke <hesap> <anahtar-id>
//   npm run facilitator:key -- pay-to <hesap> <adres…>        izinli payTo ekle
//
// Defter: FACILITATOR_BILLING_DB_PATH (varsayılan apps/facilitator/data/billing.db). Facilitator'ı aynı dosyayla başlat:
//   FACILITATOR_BILLING_DB_PATH=apps/facilitator/data/billing.db npm run facilitator

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { formatUnits, isAddress, type Address } from "viem";
import { BillingStore } from "../apps/facilitator/src/billing/index.ts";

const path = process.env.FACILITATOR_BILLING_DB_PATH ?? fileURLToPath(new URL("../apps/facilitator/data/billing.db", import.meta.url));
const [cmd, account, ...rest] = process.argv.slice(2);
const usage = () => {
  console.error("kullanım: facilitator:key -- create <hesap> <ad> [payTo…] | list <hesap> | revoke <hesap> <id> | pay-to <hesap> <adres…>");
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
} else usage();

store.close();
