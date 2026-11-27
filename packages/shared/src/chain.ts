// Zincirle ilgili ortak ayarlar: hangi ağ, hangi token, nasıl bağlanırız.
// Facilitator, sunucu ve agent hepsi buradan okur, böylece adresler tek yerde durur.

import { createNonceManager, createPublicClient, fallback, http, type Address, type Hex, type Transport } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { jsonRpc } from "viem/nonce";
import { baseSepolia } from "viem/chains";

export const chain = baseSepolia; // chainId 84532

// x402 v2 ağları CAIP-2 formatında yazar: "<ekosistem>:<zincir id>".
// (v1 bunun yerine "base-sepolia" gibi isimler kullanıyordu.)
export const NETWORK = `eip155:${baseSepolia.id}` as const; // "eip155:84532"

// RPC adresleri: BASE_SEPOLIA_RPC_URL virgülle ayrılmış bir ya da birden çok adres olabilir (ör. Alchemy, QuickNode).
// Herkese açık adres her zaman en sona yedek olarak eklenir (hız sınırlı ama anahtarsız).
// Tarayıcıda `process` yoktur (web sayfası da bu paketi kullanıyor); güvenli erişim.
export const PUBLIC_RPC = "https://sepolia.base.org";
const envRpc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.BASE_SEPOLIA_RPC_URL;
export function rpcUrlsFrom(env: string | undefined): string[] {
  const list = (env ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return [...new Set([...list, PUBLIC_RPC])];
}
export const rpcUrls = rpcUrlsFrom(envRpc);
/** İlk (tercih edilen) adres; tek adres isteyen yerler için (ör. Coinbase SDK'sı). */
export const rpcUrl = rpcUrls[0];

/**
 * Yedekli aktarım: adresler sırayla denenir; biri hata verir ya da 10 sn'de cevap vermezse sıradakine geçilir.
 * Not: adreslerde sağlayıcının API anahtarı olabilir; bu yüzden adresler hiçbir yerde yazdırılmaz.
 */
export function rpcTransport(urls: string[] = rpcUrls): Transport {
  const transports = urls.map((u) => http(u, { timeout: 10_000, retryCount: 1 }));
  return transports.length === 1 ? transports[0] : fallback(transports);
}

// Sadece okuma yapan istemci: bakiye sorgulama, kontrat okuma, işlem takibi.
// Yazma (imzalı işlem gönderme) için ayrıca bir "wallet client" kullanacağız.
export const publicClient = createPublicClient({
  chain,
  transport: rpcTransport(),
});

// Circle'ın Base Sepolia üzerindeki test USDC kontratı.
// USDC 6 ondalıklıdır: 1 USDC = 1_000_000 birim.
export const USDC = {
  address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as Address,
  decimals: 6,
} as const;

// Şimdilik sadece bakiye okumak için gereken ERC-20 parçası.
// EIP-3009 fonksiyonlarını (transferWithAuthorization vb.) 2. adımda ekleyeceğiz.
export const erc20Abi = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "name",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "string" }],
  },
] as const;

/**
 * İşlem gönderen servis cüzdanı (facilitator, relay): nonce yöneticili hesap.
 *
 * Yönetici ilk nonce'u zincirden ('pending') alır, sonra yerelde artırır. Faydası:
 *   - Eşzamanlı gönderimler aynı nonce'u almaz (relay'de gönderim kuyruğu yok: aynı anda iki doldurma/iade olabilir).
 *   - Yedekli RPC'de (rpcTransport) düğümler arasında gecikme olsa bile eski "bekleyen işlem sayısı" yüzünden
 *     nonce tekrar kullanılmaz (facilitator gönderimleri kuyrukla sıralasa da her gönderim sayıyı RPC'den okuyordu).
 * Gönderim başarısız olursa viem önbelleği sıfırlar; sonraki işlem değeri yeniden zincirden okur (boşluk kalıp takılmaz).
 * Tek süreç varsayımı: aynı anahtarla işlem gönderen ikinci bir süreç olmamalı. Hesap nesnesi servis içinde TEK olmalı
 * (sayaç hesap nesnesine bağlı).
 */
export function serviceAccount(privateKey: Hex) {
  return privateKeyToAccount(privateKey, { nonceManager: createNonceManager({ source: jsonRpc() }) });
}
