---
title: "Redes y direcciones"
description: "Todas las direcciones, contratos e identificadores de red de Allotr: Base para uso real y Base Sepolia para pruebas."
---

<div class="note care">

**Comprueba aquí la dirección antes de firmar o enviar nada.** Allotr nunca te pedirá que envíes USDC por tu cuenta a uno de estos contratos. Los USDC que se envían allí no se pueden recuperar.

</div>

## Base

La red real. Los pagos usan USDC de verdad.

| | |
|---|---|
| Red | `eip155:8453` |
| Servidor MCP | `https://app.allotr.xyz/mcp` |
| Panel | [app.allotr.xyz/app](https://app.allotr.xyz/app/) |
| Facilitador | `https://facilitator.allotr.xyz` |
| Venta sin código | `https://<name>.allotrapis.com` |
| API de ejemplo | `https://demo.allotr.xyz` |
| Las claves empiezan por | `alk_live_` |
| Estado | [app.allotr.xyz/status](https://app.allotr.xyz/status) |

| | |
|---|---|
| USDC | [`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`](https://basescan.org/address/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913) |
| Nombre de firma de USDC | `USD Coin`, versión `2` |
| [SpendController](/es/docs/spend-controller) | [`0x87e38D6913BbC0597726bc9761687249EB857d7f`](https://basescan.org/address/0x87e38D6913BbC0597726bc9761687249EB857d7f) |
| [SettleGuard](/es/docs/security#settleguard) | [`0xcE0004350983ad023eD0D259EC9a4EA78991dc66`](https://basescan.org/address/0xcE0004350983ad023eD0D259EC9a4EA78991dc66) |

## Base Sepolia

La red de pruebas. Es el mismo servicio, pero con USDC de prueba, que no tienen valor. Cuentas, límites y claves son independientes de la red real. Puedes conseguir USDC de prueba en el [faucet de Circle](https://faucet.circle.com/).

| | |
|---|---|
| Red | `eip155:84532` |
| Servidor MCP | `https://testnet.allotr.xyz/mcp` |
| Panel | [testnet.allotr.xyz/app](https://testnet.allotr.xyz/app/) |
| Facilitador | `https://facilitator-testnet.allotr.xyz` |
| Venta sin código | `https://<name>.testnet.allotrapis.com` |
| Las claves empiezan por | `alk_test_` |

| | |
|---|---|
| USDC | [`0x036CbD53842c5426634e7929541eC2318f3dCF7e`](https://sepolia.basescan.org/address/0x036CbD53842c5426634e7929541eC2318f3dCF7e) |
| Nombre de firma de USDC | `USDC`, versión `2` |
| [SpendController](/es/docs/spend-controller) | [`0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F`](https://sepolia.basescan.org/address/0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F) |
| [SettleGuard](/es/docs/security#settleguard) | [`0x45bbB1ab65E94CA9D4B720Bc0d2B5B77058aF9CD`](https://sepolia.basescan.org/address/0x45bbB1ab65E94CA9D4B720Bc0d2B5B77058aF9CD) |

<div class="note">

El nombre de firma de USDC es distinto en cada red. Si lo copias de una a otra, se rechazan todas las firmas.

</div>
