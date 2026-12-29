---
title: "오류와 제한"
description: "퍼실리테이터의 응답이 무슨 뜻인지, 결과를 보내도 되는지, 언제 다시 요청해야 하는지 설명해요."
---

결제가 유효하지 않아도 HTTP 오류로 응답하지 않아요. `/verify`와 `/settle`은 **200**으로 응답하고, 결과는 본문에 있어요.

- `/verify`: `isValid`. false면 `invalidReason`도 있어요.
- `/settle`: `success`. false면 `errorReason`도 있어요.

<div class="note care">

**`success`가 `true`일 때만 결과를 보내세요.** 작업을 마쳤더라도 결제가 실패했다면 결과를 보내지 마세요.

</div>

<a id="again"></a>

## 다시 요청하기

다음 응답을 받아도 결제는 아직 유효할 수 있어요. 같은 요청을 다시 보내세요.

- **`settlement_pending`**: 거래를 전송했지만 아직 확정되지 않았어요. 거래 해시는 `transaction`에 있어요. 몇 초 뒤에 같은
  `/settle` 요청을 다시 보내세요.
- **`settlement_in_progress`**: 결제를 정산하는 중이거나 아직 전송하지 못했어요. 몇 초 뒤에 같은 요청을 다시 보내세요. `/verify`에서도 이 응답이 올 수 있는데, 그때는 작업을 시작하기 전에 다시 요청하세요. 이유는 메시지 필드(`errorMessage`, `/verify`에서는 `invalidMessage`)에 있어요.
- **`unexpected_verify_error`** 또는 **`unexpected_settle_error`**: 체인을 읽지 못하는 등의 이유로 결과를 확인하지 못했어요. 전송된 거래는 없어요. 잠시 뒤에 같은 결제로 다시 시도할 수 있어요.
- **`invalid_exact_evm_facilitator_insufficient_balance`**: 우리 쪽에 생긴 문제이고 결제에는 이상이 없어요. 잠시 뒤에 다시 시도하세요.

`/settle` 요청은 여러 번 보내도 안전해요. 서명된 결제 하나로는 돈이 한 번만 옮겨지고, 수수료도 한 번만 내요.

<a id="refused"></a>

## 결제가 거부됨

- **`address_not_allowed`**: 구매자의 주소나 내 주소가 제재 목록에 있어요. 결과를 보내지 마세요. 다시 요청해도 응답은 같아요.
- **`insufficient_funds`**: 구매자의 USDC가 모자라요. 다시 402로 응답하세요.
- **`invalid_exact_evm_payload_authorization_valid_before`**: 서명한 결제가 만료됐어요. 다시 402로 응답하세요. 작업이 오래
  걸리면 `maxTimeoutSeconds`를 늘리세요.
- **`invalid_exact_evm_payload_authorization_value_mismatch`** 또는 **`invalid_exact_evm_payload_recipient_mismatch`**: 금액이나 주소가 요구한 것과 달라요. 결과를 보내지 말고, `/verify`와 `/settle`에 같은 결제 조건을 보내고 있는지 확인하세요.
- **`invalid_exact_evm_nonce_already_used`** 또는 **`duplicate_settlement`**: 이 결제는 이전 요청에서 이미 정산됐어요. 결과를 두 번 보내지 마세요.
- **`invalid_exact_evm_smart_wallet_unsupported`** 또는 **`invalid_exact_evm_unsupported_signature`**: 구매자가 스마트 지갑으로 결제하려고 했어요. 스마트 지갑 결제는 아직 정산할 수 없어서 일반 지갑으로 결제해야 해요.

<a id="http"></a>

## HTTP 오류

결제가 아니라 요청 자체에 관한 오류예요.

| 코드 | `error` | 뜻 | 할 일 |
|---|---|---|---|
| 400 | — | 본문이 잘못됨(`x402Version`, `paymentPayload`, `paymentRequirements` 중 하나가 없음) | 요청을 고치세요 |
| 401 | `api_key_required` | `/settle`에 키가 없거나, 키가 유효하지 않거나 철회됨 | 패널에서 키를 만들거나 확인하세요 |
| 402 | `fee_credit_insufficient` | 수수료 크레딧 부족: 수수료 권한이 없거나, 남은 금액이 모자라거나, 미납 상한에 도달함 | `message` 필드를 확인하고, 패널에서 새 권한을 주세요(설정 단계, 1번). 미납 상한 때문이라면 다음 징수 뒤에 풀려요 |
| 403 | `pay_to_not_allowed` | `payTo`가 허용된 주소가 아님 | 패널에서 주소를 추가하세요(설정 단계, 3번) |
| 403 | `region_blocked` | 계정이 일주일 넘게 [서비스하지 않는 국가](/ko/docs/troubleshooting#countries)에서 사용됨 | 다른 국가에서 패널을 여세요 |
| 413 | — | 본문이 16 KB보다 큼 | — |
| 429 | `rate_limited` | 요청 제한. `Retry-After` 헤더에 적힌 시간만큼 기다리세요 | — |
| 500 | `internal_error` | 예상치 못한 오류 | 다시 시도하세요. 계속되면 알려 주세요 |
| 503 | `sanctions_unavailable` | 지금 제재 목록을 확인할 수 없음 | 1분 뒤에 다시 시도하세요 |

<a id="limits"></a>

## 요청 제한

`/verify`, `/supported`, `/pricing`은 IP마다 분당 120건까지 요청할 수 있어요. 정산은 키마다 초당 10건, 분당 300건까지예요(구매자 한 명은 최대 약 8건과 240건). 유효하지 않은 키로는 IP마다 분당 30번까지만 요청할 수 있어요. `/verify`에도 키를 함께 보내세요. 그러면 `/settle`과 같은 제한이 적용되고, 우리가 정산할 수 없는 결제(허용되지 않은 주소, 수수료 크레딧 부족)는 작업을 시작하기 전에 거부돼요.

<a id="payment-limits"></a>

## 다른 제한

| | |
|---|---|
| 계정당 API 키 | 20 |
| 계정당 웹훅 주소 | 5 |
| 계정당 인증 도메인 | 10 |
