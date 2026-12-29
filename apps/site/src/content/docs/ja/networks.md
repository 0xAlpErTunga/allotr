---
title: "ネットワークとアドレス"
description: "Allotr のすべてのアドレス、コントラクト、ネットワーク ID を、本番の Base とテスト用の Base Sepolia に分けてまとめています。"
---

<div class="note care">

**署名や送金の前に、ここでアドレスを確かめてください。** Allotr が、これらのコントラクトに USDC を直接送るようお願いすることはありません。送ってしまった USDC は取り戻せません。

</div>

## Base

本番のネットワークです。支払いは本物の USDC です。

| | |
|---|---|
| ネットワーク | `eip155:8453` |
| MCP サーバー | `https://app.allotr.xyz/mcp` |
| パネル | [app.allotr.xyz/app](https://app.allotr.xyz/app/) |
| ファシリテーター | `https://facilitator.allotr.xyz` |
| コードなし販売 | `https://<name>.allotrapis.com` |
| デモ API | `https://demo.allotr.xyz` |
| キーの先頭 | `alk_live_` |
| 稼働状況 | [app.allotr.xyz/status](https://app.allotr.xyz/status) |

| | |
|---|---|
| USDC | [`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`](https://basescan.org/address/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913) |
| USDC の署名用の名前 | `USD Coin`、バージョン `2` |
| [SpendController](/ja/docs/spend-controller) | [`0x87e38D6913BbC0597726bc9761687249EB857d7f`](https://basescan.org/address/0x87e38D6913BbC0597726bc9761687249EB857d7f) |
| [SettleGuard](/ja/docs/security#settleguard) | [`0xcE0004350983ad023eD0D259EC9a4EA78991dc66`](https://basescan.org/address/0xcE0004350983ad023eD0D259EC9a4EA78991dc66) |

## Base Sepolia

テストネットワークです。同じサービスが、価値のないテスト用 USDC で動きます。アカウント、上限、キーは本番とは別です。テスト用 USDC は [Circle の Faucet](https://faucet.circle.com/) で入手できます。

| | |
|---|---|
| ネットワーク | `eip155:84532` |
| MCP サーバー | `https://testnet.allotr.xyz/mcp` |
| パネル | [testnet.allotr.xyz/app](https://testnet.allotr.xyz/app/) |
| ファシリテーター | `https://facilitator-testnet.allotr.xyz` |
| コードなし販売 | `https://<name>.testnet.allotrapis.com` |
| キーの先頭 | `alk_test_` |

| | |
|---|---|
| USDC | [`0x036CbD53842c5426634e7929541eC2318f3dCF7e`](https://sepolia.basescan.org/address/0x036CbD53842c5426634e7929541eC2318f3dCF7e) |
| USDC の署名用の名前 | `USDC`、バージョン `2` |
| [SpendController](/ja/docs/spend-controller) | [`0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F`](https://sepolia.basescan.org/address/0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F) |
| [SettleGuard](/ja/docs/security#settleguard) | [`0x45bbB1ab65E94CA9D4B720Bc0d2B5B77058aF9CD`](https://sepolia.basescan.org/address/0x45bbB1ab65E94CA9D4B720Bc0d2B5B77058aF9CD) |

<div class="note">

USDC の署名用の名前は、2 つのネットワークで異なります。片方の名前をもう片方で使うと、署名はすべて拒否されます。

</div>
