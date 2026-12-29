---
title: "Ağlar ve adresler"
description: "Allotr'un bütün adresleri, sözleşmeleri ve ağ numaraları: gerçek kullanım için Base, deneme için Base Sepolia."
---

<div class="note care">

**İmzalamadan ya da göndermeden önce adresi buradan kontrol et.** Allotr senden hiçbir zaman bu sözleşmelere kendin USDC göndermeni istemez. Gönderirsen de geri alınamaz.

</div>

## Base

Gerçek ağ. Ödemeler gerçek USDC ile yapılır.

| | |
|---|---|
| Ağ | `eip155:8453` |
| MCP sunucusu | `https://app.allotr.xyz/mcp` |
| Panel | [app.allotr.xyz/app](https://app.allotr.xyz/app/) |
| Facilitator | `https://facilitator.allotr.xyz` |
| Kodsuz satış | `https://<name>.allotrapis.com` |
| Örnek API | `https://demo.allotr.xyz` |
| Anahtarların başlangıcı | `alk_live_` |
| Durum | [app.allotr.xyz/status](https://app.allotr.xyz/status) |

| | |
|---|---|
| USDC | [`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`](https://basescan.org/address/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913) |
| USDC imza adı | `USD Coin`, sürüm `2` |
| [SpendController](/tr/docs/spend-controller) | [`0x87e38D6913BbC0597726bc9761687249EB857d7f`](https://basescan.org/address/0x87e38D6913BbC0597726bc9761687249EB857d7f) |
| [SettleGuard](/tr/docs/security#settleguard) | [`0xcE0004350983ad023eD0D259EC9a4EA78991dc66`](https://basescan.org/address/0xcE0004350983ad023eD0D259EC9a4EA78991dc66) |

## Base Sepolia

Test ağı. Aynı servis, değeri olmayan test USDC ile çalışır. Hesaplar, limitler ve anahtarlar gerçek ağdan ayrıdır. Test USDC'sini [Circle'ın musluğundan](https://faucet.circle.com/) alabilirsin.

| | |
|---|---|
| Ağ | `eip155:84532` |
| MCP sunucusu | `https://testnet.allotr.xyz/mcp` |
| Panel | [testnet.allotr.xyz/app](https://testnet.allotr.xyz/app/) |
| Facilitator | `https://facilitator-testnet.allotr.xyz` |
| Kodsuz satış | `https://<name>.testnet.allotrapis.com` |
| Anahtarların başlangıcı | `alk_test_` |

| | |
|---|---|
| USDC | [`0x036CbD53842c5426634e7929541eC2318f3dCF7e`](https://sepolia.basescan.org/address/0x036CbD53842c5426634e7929541eC2318f3dCF7e) |
| USDC imza adı | `USDC`, sürüm `2` |
| [SpendController](/tr/docs/spend-controller) | [`0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F`](https://sepolia.basescan.org/address/0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F) |
| [SettleGuard](/tr/docs/security#settleguard) | [`0x45bbB1ab65E94CA9D4B720Bc0d2B5B77058aF9CD`](https://sepolia.basescan.org/address/0x45bbB1ab65E94CA9D4B720Bc0d2B5B77058aF9CD) |

<div class="note">

USDC'nin imza adı iki ağda farklıdır. Birinden diğerine kopyalarsan bütün imzalar reddedilir.

</div>
