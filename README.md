# 40two

x402 (HTTP 402 ile ödeme) protokolünün uçtan uca, resmi SDK kullanmadan yazılmış bir uygulaması.
Ağ: **Base Sepolia** (test ağı). Token: **Circle test USDC**. Dil: **TypeScript + viem**.

## Parçalar

| Klasör | Ne yapar | Durum |
|---|---|---|
| `packages/shared` | Ortak zincir ayarları, USDC adresi, tipler | ✅ başladı |
| `apps/facilitator` | Ödeme imzasını doğrular, transferi zincire gönderir (`/verify`, `/settle`) | ⏳ |
| `apps/server` | Ücretli örnek API + bizim x402 middleware'imiz | ⏳ |
| `packages/x402-client` | 402'yi yakalayıp ödeyen bağımsız istemci kütüphanesi | ⏳ |
| `apps/agent` | Önce script, sonra Claude tabanlı agent | ⏳ |

## Kurulum

```bash
npm install
npm run wallets    # 3 test cüzdanı oluşturur, .env'e yazar (var olanı ezmez)
npm run balances   # ETH ve USDC bakiyelerini gösterir
npm run signed-transfer   # EIP-3009: agent imzalar, facilitator gönderir (0.01 USDC) + saldırı denemeleri
```

Node 24+ gerekir (TypeScript dosyaları derleme adımı olmadan doğrudan çalışır).

> ⚠️ `.env` sadece test ağı anahtarları içerir; yine de paylaşma ve git'e ekleme.
