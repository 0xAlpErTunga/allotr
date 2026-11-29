// Yeni bir servis cüzdanı anahtarı üretir ve ekrana BASMADAN Fly'a aktarmaya hazırlar.
//   npm run -s key:new -- FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY | fly secrets import
// stdout: "AD=0x…" (sadece boruya gider); stderr: adres (ETH göndermek için). Anahtar başka hiçbir yere yazılmaz:
// kaybedilirse yenisi üretilir (servis cüzdanları para tutmaz, sadece gas için biraz ETH).

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const name = process.argv[2];
if (!name || !/^[A-Z][A-Z0-9_]*_PRIVATE_KEY$/.test(name)) {
  console.error("kullanım: npm run -s key:new -- <AD>_PRIVATE_KEY | fly secrets import");
  process.exit(1);
}
if (process.stdout.isTTY) {
  console.error("anahtar ekrana basılmaz: çıktıyı bir komuta yönlendir (| fly secrets import)");
  process.exit(1);
}
const pk = generatePrivateKey();
process.stdout.write(`${name}=${pk}\n`);
console.error(`${name} adresi: ${privateKeyToAccount(pk).address}  (Base Sepolia ETH gönder)`);
