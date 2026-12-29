---
title: "웹훅"
description: "결제가 정산되거나 실패할 때, 수수료 권한의 남은 한도가 적을 때 서버로 보내는 서명된 메시지."
---

선택 사항이에요. 이벤트가 생기면 Allotr가 패널에서 정한 **https** URL로 서명된 JSON 본문을 POST로 보내요. 웹훅은
에이전트의 결제 흐름에 영향을 주지 않아요. 정산 결과는 서버가 `/settle` 응답으로 바로 알 수 있으니, 웹훅은 회계, 주문 기록, 알림에 쓰면 돼요.

<a id="setup"></a>

## 설정하기

패널에서 **판매자 → 설정 단계 → 웹훅**을 열고 URL과 이벤트를 정한 뒤 "URL 추가(서명)"를 누르세요. **서명 비밀값**(`whsec_…`)은 한 번만 표시돼요. "테스트 보내기"를 누르면 `ping` 이벤트가 전송돼요.

<a id="events"></a>

## 이벤트

| 이벤트 | 언제 | `data` |
|---|---|---|
| `settlement.succeeded` | 정산이 체인에 기록됐을 때. 수수료 계산이 끝나면 보내요(몇 초). 2분 안에 계산하지 못하면 `fee: null` | `transaction`, `payer`, `payTo`, `amount`, `fee`, `settledAt` |
| `settlement.failed` | `/settle`이 실패로 응답했을 때(유효하지 않은 결제, 잔액 부족…) | `payer`, `payTo`, `amount`, `reason`, `transaction` |
| `settlement.rejected` | 크레딧이 모자라 정산을 시도하지 않았을 때(402). 계정마다 10분에 한 번까지 | `payTo`, `amount`, `reason` |
| `fees.collected` | 쌓인 수수료를 수수료 권한에서 징수했을 때 | `collection`, `grantId`, `amount`, `transaction`, `charges` |
| `fee_grant.low` | 수수료 권한에서 징수할 수 있는 금액이 얼마 남지 않았을 때(미납 상한의 2배 미만. 한 번만 보내요) | `collectable`, `debtCap`, `grants` |
| `ping` | 패널에서 테스트를 보냈을 때 | `message` |

<div class="note good">

하나만 고른다면 `fee_grant.low`를 고르세요. 판매가 멈추기 전에 미리 알려 줘요.

</div>

<a id="body"></a>

## 전송되는 내용

```json
{
  "id": "evt_…",
  "type": "settlement.succeeded",
  "created": 1795948688,
  "network": "eip155:8453",
  "data": { "transaction": "0x…", "payer": "0x…", "payTo": "0x…", "amount": "1000", "fee": "1824", "settledAt": 1795948687 }
}
```

금액은 µUSDC(소수점 6자리) 문자열이에요: `"1000"` = 0.001 USDC.

**헤더:** `Allotr-Signature: t=<유닉스 초>,v1=<hex>`, `Allotr-Event-Id`, `Allotr-Event-Type`.

<a id="verify"></a>

## 서명 확인하기

**서명 확인**(`v1` = HMAC-SHA256(비밀값, `"<t>.<원본 본문>"`)): JSON으로 파싱하기 **전에 원본 텍스트**로 확인하고, `t`가 5분보다 오래됐으면 거부하세요(재전송 공격 방지).

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function allotrVerify(rawBody, signatureHeader, secret) {
  const { t, v1 } = Object.fromEntries(signatureHeader.split(",").map((p) => p.split("=")));
  if (!t || !v1 || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest();
  const given = Buffer.from(v1, "hex");
  return expected.length === given.length && timingSafeEqual(expected, given);
}
```

<a id="delivery"></a>

## 전달과 재시도

- **2xx**로 응답하면 전달이 완료된 것으로 처리해요. 그 밖의 경우(10초 시간 초과, 3xx 포함. 리디렉션은 따라가지 않아요)에는 30초, 2분, 10분, 30분, 1시간, 3시간, 6시간, 12시간 간격으로 다시 시도해요(모두 9번, 약 하루).
- **최소 한 번 전달:** 같은 이벤트가 여러 번 올 수 있으니 `id`로 중복을 거르세요. 순서는 보장되지 않아요.
- 3일 동안 전달에 한 번도 성공하지 못한 URL은 자동으로 꺼져요. 패널에서 다시 켤 수 있고, 최근 전달 내역과 실패 이유도 볼 수 있어요.
- URL은 공개 https 주소여야 해요(로컬이나 사설 네트워크 주소는 거부돼요). URL은 계정마다 최대 5개까지 등록할 수 있어요.
