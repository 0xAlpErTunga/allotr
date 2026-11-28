// Test cüzdanlarını oluşturur ve .env dosyasına yazar.
//
// Bir "cüzdan" aslında sadece rastgele bir 32 baytlık sayıdır (özel anahtar).
// Adres bu anahtardan matematiksel olarak türetilir; zincirde "hesap açmak" diye bir şey yoktur.
// Bir adres, ona ilk kez para gönderildiği anda zincir için var olmaya başlar.
//
// Güvenlik:
//  - Var olan bir anahtarın üzerine ASLA yazmaz (yoksa içindeki test parası kaybolur).
//  - Özel anahtarları ekrana basmaz, sadece adresleri gösterir.
//  - .env dosyası sadece senin okuyabileceğin izinle (600) yazılır ve .gitignore'dadır.

import { existsSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";

const ENV_PATH = new URL("../.env", import.meta.url);

const ROLES = [
  { key: "AGENT_PRIVATE_KEY", label: "Agent (ödeme yapan)", needs: "test USDC" },
  { key: "FACILITATOR_PRIVATE_KEY", label: "Facilitator (relayer)", needs: "test ETH (gas için)" },
  { key: "SELLER_PRIVATE_KEY", label: "Satıcı (ödemeyi alan)", needs: "hiçbir şey" },
  // 7. adım (cüzdandan harcama izni): MetaMask kullanıcısının yerine geçen test hesabı ve agent anahtarları.
  { key: "USER_PRIVATE_KEY", label: "Kullanıcı (7702 hesabı)", needs: "test USDC (kurulum script'i aktarır)" },
  { key: "ORCHESTRATOR_PRIVATE_KEY", label: "Orkestratör", needs: "hiçbir şey (sadece imza)" },
  { key: "SUBAGENT_PRIVATE_KEY", label: "Alt agent", needs: "hiçbir şey (sadece imza)" },
  // İsteğe bağlı bütçe hizmetinin relayer'ı: facilitator'dan AYRI cüzdan.
  { key: "BUDGET_RELAYER_PRIVATE_KEY", label: "Bütçe hizmeti relayer", needs: "test ETH (doldurma gas'ı)" },
  // Barındırılan facilitator'ın ücret toplayıcısı: satıcıların ücret izinlerinin agent'ı, çekimleri kendisi gönderir.
  { key: "FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY", label: "Facilitator ücret toplayıcı", needs: "test ETH (çekim gas'ı)" },
] as const;

// .env'i satır satır okuyup KEY=VALUE çiftlerine ayırır.
function readEnv(): Map<string, string> {
  const env = new Map<string, string>();
  if (!existsSync(ENV_PATH)) return env;
  for (const line of readFileSync(ENV_PATH, "utf8").split("\n")) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (match) env.set(match[1], match[2]);
  }
  return env;
}

const env = readEnv();
let changed = false;

console.log("\nAllotr test cüzdanları (Base Sepolia)\n");

for (const role of ROLES) {
  let pk = env.get(role.key) as Hex | undefined;
  let status = "mevcut";
  if (!pk) {
    pk = generatePrivateKey(); // güvenli rastgele 32 bayt
    env.set(role.key, pk);
    changed = true;
    status = "YENİ";
  }
  const account = privateKeyToAccount(pk); // anahtardan adres türet
  if (role.key === "SELLER_PRIVATE_KEY" && env.get("SELLER_ADDRESS") !== account.address) {
    env.set("SELLER_ADDRESS", account.address);
    changed = true;
  }
  console.log(`  ${role.label.padEnd(24)} ${account.address}  [${status}]  → ihtiyacı: ${role.needs}`);
}

if (changed) {
  if (!env.has("BASE_SEPOLIA_RPC_URL")) env.set("BASE_SEPOLIA_RPC_URL", "");
  const body =
    "# Allotr — SADECE TEST AĞI. Bu dosyayı kimseyle paylaşma, git'e ekleme.\n" +
    [...env].map(([k, v]) => `${k}=${v}`).join("\n") +
    "\n";
  writeFileSync(ENV_PATH, body, { mode: 0o600 });
  chmodSync(ENV_PATH, 0o600);
  console.log("\n.env güncellendi (özel anahtarlar ekrana yazılmadı).");
} else {
  console.log("\nTüm cüzdanlar zaten vardı, hiçbir şey değişmedi.");
}
console.log("Sonraki adım: faucet'lerden test ETH ve USDC al, sonra `npm run balances`.\n");
