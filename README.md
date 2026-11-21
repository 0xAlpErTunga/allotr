# 40two

x402 (HTTP 402 ile ödeme) protokolünün uçtan uca, resmi SDK kullanmadan yazılmış bir uygulaması.
Ağ: **Base Sepolia** (test ağı). Token: **Circle test USDC**. Dil: **TypeScript + viem**.

## Parçalar

| Klasör | Ne yapar | Durum |
|---|---|---|
| `packages/shared` | Ortak zincir ayarları, USDC adresi, x402 v2 tipleri | ✅ |
| `packages/facilitator` | Doğrulama + tahsilat çekirdeği; HTTP'den bağımsız, gömülebilir | ✅ |
| `apps/facilitator` | Facilitator HTTP servisi (`/verify`, `/settle`, `/supported`), Hono + SQLite | ✅ |
| `packages/x402-server` | API'yi ücretli yapan middleware (Hono), HTTP ya da gömülü facilitator | ✅ |
| `apps/server` | Ücretli örnek API: joke 0.001, quote 0.005, weather 0.01, report 0.02 USDC | ✅ |
| `packages/x402-client` | 402'yi politikaya göre ödeyen istemci: limitler, bütçe defteri, onay eşiği | ✅ |
| `packages/delegation` | Kullanıcı cüzdanından agent'lara harcama izni: EIP-7702, ERC-7710 zinciri, doldurma | ✅ |
| `apps/budget-service` | İsteğe bağlı bütçe hizmeti: doldurma ve iade relay'i (facilitator'dan ayrı) | ✅ |
| `apps/agent` | Claude (Opus 5.5) agent: kataloğu okur, ücretli servisleri politikaya bağlı kalarak kullanır | ✅ |

## Kurulum

```bash
npm install
npm run wallets    # 3 test cüzdanı oluşturur, .env'e yazar (var olanı ezmez)
npm run balances   # ETH ve USDC bakiyelerini gösterir
npm run signed-transfer   # EIP-3009: agent imzalar, facilitator gönderir (0.01 USDC) + saldırı denemeleri
npm run facilitator       # facilitator servisi → http://localhost:4020
npm run facilitator:e2e   # (ikinci terminalde) canlı uçtan uca deneme
npm run server            # ücretli API → http://localhost:4021
npm run server:e2e        # canlı deneme: 402 → öde → veri
npm run interop:client    # resmi @x402/fetch istemcisi → bizim sunucu
npm run client:e2e        # bizim istemci: limitler ve bütçe canlı
npm run interop:server    # bizim istemci → resmi @x402/hono sunucusu
npm run agent             # Claude agent sohbeti (ANTHROPIC_API_KEY gerekli)
npm test                  # 102 test, zincire ve Claude'a gitmez
```

Node 24+ gerekir (TypeScript dosyaları derleme adımı olmadan doğrudan çalışır).

> ⚠️ `.env` sadece test ağı anahtarları içerir; yine de paylaşma ve git'e ekleme.
