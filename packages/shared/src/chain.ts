// Zincirle ilgili ortak ayarlar: hangi ağ, hangi token, nasıl bağlanırız.
// Facilitator, sunucu ve agent hepsi buradan okur, böylece adresler tek yerde durur.

import { createPublicClient, http, type Address } from "viem";
import { baseSepolia } from "viem/chains";

export const chain = baseSepolia; // chainId 84532

// x402 v2 ağları CAIP-2 formatında yazar: "<ekosistem>:<zincir id>".
// (v1 bunun yerine "base-sepolia" gibi isimler kullanıyordu.)
export const NETWORK = `eip155:${baseSepolia.id}` as const; // "eip155:84532"

// Tarayıcıda `process` yoktur (web sayfası da bu paketi kullanıyor); güvenli erişim.
const envRpc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.BASE_SEPOLIA_RPC_URL;
export const rpcUrl = envRpc || "https://sepolia.base.org";

// Sadece okuma yapan istemci: bakiye sorgulama, kontrat okuma, işlem takibi.
// Yazma (imzalı işlem gönderme) için ayrıca bir "wallet client" kullanacağız.
export const publicClient = createPublicClient({
  chain,
  transport: http(rpcUrl),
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
