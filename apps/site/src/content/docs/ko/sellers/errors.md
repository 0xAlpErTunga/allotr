---
title: "오류와 제한"
description: "결제나 요청에 대한 퍼실리테이터의 응답, 보내도 되는지, 언제 다시 물어볼지."
---

유효하지 않은 결제는 HTTP 오류가 아니에요. `/verify`와 `/settle`은 **200**으로 응답하고, 결과는 본문에 있어요.

- `/verify`: `isValid`. false면 `invalidReason`도 있어요.
- `/settle`: `success`. false면 `errorReason`도 있어요.

<div class="note care">

**`success`가 `true`일 때만 보내세요.** 작업을 했더라도 결제가 실패하면 결과를 보내지 마세요.

</div>

<a id="again"></a>

## 다시 물어보기

결제가 아직 유효할 수 있어요. 같은 요청을 다시 보내세요.

- **`settlement_pending`**: 거래를 보냈지만 아직 확정되지 않았어요. 거래 해시는 `transaction`에 있어요. 몇 초 뒤에 같은
  `/settle` 요청을 다시 보내세요.
- **`settlement_in_progress`**: 결제를 지금 정산하고 있거나 아직 보내지 못했어요. 몇 초 뒤에 같은 요청을 다시 보내세요. `/verify`도 이렇게 답할 수 있어요. 그때는 작업을 하기 전에 다시 물어보세요. 이유는 메시지 필드(`errorMessage`, `/verify`에서는 `invalidMessage`)에 있어요.
- **`unexpected_verify_error`** 또는 **`unexpected_settle_error`**: 체인을 읽지 못하는 등의 이유로 결과를 알 수 없었어요. 아무것도 보내지 않았어요. 같은 결제를 잠시 뒤 다시 시도할 수 있어요.
- **`invalid_exact_evm_facilitator_insufficient_balance`**: 우리 쪽 문제이고 결제에는 이상이 없어요. 잠시 뒤에 다시 시도하세요.

`/settle` 요청은 반복해도 안전해요. 서명한 결제는 돈을 한 번만 옮길 수 있고, 수수료도 한 번만 내요.

<a id="refused"></a>

## 결제가 거부됨

- **`address_not_allowed`**: 구매자나 내 주소가 제재 목록에 있어요. 제공하지 마세요. 다시 요청해도 결과는 같아요.
- **`insufficient_funds`**: 구매자의 USDC가 모자라요. 다시 402로 응답하세요.
- **`invalid_exact_evm_payload_authorization_valid_before`**: 서명한 결제가 만료됐어요. 다시 402로 응답하세요. 작업이 오래
  걸리면 `maxTimeoutSeconds`를 늘리세요.
- **`invalid_exact_evm_payload_authorization_value_mismatch`** 또는 **`invalid_exact_evm_payload_recipient_mismatch`**: 금액이나
  주소가 요청한 것과 달라요. 결과를 주지 말고, `/verify`와 `/settle`에 같은 결제 조건을 보내는지 확인하세요.
- **`invalid_exact_evm_nonce_already_used`** 또는 **`duplicate_settlement`**: 이 결제는 이전 요청에서 이미 정산됐어요. 결과를 두
  번 주지 마세요.
- **`invalid_exact_evm_smart_wallet_unsupported`** 또는 **`invalid_exact_evm_unsupported_signature`**: 구매자가 스마트 지갑으로 결제하고 있어요. 아직 정산할 수 없어서 일반 지갑으로 결제해야 해요.

<a id="http"></a>

## HTTP 오류

결제가 아니라 요청 자체에 관한 오류예요.

| 코드 | `error` | 뜻 | 할 일 |
|---|---|---|---|
| 400 | — | 본문이 잘못됨 (`x402Version`, `paymentPayload`, `paymentRequirements` 중 하나가 없음) | 요청을 고치세요 |
| 401 | `api_key_required` | `/settle`에 키가 없거나, 키가 유효하지 않거나 철회됨 | 패널에서 키를 만들거나 확인하세요 |
| 402 | `fee_credit_insufficient` | 수수료 크레딧 부족: 수수료 권한이 없거나, 남은 게 모자라거나, 미납 상한에 닿음 | `message` 필드를 읽으세요. 패널에서 새 권한을 주세요(설정 단계, 1번). 미납 상한이면 다음 수금 뒤에 풀려요 |
| 403 | `pay_to_not_allowed` | `payTo`가 허용된 주소가 아님 | 패널에서 주소를 추가하세요(설정 단계, 3번) |
| 403 | `region_blocked` | 계정이 일주일 넘게 [서비스하지 않는 국가](/ko/docs/troubleshooting#countries)에서 사용됨 | 다른 국가에서 패널을 여세요 |
| 413 | — | 본문이 16 KB보다 큼 | — |
| 429 | `rate_limited` | 요청 제한. `Retry-After` 헤더만큼 기다리세요 | — |
| 500 | `internal_error` | 예상치 못한 오류 | 다시 시도하세요. 계속되면 알려 주세요 |
| 503 | `sanctions_unavailable` | 지금은 제재 목록을 읽을 수 없음 | 1분 뒤에 다시 시도하세요 |

<a id="limits"></a>

## 요청 제한

IP마다 분당 120건(`/verify`, `/supported`, `/pricing`). 키마다 초당 10건, 분당 300건의 정산(구매자 한 명은 최대 약 8건과 240건). 유효하지 않은
키로는 IP마다 분당 30번까지.
`/verify`에도 키를 함께 보내세요. 그러면 `/settle`과 같은 제한이 적용되고, 우리가 정산할 수 없는 결제(허용되지 않은 주소, 수수료 크레딧 부족)는 작업을 하기 전에 거절돼요.

<a id="payment-limits"></a>

## 다른 제한

| | |
|---|---|
| 계정당 API 키 | 20 |
| 계정당 웹훅 주소 | 5 |
| 계정당 인증 도메인 | 10 |
