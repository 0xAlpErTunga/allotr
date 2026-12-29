---
title: "Сети и адреса"
description: "Все адреса, контракты и идентификаторы сетей Allotr: Base для реальной работы и Base Sepolia для тестов."
---

<div class="note care">

**Сверьте адрес здесь, прежде чем подписывать или отправлять.** Allotr никогда не попросит вас самостоятельно отправлять USDC на эти контракты. Отправленные туда USDC вернуть нельзя.

</div>

## Base

Основная сеть. Платежи идут в настоящих USDC.

| | |
|---|---|
| Сеть | `eip155:8453` |
| MCP-сервер | `https://app.allotr.xyz/mcp` |
| Панель | [app.allotr.xyz/app](https://app.allotr.xyz/app/) |
| Фасилитатор | `https://facilitator.allotr.xyz` |
| Продажа без кода | `https://<name>.allotrapis.com` |
| Демо-API | `https://demo.allotr.xyz` |
| Ключи начинаются с | `alk_live_` |
| Статус сервисов | [app.allotr.xyz/status](https://app.allotr.xyz/status) |

| | |
|---|---|
| USDC | [`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`](https://basescan.org/address/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913) |
| Имя USDC для подписи | `USD Coin`, версия `2` |
| [SpendController](/ru/docs/spend-controller) | [`0x87e38D6913BbC0597726bc9761687249EB857d7f`](https://basescan.org/address/0x87e38D6913BbC0597726bc9761687249EB857d7f) |
| [SettleGuard](/ru/docs/security#settleguard) | [`0xcE0004350983ad023eD0D259EC9a4EA78991dc66`](https://basescan.org/address/0xcE0004350983ad023eD0D259EC9a4EA78991dc66) |

## Base Sepolia

Тестовая сеть. Тот же сервис с тестовыми USDC, которые ничего не стоят. Аккаунты, лимиты и ключи здесь отдельные, с основной сетью они не связаны. Тестовые USDC можно получить через [кран Circle](https://faucet.circle.com/).

| | |
|---|---|
| Сеть | `eip155:84532` |
| MCP-сервер | `https://testnet.allotr.xyz/mcp` |
| Панель | [testnet.allotr.xyz/app](https://testnet.allotr.xyz/app/) |
| Фасилитатор | `https://facilitator-testnet.allotr.xyz` |
| Продажа без кода | `https://<name>.testnet.allotrapis.com` |
| Ключи начинаются с | `alk_test_` |

| | |
|---|---|
| USDC | [`0x036CbD53842c5426634e7929541eC2318f3dCF7e`](https://sepolia.basescan.org/address/0x036CbD53842c5426634e7929541eC2318f3dCF7e) |
| Имя USDC для подписи | `USDC`, версия `2` |
| [SpendController](/ru/docs/spend-controller) | [`0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F`](https://sepolia.basescan.org/address/0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F) |
| [SettleGuard](/ru/docs/security#settleguard) | [`0x45bbB1ab65E94CA9D4B720Bc0d2B5B77058aF9CD`](https://sepolia.basescan.org/address/0x45bbB1ab65E94CA9D4B720Bc0d2B5B77058aF9CD) |

<div class="note">

Имя USDC для подписи в двух сетях разное. Если перенести его из одной в другую, все подписи будут отклонены.

</div>
