// Yeni bir gizli değer üretir ve ekrana BASMADAN Fly'a aktarmaya hazırlar.
//   npm run -s key:new -- FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY | fly secrets import --stage   (servis cüzdanı)
//   npm run -s key:new -- FACILITATOR_WEBHOOK_KEY | fly secrets import --stage                  (32 bayt şifreleme anahtarı)
// stdout: "AD=0x…" (sadece boruya gider). `…_PRIVATE_KEY` adlarında stderr'e cüzdan adresi yazılır (ETH göndermek için);
// diğer adlarda sadece üretildiği. Değer başka hiçbir yere yazılmaz.

import { randomBytes } from "node:crypto";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const name = process.argv[2];
if (!name || !/^[A-Z][A-Z0-9_]*$/.test(name)) {
  console.error("kullanım: npm run -s key:new -- <AD> | fly secrets import --stage   (ör. FACILITATOR_WEBHOOK_KEY)");
  process.exit(1);
}
if (process.stdout.isTTY) {
  console.error("gizli değer ekrana basılmaz: çıktıyı bir komuta yönlendir (| fly secrets import --stage)");
  process.exit(1);
}
if (name.endsWith("_PRIVATE_KEY")) {
  const pk = generatePrivateKey();
  process.stdout.write(`${name}=${pk}\n`);
  console.error(`${name} adresi: ${privateKeyToAccount(pk).address}  (Base Sepolia ETH gönder)`);
} else {
  process.stdout.write(`${name}=0x${randomBytes(32).toString("hex")}\n`);
  console.error(`${name}: 32 baytlık rastgele değer üretildi (ekrana basılmadı)`);
}
