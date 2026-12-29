---
title: "Netzwerke und Adressen"
description: "Alle Adressen, Verträge und Netzwerk-IDs von Allotr: Base für den echten Einsatz, Base Sepolia zum Testen."
---

<div class="note care">

**Prüf eine Adresse hier, bevor du signierst oder sendest.** Allotr bittet dich nie, selbst USDC an einen dieser Verträge zu senden. USDC, die dort landen, sind verloren.

</div>

## Base

Das echte Netzwerk. Bezahlt wird mit echten USDC.

| | |
|---|---|
| Netzwerk | `eip155:8453` |
| MCP-Server | `https://app.allotr.xyz/mcp` |
| Panel | [app.allotr.xyz/app](https://app.allotr.xyz/app/) |
| Facilitator | `https://facilitator.allotr.xyz` |
| Verkauf ohne Code | `https://<name>.allotrapis.com` |
| Beispiel-API | `https://demo.allotr.xyz` |
| Schlüssel beginnen mit | `alk_live_` |
| Status | [app.allotr.xyz/status](https://app.allotr.xyz/status) |

| | |
|---|---|
| USDC | [`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`](https://basescan.org/address/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913) |
| USDC-Signaturname | `USD Coin`, Version `2` |
| [SpendController](/de/docs/spend-controller) | [`0x87e38D6913BbC0597726bc9761687249EB857d7f`](https://basescan.org/address/0x87e38D6913BbC0597726bc9761687249EB857d7f) |
| [SettleGuard](/de/docs/security#settleguard) | [`0xcE0004350983ad023eD0D259EC9a4EA78991dc66`](https://basescan.org/address/0xcE0004350983ad023eD0D259EC9a4EA78991dc66) |

## Base Sepolia

Das Testnetz. Dort läuft derselbe Dienst mit Test-USDC ohne Wert. Konten, Limits und Schlüssel sind vom echten Netzwerk getrennt. Test-USDC gibt es im [Faucet von Circle](https://faucet.circle.com/).

| | |
|---|---|
| Netzwerk | `eip155:84532` |
| MCP-Server | `https://testnet.allotr.xyz/mcp` |
| Panel | [testnet.allotr.xyz/app](https://testnet.allotr.xyz/app/) |
| Facilitator | `https://facilitator-testnet.allotr.xyz` |
| Verkauf ohne Code | `https://<name>.testnet.allotrapis.com` |
| Schlüssel beginnen mit | `alk_test_` |

| | |
|---|---|
| USDC | [`0x036CbD53842c5426634e7929541eC2318f3dCF7e`](https://sepolia.basescan.org/address/0x036CbD53842c5426634e7929541eC2318f3dCF7e) |
| USDC-Signaturname | `USDC`, Version `2` |
| [SpendController](/de/docs/spend-controller) | [`0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F`](https://sepolia.basescan.org/address/0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F) |
| [SettleGuard](/de/docs/security#settleguard) | [`0x45bbB1ab65E94CA9D4B720Bc0d2B5B77058aF9CD`](https://sepolia.basescan.org/address/0x45bbB1ab65E94CA9D4B720Bc0d2B5B77058aF9CD) |

<div class="note">

Der Signaturname von USDC ist in beiden Netzwerken verschieden. Übernimmst du ihn vom einen ins andere, wird jede Signatur abgelehnt.

</div>
