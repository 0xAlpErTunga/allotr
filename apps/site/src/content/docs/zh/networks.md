---
title: "网络与地址"
description: "Allotr 的全部地址、合约和网络编号：正式使用在 Base，测试在 Base Sepolia。"
---

<div class="note care">

**签名或转账前，请在这里核对地址。** Allotr 绝不会要求你自己向这些合约转入 USDC。转进去的 USDC 无法取回。

</div>

## Base

正式网络，用真实的 USDC 付款。

| | |
|---|---|
| 网络 | `eip155:8453` |
| MCP 服务器 | `https://app.allotr.xyz/mcp` |
| 面板 | [app.allotr.xyz/app](https://app.allotr.xyz/app/) |
| 结算服务 | `https://facilitator.allotr.xyz` |
| 无代码销售 | `https://<name>.allotrapis.com` |
| 示例 API | `https://demo.allotr.xyz` |
| 密钥前缀 | `alk_live_` |
| 运行状态 | [app.allotr.xyz/status](https://app.allotr.xyz/status) |

| | |
|---|---|
| USDC | [`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`](https://basescan.org/address/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913) |
| USDC 签名名称 | `USD Coin`，版本 `2` |
| [SpendController](/zh/docs/spend-controller) | [`0x87e38D6913BbC0597726bc9761687249EB857d7f`](https://basescan.org/address/0x87e38D6913BbC0597726bc9761687249EB857d7f) |
| [SettleGuard](/zh/docs/security#settleguard) | [`0xcE0004350983ad023eD0D259EC9a4EA78991dc66`](https://basescan.org/address/0xcE0004350983ad023eD0D259EC9a4EA78991dc66) |

## Base Sepolia

测试网络。服务与正式网络相同，但使用没有价值的测试 USDC。账户、限额和密钥都与正式网络分开。测试 USDC 可从 [Circle 水龙头](https://faucet.circle.com/)领取。

| | |
|---|---|
| 网络 | `eip155:84532` |
| MCP 服务器 | `https://testnet.allotr.xyz/mcp` |
| 面板 | [testnet.allotr.xyz/app](https://testnet.allotr.xyz/app/) |
| 结算服务 | `https://facilitator-testnet.allotr.xyz` |
| 无代码销售 | `https://<name>.testnet.allotrapis.com` |
| 密钥前缀 | `alk_test_` |

| | |
|---|---|
| USDC | [`0x036CbD53842c5426634e7929541eC2318f3dCF7e`](https://sepolia.basescan.org/address/0x036CbD53842c5426634e7929541eC2318f3dCF7e) |
| USDC 签名名称 | `USDC`，版本 `2` |
| [SpendController](/zh/docs/spend-controller) | [`0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F`](https://sepolia.basescan.org/address/0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F) |
| [SettleGuard](/zh/docs/security#settleguard) | [`0x45bbB1ab65E94CA9D4B720Bc0d2B5B77058aF9CD`](https://sepolia.basescan.org/address/0x45bbB1ab65E94CA9D4B720Bc0d2B5B77058aF9CD) |

<div class="note">

两个网络的 USDC 签名名称不同。如果用错了网络的名称，所有签名都会被拒绝。

</div>
