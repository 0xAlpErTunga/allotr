---
title: "Networks and addresses"
description: "Every Allotr address, contract and network id, for real use on Base and for testing on Base Sepolia."
---

<div class="note care">

**Check an address here before you sign or send.** Allotr never asks you to send USDC to one of these contracts yourself. USDC sent to them can't be recovered.

</div>

## Base

The real network. Payments use real USDC.

| | |
|---|---|
| Network | `eip155:8453` |
| MCP server | `https://app.allotr.xyz/mcp` |
| Panel | [app.allotr.xyz/app](https://app.allotr.xyz/app/) |
| Facilitator | `https://facilitator.allotr.xyz` |
| Selling without code | `https://<name>.allotrapis.com` |
| Sample API | `https://demo.allotr.xyz` |
| Keys start with | `alk_live_` |
| Status | [app.allotr.xyz/status](https://app.allotr.xyz/status) |

| | |
|---|---|
| USDC | [`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`](https://basescan.org/address/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913) |
| USDC signing name | `USD Coin`, version `2` |
| [SpendController](/docs/spend-controller) | [`0x87e38D6913BbC0597726bc9761687249EB857d7f`](https://basescan.org/address/0x87e38D6913BbC0597726bc9761687249EB857d7f) |
| [SettleGuard](/docs/security#settleguard) | [`0xcE0004350983ad023eD0D259EC9a4EA78991dc66`](https://basescan.org/address/0xcE0004350983ad023eD0D259EC9a4EA78991dc66) |

## Base Sepolia

The test network. It runs the same service with test USDC, which has no value. Accounts, limits and keys are separate from the real network. You can get test USDC from [Circle's faucet](https://faucet.circle.com/).

| | |
|---|---|
| Network | `eip155:84532` |
| MCP server | `https://testnet.allotr.xyz/mcp` |
| Panel | [testnet.allotr.xyz/app](https://testnet.allotr.xyz/app/) |
| Facilitator | `https://facilitator-testnet.allotr.xyz` |
| Selling without code | `https://<name>.testnet.allotrapis.com` |
| Keys start with | `alk_test_` |

| | |
|---|---|
| USDC | [`0x036CbD53842c5426634e7929541eC2318f3dCF7e`](https://sepolia.basescan.org/address/0x036CbD53842c5426634e7929541eC2318f3dCF7e) |
| USDC signing name | `USDC`, version `2` |
| [SpendController](/docs/spend-controller) | [`0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F`](https://sepolia.basescan.org/address/0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F) |
| [SettleGuard](/docs/security#settleguard) | [`0x45bbB1ab65E94CA9D4B720Bc0d2B5B77058aF9CD`](https://sepolia.basescan.org/address/0x45bbB1ab65E94CA9D4B720Bc0d2B5B77058aF9CD) |

<div class="note">

The USDC signing name differs between the two networks. If you copy it from one to the other, every signature will be refused.

</div>
