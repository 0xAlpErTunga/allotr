---
title: "네트워크와 주소"
description: "Allotr의 모든 주소, 컨트랙트, 네트워크 ID. 실제 결제는 Base, 테스트는 Base Sepolia에서 해요."
---

<div class="note care">

**서명하거나 보내기 전에 여기서 주소를 확인하세요.** Allotr는 이 컨트랙트로 USDC를 직접 보내 달라고 절대 요청하지 않아요. 그곳으로 보낸 USDC는 되찾을 수 없어요.

</div>

## Base

실제 네트워크예요. 진짜 USDC로 결제해요.

| | |
|---|---|
| 네트워크 | `eip155:8453` |
| MCP 서버 | `https://app.allotr.xyz/mcp` |
| 패널 | [app.allotr.xyz/app](https://app.allotr.xyz/app/) |
| 퍼실리테이터 | `https://facilitator.allotr.xyz` |
| 코드 없이 판매 | `https://<name>.allotrapis.com` |
| 데모 API | `https://demo.allotr.xyz` |
| 키 앞부분 | `alk_live_` |
| 상태 | [app.allotr.xyz/status](https://app.allotr.xyz/status) |

| | |
|---|---|
| USDC | [`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`](https://basescan.org/address/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913) |
| USDC 서명 이름 | `USD Coin`, 버전 `2` |
| [SpendController](/ko/docs/spend-controller) | [`0x87e38D6913BbC0597726bc9761687249EB857d7f`](https://basescan.org/address/0x87e38D6913BbC0597726bc9761687249EB857d7f) |
| [SettleGuard](/ko/docs/security#settleguard) | [`0xcE0004350983ad023eD0D259EC9a4EA78991dc66`](https://basescan.org/address/0xcE0004350983ad023eD0D259EC9a4EA78991dc66) |

## Base Sepolia

테스트 네트워크예요. 같은 서비스가 실제 가치가 없는 테스트 USDC로 돌아가요. 계정, 한도, 키는 실제 네트워크와 별개예요. 테스트 USDC는 [Circle 파우셋](https://faucet.circle.com/)에서 받을 수 있어요.

| | |
|---|---|
| 네트워크 | `eip155:84532` |
| MCP 서버 | `https://testnet.allotr.xyz/mcp` |
| 패널 | [testnet.allotr.xyz/app](https://testnet.allotr.xyz/app/) |
| 퍼실리테이터 | `https://facilitator-testnet.allotr.xyz` |
| 코드 없이 판매 | `https://<name>.testnet.allotrapis.com` |
| 키 앞부분 | `alk_test_` |

| | |
|---|---|
| USDC | [`0x036CbD53842c5426634e7929541eC2318f3dCF7e`](https://sepolia.basescan.org/address/0x036CbD53842c5426634e7929541eC2318f3dCF7e) |
| USDC 서명 이름 | `USDC`, 버전 `2` |
| [SpendController](/ko/docs/spend-controller) | [`0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F`](https://sepolia.basescan.org/address/0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F) |
| [SettleGuard](/ko/docs/security#settleguard) | [`0x45bbB1ab65E94CA9D4B720Bc0d2B5B77058aF9CD`](https://sepolia.basescan.org/address/0x45bbB1ab65E94CA9D4B720Bc0d2B5B77058aF9CD) |

<div class="note">

USDC 서명 이름은 두 네트워크가 서로 달라요. 한쪽 이름을 다른 쪽에서 쓰면 모든 서명이 거부돼요.

</div>
