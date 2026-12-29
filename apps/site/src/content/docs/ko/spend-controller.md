---
title: "SpendController 컨트랙트"
description: "Allotr에서 체인에 있는 부분: 권한, 한도, 충전, 철회, 서명 메시지, 이벤트, 오류, 가스."
---

SpendController는 에이전트가 예산을 넘지 못하게 하는 스마트 컨트랙트예요. 사용자는 이 컨트랙트로 자기 암호화폐 지갑의 USDC를 쓸 권한을 AI 에이전트에게 줄 수 있어요. 권한에는 한도가 있고, 언제든 철회할 수 있으며, 권한 아래에 하위 권한을 둘 수도 있어요. **컨트랙트는 토큰을 절대 보관하지 않아요:** 충전할 때 돈은 소유자의 지갑에서 에이전트의 주소로 바로 옮겨져요.

| | |
|---|---|
| 네트워크 | Base (`eip155:8453`) |
| 주소 | [`0x87e38D6913BbC0597726bc9761687249EB857d7f`](https://basescan.org/address/0x87e38D6913BbC0597726bc9761687249EB857d7f) |
| 토큰 | USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| 컴파일러 | Solidity 0.8.30, OpenZeppelin Contracts v5 |
| EIP-712 도메인 | 이름 `Allotr SpendController`, 버전 `1`, chain id `8453`, 검증 컨트랙트 = 위의 주소 |
| 라이선스 | Apache-2.0 |
| 테스트 네트워크 | Base Sepolia (`eip155:84532`): [`0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F`](https://sepolia.basescan.org/address/0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F), Circle 테스트 USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e`, chain id `84532` |

<div class="note care">

**이 주소로 돈을 보내지 마세요.** 컨트랙트에는 돈을 꺼내는 기능도, 대신 꺼내 줄 관리자도 없어요. 여기로 보낸 USDC나 다른 토큰은 되찾을 수 없어요. 한도를 줄 때는 돈을 보낼 필요가 없고, 돈은 내 지갑에 그대로 있어요.

</div>

> 네트워크마다 컨트랙트 주소가 하나 있고, 모든 사용자가 그 주소를 함께 써요. 사용자가 직접 배포할 것은 없어요. 컨트랙트에는 **소유자, 관리자, 일시 정지, 업그레이드 기능이 없어서**, 주소를 함께 써도 우리가 내 돈을 마음대로 할 수 없어요. 새 버전은 새 주소로 배포돼요. 원하면 누구나 자기 복사본을 배포할 수 있어요.

---

## 설계 요약

- **한도는 체인에서 지켜져요:** 기간별 한도(예: 하루), 총한도, 만료일이 있어요. 만료일은 필수이고, 두 한도 중 적어도 하나는 정해야 해요. Allotr
  패널은 항상 둘 다 정해요(총한도 = 예산).
- **돈은 소유자의 지갑에 남아 있어요:** 소유자는 컨트랙트에 USDC allowance를 줘요(`approve` 또는 EIP-2612 `permit`). 충전은
  `transferFrom(owner, agent, amount)`를 호출하고, 컨트랙트에는 아무것도 남지 않아요.
- **계층:** 권한에서 허용했다면(`canDelegate`) 에이전트가 다른 에이전트에게 범위가 더 좁은 하위 권한을 만들어 줄 수 있어요. 루트를 포함해 4단계까지 가능해요. 하위 권한으로 충전한 금액은 그 위 모든 권한의 한도에도 반영돼요.
- **ETH가 필요 없어요:** 모든 작업은 서명(EIP-712)으로도 할 수 있고, 서명된 작업은 relay를 비롯해 누구나 대신 보낼 수 있어요. 서명에는 순서와 상관없는 무작위 32바이트 nonce(EIP-3009와 같은 방식)와 기한이 들어가요.
- **보내는 쪽을 위한 선택적 수수료:** 서명한 작업에는 수수료와 수수료 수령인을 넣을 수 있어요. 둘 다 서명에 포함돼서, 작업을 대신 보내는 쪽이 바꿀 수 없어요. 수수료는 소유자의 지갑에서 수령인에게 바로 가요. 컨트랙트가 수수료율을
  정하지는 않아요. 서명한 금액이 그대로 수수료이고, `amount + fee`는 권한의 한도를 넘을 수 없어요. 작업을 직접 보내면 수수료가 없어요.

---

## 권한

```solidity
struct GrantParams {
    address agent;       // the only recipient of top-ups, and the address that signs top-up requests
    uint96  periodLimit; // most per period (0 = no period limit)
    uint32  period;      // period length in seconds (required if periodLimit is set)
    uint96  totalLimit;  // most over the grant's life (0 = no total limit)
    uint40  expiry;      // the grant stops working after this time (required)
    bool    canDelegate; // may the agent create sub-grants
}
```

권한마다 컨트랙트에 저장되는 상태에는 `owner`, `token`, `parent`(루트 권한이면 0), `depth`, `spent`, `spentInPeriod`, `periodStart`,
`revoked`도 있어요. 권한 번호는 1부터 시작해요.

**기간**은 권한을 만든 시각부터 일정한 길이로 나눈 고정 구간이에요. '최근 24시간'처럼 계속 움직이는 구간이 아니에요. 새 구간이 시작되면 그 기간에 쓴 금액이 0으로 초기화돼요.

**하위 권한 규칙:** 부모 권한에 정해진 한도라면 하위 권한의 한도는 그보다 클 수 없고, 만료일도 부모보다 늦을 수 없어요. 하위 권한에서 한도 하나를 생략하는 건 가능해요(예: 부모는 "하루 1", 하위 권한은 "총 0.10"만). 충전할 때마다 루트까지 이어진 모든 권한을 확인하므로, 생략해도 부모의 한도는 그대로 적용돼요.

---

## 함수

### 권한 만들기

| 함수 | 호출하는 쪽 | 참고 |
|---|---|---|
| `createGrant(token, p)` | 소유자 | 호출한 쪽의 지갑에서 돈이 나가는 루트 권한을 만들어요. 컨트랙트에 줄 USDC allowance는 따로 설정해야 해요. |
| `createGrantWithSig(owner, token, p, fee, feeRecipient, nonce, deadline, sig)` | 누구나(소유자의 서명과 함께) | |
| `createGrantWithPermit(owner, token, p, fee, feeRecipient, nonce, deadline, sig, permit)` | 누구나(소유자의 서명과 함께) | USDC `permit` + 권한 + 수수료를 한 거래로 처리해요. 패널이 쓰는 방식이에요. 소유자는 `CreateGrantWithPermit`에 서명하고, 여기에는 permit의 값, 기한, 토큰 nonce도 들어 있어요. 실행 후 allowance가 permit 값보다 낮거나 그 permit이 쓰이지 않았다면 호출 전체가 취소(revert)돼요. |
| `createSubGrant(parentId, p)` | 부모 권한의 에이전트 | 부모에 `canDelegate`가 있어야 해요. |
| `createSubGrantWithSig(parentId, p, fee, feeRecipient, nonce, deadline, sig)` | 누구나(부모 에이전트의 서명과 함께) | 수수료는 부모를 비롯한 상위 권한의 한도에 반영돼요. |

루트 권한의 수수료는 그 한도에 반영되지 않아요(소유자가 서명하고 allowance에서 나가니까요). 하위 권한의 수수료는 부모의
한도에 반영돼요. 에이전트가 자기 한도를 넘겨 소유자의 돈을 수수료로 쓰지 못하게 하기 위해서예요.

### 충전

| 함수 | 호출하는 쪽 | 참고 |
|---|---|---|
| `topUp(grantId, amount)` | 권한의 에이전트 | `amount`를 소유자의 지갑에서 에이전트에게 옮겨요. |
| `topUpWithSig(grantId, amount, fee, feeRecipient, nonce, deadline, sig)` | 누구나(에이전트의 서명과 함께) | 돈을 받는 쪽은 항상 권한의 에이전트라서, 거래를 대신 보내는 쪽이 돈을 다른 곳으로 돌릴 수 없어요. `amount + fee`가 한도에 반영돼요. |

충전할 때마다 해당 권한부터 루트까지 올라가며 확인해요. 모든 단계의 권한이 유효해야 하고(철회되거나 만료되지 않은 상태), 두 한도 모두 그만큼 남아 있어야 해요. 하나라도 맞지 않으면 거래 전체가 취소(revert)돼요. 상태는 송금 전에 갱신되고, 함수는 재진입 공격으로부터 보호돼요.

### 철회

| 함수 | 호출하는 쪽 | 참고 |
|---|---|---|
| `revoke(grantId)` | 소유자, 권한의 에이전트, 또는 그 위 권한의 에이전트 | 되돌릴 수 없어요. 이미 철회한 권한을 다시 철회해도 아무 일도 일어나지 않아요. |
| `revokeWithSig(grantId, signer, nonce, deadline, sig)` | 누구나(철회할 수 있는 서명자의 서명과 함께) | 철회에는 수수료가 붙지 않아요. |
| `invalidateNonce(nonce)` | 어느 서명자든 | 건네줬지만 아직 체인에 보내지 않은 서명을 무효로 만들어요. |

철회한 권한의 하위 권한까지 하나씩 철회할 필요는 없어요. 충전할 때마다 루트까지 이어진 모든 권한을 확인하므로 하위 권한도 함께 작동을 멈춰요.

### 읽기

| 함수 | 돌려주는 것 |
|---|---|
| `getGrant(grantId)` | 저장된 권한 |
| `available(grantId)` | 루트까지 모든 권한을 확인했을 때 지금 충전할 수 있는 최대 금액(철회·만료면 0). 소유자의 잔액과 allowance는 반영하지 않으니 토큰 컨트랙트에서 읽으세요. |
| `grantCount()` | 가장 최근 권한 번호 |
| `nonceUsed(signer, nonce)` | nonce를 이미 썼는지 여부 |
| `domainSeparator()` | EIP-712 도메인 구분자 |
| `MAX_DEPTH()` | 4 |

---

## 서명 메시지 (EIP-712)

```
CreateGrant(address owner,address token,address agent,uint96 periodLimit,uint32 period,uint96 totalLimit,uint40 expiry,bool canDelegate,uint256 fee,address feeRecipient,bytes32 nonce,uint256 deadline)
CreateGrantWithPermit(address owner,address token,address agent,uint96 periodLimit,uint32 period,uint96 totalLimit,uint40 expiry,bool canDelegate,uint256 fee,address feeRecipient,uint256 permitValue,uint256 permitDeadline,uint256 permitNonce,bytes32 nonce,uint256 deadline)
CreateSubGrant(uint256 parentId,address agent,uint96 periodLimit,uint32 period,uint96 totalLimit,uint40 expiry,bool canDelegate,uint256 fee,address feeRecipient,bytes32 nonce,uint256 deadline)
TopUp(uint256 grantId,uint256 amount,uint256 fee,address feeRecipient,bytes32 nonce,uint256 deadline)
Revoke(uint256 grantId,address signer,bytes32 nonce,uint256 deadline)
```

일반 계정(ECDSA)과 스마트 계정(ERC-1271, EIP-7702로 업그레이드한 계정 포함)의 서명을 모두 지원해요. 기한이 지났거나 이미 쓴 nonce라면 서명이 거부돼요.

---

## 이벤트

| 이벤트 | 언제 |
|---|---|
| `GrantCreated(grantId, parentId, owner, agent, token, periodLimit, period, totalLimit, expiry, canDelegate)` | 권한이나 하위 권한이 만들어졌을 때 |
| `ToppedUp(grantId, agent, amount)` | 돈이 에이전트에게 옮겨졌을 때 |
| `FeePaid(grantId, recipient, fee)` | 수수료를 냈을 때 |
| `Revoked(grantId, by)` | 권한이 철회됐을 때 |
| `NonceInvalidated(signer, nonce)` | 서명이 무효가 됐을 때 |

패널에 보이는 권한 정보는 모두 체인에서 오기 때문에, 누구나 블록 탐색기에서 같은 데이터를 확인할 수 있어요. 블록 탐색기에서 권한을 철회하는 방법은 [Allotr 없이 권한 중지하기](/ko/docs/troubleshooting#allotr-없이-권한-중지하기)에 있어요.

## 오류

| 오류 | 뜻 |
|---|---|
| `InvalidParams(reason)` | 매개변수가 잘못됨(에이전트, 만료, 기간, 한도 없음, 토큰, 수수료 수령인, permit) |
| `UnknownGrant(id)` | 그런 권한이 없음 |
| `GrantInactive(id)` | 루트까지 이어진 권한 중 하나가 철회됐거나 만료됨 |
| `NotAuthorized()` | 호출한 쪽이나 서명자에게 이 작업을 할 자격이 없음 |
| `NotDelegable(parentId)` | 부모 권한이 하위 권한을 허용하지 않음 |
| `MaxDepthExceeded()` | 4단계 초과 |
| `ExceedsParent(field)` | 하위 권한의 범위가 부모보다 넓음 |
| `PeriodLimitExceeded(id, available)` / `TotalLimitExceeded(id, available)` | 금액이 남은 한도를 넘음. 얼마까지 가능한지는 `available`에 나와요 |
| `ZeroAmount()` | 충전 금액이 0임 |
| `SignatureExpired()` / `NonceAlreadyUsed()` / `InvalidSignature()` | 서명이 만료됐거나, 이미 쓴 nonce이거나, 서명이 올바르지 않음 |

---

## 가스

Base Sepolia(실제)와 테스트(`--isolate`)에서 측정한 값이에요:

| 작업 | 가스 |
|---|---|
| `createGrantWithPermit` (permit + 권한 + 수수료, 패널이 보내는 것) | 실제 ~264k |
| 수수료가 있는 `topUpWithSig` | 실제 ~122k (테스트 ~102k) |
| `topUpWithSig`, 에이전트가 처음 받는 USDC | 실제 ~124k |
| 에이전트가 직접 보내는 `topUp` | 테스트 ~59k |
| 4단계 체인의 맨 아래에서 하는 충전 | 테스트 ~137k |
| `revokeWithSig` | 실제 ~69k |

참고로 에이전트가 판매자에게 하는 결제(일반 EIP-3009)에는 가스가 약 86k 들어요.

---

## allowance와 패널

USDC `permit`은 allowance를 기존 값에 더하지 않고 새 값으로 덮어써요. 그래서 권한을 만들 때 패널은 활성 상태인 모든 루트 권한의 남은 금액(총한도 − 쓴 금액)에 새 권한의 예산과 수수료를 더한 만큼 allowance를 요청해요. 이 값은 서명하는 순간 체인에서 읽어 와요. 철회한 권한은 계산에 넣지 않아서 시간이 지나도 allowance가 불어나지 않아요. allowance는 모든 권한이 함께 나눠 쓰기 때문에, 패널은 항상 총한도를 예산과 같게 정해요.

## 테스트

컨트랙트에는 Foundry로 작성한 단위 테스트, 퍼즈 테스트, 불변 조건 테스트가 있어요. 또 Base Sepolia에서 실제 테스트 USDC로 permit → 서명한 권한 → 서명한 충전 → 한도 도달 → 철회까지 이어지는 데모도 실행해요. 소스 코드는 Apache-2.0으로
[GitHub](https://github.com/0xAlpErTunga/allotr/tree/main/contracts)에 있고 Basescan과 Sourcify에서 검증돼 있어요.
