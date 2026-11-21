// EIP-3009: "imzayla transfer". x402'nin EVM'deki kalbi.
//
// Normal ERC-20 transferinde parayı gönderen kişi işlemi kendisi zincire yollar (ve gas öder).
// EIP-3009'da ise para sahibi sadece bir MESAJ imzalar: "from → to, şu kadar, şu zaman aralığında, şu nonce ile".
// Bu imzayı herhangi biri (bizde: facilitator) kontrata götürüp transferi tetikleyebilir.
// Kontrat imzayı kontrol eder; tek bir alan bile değişmişse imza başka bir adrese çözülür ve işlem reddedilir.
//
// İmzalanan mesajın formatı EIP-712 ("typed data") standardına göre:
//   - domain: Mesajın HANGİ kontrat ve HANGİ zincir için geçerli olduğu. Böylece Base Sepolia'da
//     atılan bir imza Arbitrum'da ya da başka bir token kontratında tekrar kullanılamaz.
//   - types: Mesajın alanları ve tipleri.
//   - message: Alanların değerleri.

import { toHex, type Address, type Hex, type TypedDataDomain } from "viem";
import { chain, USDC } from "./chain.ts";

// USDC kontratının kendi EIP-712 kimliği. Zincirden okunarak doğrulandı:
// name "USD Coin" DEĞİL, "USDC". Bir harf yanlış olsa imza geçersiz olur.
export const usdcDomain: TypedDataDomain = {
  name: "USDC",
  version: "2",
  chainId: chain.id,
  verifyingContract: USDC.address,
};

export const authorizationTypes = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

// Agent'ın imzaladığı "çek".
export type TransferAuthorization = {
  from: Address; // parayı veren (agent)
  to: Address; // parayı alan (satıcı)
  value: bigint; // en küçük birimle: 10000n = 0.01 USDC
  validAfter: bigint; // unix saniye: bu andan ÖNCE kullanılamaz
  validBefore: bigint; // unix saniye: bu andan SONRA kullanılamaz
  nonce: Hex; // 32 bayt rastgele: tek kullanımlık seri numarası
};

// Sıralı sayaç yerine rastgele nonce: agent aynı anda birçok ödemeyi
// birbirini beklemeden imzalayabilir (ERC-20 permit'teki sıralı nonce'tan farkı bu).
export function randomNonce(): Hex {
  return toHex(crypto.getRandomValues(new Uint8Array(32)));
}

export const eip3009Abi = [
  {
    // 65 baytlık normal (EOA) imza için: imza r, s, v parçalarına ayrılmış hâlde.
    type: "function",
    name: "transferWithAuthorization",
    stateMutability: "nonpayable",
    inputs: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
      { name: "v", type: "uint8" },
      { name: "r", type: "bytes32" },
      { name: "s", type: "bytes32" },
    ],
    outputs: [],
  },
  {
    // ERC-20 Transfer olayı: tahsilattan sonra makbuzda "para gerçekten aktarıldı mı?" diye bakarız.
    type: "event",
    name: "Transfer",
    inputs: [
      { name: "from", type: "address", indexed: true },
      { name: "to", type: "address", indexed: true },
      { name: "value", type: "uint256", indexed: false },
    ],
  },
  {
    // EIP-3009: bir çek bozdurulduğunda yayınlanır. "Bu işlem şu çeki mi kullandı?" sorusunun kesin cevabı.
    type: "event",
    name: "AuthorizationUsed",
    inputs: [
      { name: "authorizer", type: "address", indexed: true },
      { name: "nonce", type: "bytes32", indexed: true },
    ],
  },
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    // Bu nonce bu adres için kullanıldı mı? (replay koruması)
    type: "function",
    name: "authorizationState",
    stateMutability: "view",
    inputs: [
      { name: "authorizer", type: "address" },
      { name: "nonce", type: "bytes32" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;
