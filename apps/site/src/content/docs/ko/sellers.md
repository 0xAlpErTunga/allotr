---
title: "판매자용: Allotr 퍼실리테이터로 옮기기"
description: "x402로 요금을 받는 API를 위한 설정, 연결, 수수료, 오류 코드, 웹훅."
order: 10
group: sellers
---

API가 [x402](https://www.x402.org/)로 요금을 받는다면(HTTP 402 → 에이전트가 서명한 결제를 보냄 → 내가 정산), 정산은
**Allotr 퍼실리테이터**에 맡길 수 있어요. 에이전트의 결제는 **내 지갑으로 바로** 들어오고, 우리가 거래를 체인에 보내고
가스비를 내요. 서버에 암호화폐 인프라(RPC, 가스용 지갑, nonce 관리)가 필요 없어요.

> **Base에서 공개 베타 중:** Base(`eip155:8453`), USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`. 누구나 계정을
> 만들 수 있어요. 테스트 USDC로 해 보려면: `https://facilitator-testnet.allotr.xyz`, `eip155:84532`, 키는
> `alk_test_`로 시작해요.

| | |
|---|---|
| 퍼실리테이터 URL | `https://facilitator.allotr.xyz` |
| 패널 | `https://app.allotr.xyz/app/` → **퍼실리테이터** 섹션 |
| 프로토콜 | x402 v2, `exact` 스킴 (EIP-3009 `transferWithAuthorization`) |
| 수수료 | 정산이 성공할 때마다: **실제 가스비 × 1.25, 최소 0.001 USDC**. 검증은 무료 |

목차: [작동 방식](#작동-방식) · [설정 (패널)](#1-설정-패널에서-한-번) · [서버 연결하기](#2-서버-연결하기) ·
[에이전트가 찾을 수 있게 하기](#에이전트가-찾을-수-있게-하기) · [수수료와 크레딧](#수수료와-크레딧) · [오류 코드](#오류-코드) · [웹훅](#웹훅) · [보안](#보안) ·
[자주 묻는 질문](#자주-묻는-질문)

---

## 작동 방식

```
에이전트 ──(1) GET /api/data───────────────▶ 내 서버 ──▶ 402 + 결제 조건 (가격, payTo = 내 지갑)
에이전트 ──(2) 서명한 결제 (PAYMENT-SIGNATURE)▶ 내 서버 ──(3) POST /verify ─▶ Allotr 퍼실리테이터
                                          내 서버: 작업을 처리
                                          내 서버 ──(4) POST /settle + API 키 ─▶ Allotr 퍼실리테이터 ──▶ 체인
에이전트 ◀──(5) 데이터 + 영수증 (PAYMENT-RESPONSE)── 내 서버
                                          (나중에, 선택) Allotr ──웹훅──▶ 내 서버
```

- 에이전트는 Allotr에 대해 아무것도 모르고 알 필요도 없어요. 어떤 x402 클라이언트로든 결제해요.
- 돈은 에이전트에서 내 `payTo` 주소로 **바로** 가요. Allotr는 절대 보관하지 않아요.
- 우리 수수료는 결제에서 빠지지 않아요. 에이전트가 0.01을 내면 나는 0.01을 받아요. 수수료는 미납액으로 기록되고, 내가 주는
  **수수료 권한**에서 한꺼번에 걷어요([아래](#수수료와-크레딧)).

---

## 1. 설정 (패널에서, 한 번)

`https://app.allotr.xyz/app/`를 여세요.

1. **로그인:** 이메일 코드나 지갑(SIWE)으로.
2. **지갑 연결:** 결제를 받는 지갑을 연결하세요(서명). 돈을 움직이거나 설정을 바꾸는 모든 작업에는 이 지갑의 서명이
   필요해요. 이메일 로그인만으로는 안 돼요.
3. **수수료 권한 주기:** 퍼실리테이터 → "Allotr에 수수료 권한 주기". Allotr의 수수료 수금자에게 내 지갑에서 **쌓인
   퍼실리테이터 수수료만** 가져갈 수 있는 한도 있는 권한(체인 위, SpendController 컨트랙트)을 줘요.
   - 한도는 줄 때 직접 골라요. 패널에 채워진 값(하루 최대 1 USDC, 총 5 USDC, 90일)은 제안일 뿐이니 판매량에 맞추세요
     (대략적인 공식은 [아래](#수수료와-크레딧)에 있어요). 권한은 나중에 체인에서 수정할 수 없으니, 다른 한도가 필요하면 새
     권한을 주고 이전 권한을 철회하세요.
   - **권한을 다 쓰면 정산이 멈춰요:** 일일 한도나 총한도에 닿거나, 권한이 만료되거나, 지갑의 USDC가 모자라면 새 권한을 줄
     때까지 새 정산은 402(`fee_credit_insufficient`)로 거부돼요. 웹훅 `fee_grant.low`가 미리 알려 줘요. 권한은 패널에서
     언제든 철회할 수 있어요(철회하면 정산도 멈춰요).
   - 서명은 두 번(USDC `permit` + 권한)이고 ETH는 필요 없으며, 거래는 Allotr가 보내요. 권한은 무료지만 지갑에 최소
     **0.10 USDC**가 있어야 해요(빈 키로 하는 스팸 방지).
   - 팁: **결제를 받는 지갑에서** 주세요. 판매할 때마다 그 지갑에 돈이 들어오고 수수료는 거기서 나가요.
4. **API 키 만들기:** 퍼실리테이터 → "키 만들기"(서명). 키(`alk_live_…`)는 **한 번만** 보여요. 서버의 비밀값(예: 환경 변수
   `ALLOTR_FACILITATOR_KEY`)에 저장하세요. 서버마다 키를 만들고 하나씩 철회할 수 있어요.
5. **허용된 수취 주소 (payTo):** 이 목록에 있는 주소로 가는 결제만 정산돼요. 첫 키를 만들면 계정에 연결한 지갑이 자동으로
   추가돼요. 다른 주소를 추가하거나 지우려면 서명이 필요해요.

빠진 단계가 있으면 퍼실리테이터 섹션 위쪽에 안내가 보여요.

---

## 2. 서버 연결하기

서버에서 바뀌는 건 **퍼실리테이터 URL**과 `/settle` 요청에 붙는 **API 키** 헤더뿐이에요. 가격, `payTo`, 유료 엔드포인트,
에이전트 쪽은 그대로예요.

### x402 공식 패키지 (`@x402/hono`) — 확인됨

`@x402/core` 2.31.0, `@x402/hono` 2.31.0, `@x402/evm` 2.31.0으로 실제로 확인했어요:

```ts
import { Hono } from "hono";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { HTTPFacilitatorClient } from "@x402/core/server";

const facilitator = new HTTPFacilitatorClient({
  url: "https://facilitator.allotr.xyz",
  // /settle needs a key; /verify and /supported are open.
  createAuthHeaders: async () => ({
    settle: { Authorization: `Bearer ${process.env.ALLOTR_FACILITATOR_KEY}` },
  }),
});

const resourceServer = new x402ResourceServer(facilitator).register("eip155:8453", new ExactEvmScheme());

const app = new Hono();
app.use(
  paymentMiddleware(
    {
      "GET /api/data": {
        accepts: [{ scheme: "exact", price: "$0.01", network: "eip155:8453", payTo: "0xYOUR_WALLET" }],
        description: "Example paid data",
      },
    },
    resourceServer,
  ),
);
app.get("/api/data", (c) => c.json({ ok: true }));
```

`payTo` 주소는 패널의 **허용된 수취 주소** 목록에 있어야 해요. 없으면 정산이 403을 돌려줘요.

### 다른 공식 패키지 (`@x402/express`, `@x402/next` …)

이 패키지들도 `@x402/core`의 `HTTPFacilitatorClient`로 퍼실리테이터와 통신해요. 위와 똑같이 `url`과 `createAuthHeaders`를
넘기세요. 문제가 있으면 알려 주세요.

### 다른 언어 / 직접 만든 x402 코드

퍼실리테이터는 표준 x402 v2 HTTP 인터페이스를 제공해요:

| 엔드포인트 | 키 | 설명 |
|---|---|---|
| `GET /supported` | 불필요 | 지원하는 스킴/네트워크와 서명자 주소 |
| `POST /verify` | 불필요 | `{ x402Version, paymentPayload, paymentRequirements }` → `{ isValid, invalidReason?, invalidMessage?, payer? }` |
| `POST /settle` | **필요** | 같은 본문 → `{ success, transaction, network, payer?, amount?, errorReason?, errorMessage? }` |
| `GET /pricing` | 불필요 | 현재 가격과 최근 24시간 평균 수수료 |

`/settle` 요청에 `Authorization: Bearer alk_live_…` 헤더를 붙이세요. 예:

```bash
curl https://facilitator.allotr.xyz/supported
curl https://facilitator.allotr.xyz/pricing
```

권장 순서(x402 기본 흐름): **검증 → 작업 처리 → 성공하면 정산**. 실패한 요청은 정산하지 마세요.

### `@allotrxyz/server`

우리가 만든 Hono용 미들웨어예요. 가격은 USDC 금액이고, Base 메인넷에서는 `ALLOTR_NETWORK=base`를 설정하세요(기본값은 Base
Sepolia).

```bash
npm install @allotrxyz/server hono viem
```

```ts
import { Hono } from "hono";
import { paymentMiddleware, httpFacilitator } from "@allotrxyz/server";

const facilitator = httpFacilitator("https://facilitator.allotr.xyz", { apiKey: process.env.FACILITATOR_API_KEY });

const app = new Hono();
app.use(
  paymentMiddleware(facilitator, {
    "GET /api/data": { price: "0.01", payTo: "0xYOUR_WALLET", description: "Example paid data" },
  }),
);
app.get("/api/data", (c) => c.json({ ok: true }));
```

결제를 검증하고, 핸들러를 실행한 뒤, 핸들러가 성공했을 때만 정산해요.

---

## 에이전트가 찾을 수 있게 하기

퍼실리테이터는 자신을 통해 정산된 유료 엔드포인트의 공개 **서비스 카탈로그**를 운영해요. Allotr를 쓰는 에이전트는 `list_services`로 카탈로그를 검색하고, 패널의 서비스 페이지에도 표시돼요. 무료이고 등록도 필요 없어요.

카탈로그에 오르려면 엔드포인트의 402 응답에 x402의 [`bazaar` 확장](https://github.com/x402-foundation/x402/blob/main/specs/extensions/bazaar.md)으로 설명을 넣으세요. `@allotrxyz/server`에서는 경로에 `discovery`와 `service`를 추가해요.

```ts
"GET /api/weather": {
  price: "0.01", payTo: "0xYOUR_WALLET", description: "Weather for a city",
  discovery: {
    query: { city: { required: true, example: "istanbul", description: "City name" } },
    output: { example: { city: "istanbul", tempC: 14 } },
  },
  service: { serviceName: "Example Weather", tags: ["weather"] },
},
```

이 정보를 담은 첫 결제가 내 API 키로 정산되면, 퍼실리테이터가 결제 없이 엔드포인트를 한 번 호출해요. 402로 응답하고 계정에 허용된 주소 중 하나로 결제를 요청하면 등록돼요. 가격, 설명, 이름은 이 응답에서 읽고, 구매자가 보낸 내용은 쓰지 않아요.

- `https` 주소의 `GET`과 `POST` 엔드포인트만 등록돼요. 쿼리 매개변수는 등록 내용에 들어가지 않고, `/users/:id` 같은 경로 템플릿은 한 건으로 등록돼요.
- 엔드포인트는 하루에 한 번 다시 확인해요. 세 번 연속 확인에 실패하거나 30일 동안 결제가 없으면 목록에서 빠지고, 다음 결제 후 다시 올라와요.
- 패널의 **퍼실리테이터 → 디렉터리**에서 내 엔드포인트와 등록되지 않은 이유를 보고, 하나 또는 전부를 숨길 수 있어요.
- `/settle` 응답에는 정보가 받아들여졌는지 알려 주는 `EXTENSION-RESPONSES` 헤더(base64 JSON)가 있어요.

카탈로그는 누구나 읽을 수 있어요.

```bash
curl "https://facilitator.allotr.xyz/discovery/search?query=weather"
curl "https://facilitator.allotr.xyz/discovery/resources?limit=20"
```

카탈로그에 있다고 해서 인증된 판매자는 아니에요. 인증된 판매자로 표시되려면 같은 패널 페이지에서 도메인을 증명하세요.

---

## 수수료와 크레딧

**수수료:** 정산이 성공할 때마다 그 거래의 **실제** 가스비(L2 실행 + L1 데이터 수수료, 영수증 기준) × ETH/USD(Chainlink) ×
**1.25**, 최소 **0.001 USDC**. 검증(`/verify`), 실패한 정산, 거부된 요청은 무료예요. 무료 할당량은 없어요. 현재 값:
`GET /pricing`.

가스비 위에 붙는 25%가 Allotr의 몫이에요. 실제로 측정한 정산 예시(가스 약 86k, 건당 가스비 약 0.00128 USDC)로 보면 정산
1,000건에 약 **1.60 USDC**가 들고, 그중 1.28 USDC는 네트워크에 내는 가스비, **0.32 USDC**는 Allotr에 남아요. 가스 가격이
바뀌면 이 숫자도 바뀌어요. 가스비가 0.0008 USDC보다 싸면 최소 금액 0.001이 적용되어 정산 1,000건은 1 USDC예요.

**수금:** 수수료는 먼저 미납액으로 쌓이고, 미납액이 **수금 기준**(최소 0.10 USDC, 가스가 오르면 더 높아요)을 넘거나 가장
오래된 수수료가 24시간이 되면 수수료 수금자가 한 번의 거래로 수수료 권한에서 가져가요. 이 거래는 Allotr가 자기 가스로
보내요. 예: 하루 1000건을 정산하는 판매자는 하루 약 16번, 하루 20건인 판매자는 한 번이에요.

**크레딧 확인:** `/settle` 전마다, 미납액 + 이번 정산에서 생길 수 있는 가장 큰 수수료가 다음 중 가장 작은 값 안에 드는지
확인해요:

- 지금 수수료 권한에서 가져갈 수 있는 금액(권한 한도, 지갑의 USDC, 컨트랙트에 준 allowance)
- **미납 상한:** 새 계정은 기준의 1.25배. 최소 1 USDC를 냈고, 만든 지 7일이 지났고, 마지막 수금이 실패하지 않은 계정은
  최소 1 USDC(기준의 3배).

들지 않으면 정산을 **아예 보내지 않고** 402를 돌려줘요(아래). 즉, 수수료 권한을 다 쓰거나 만료되면 판매가 멈춰요. 한도는
판매량보다 넉넉하게 두고 `fee_grant.low`를 지켜보세요. 권한 한도를 빠듯하게 잡지 마세요. 한도는 청구서가 아니라 상한이고,
실제로 쌓인 수수료만 가져가요. 대략: 일일 한도 ≈ 하루 정산 수 × 평균 수수료(`/pricing`) × 3, 최소 1 USDC(예: 하루 1000건
× ~0.0015 → ~5 USDC).

---

## 오류 코드

`/settle`과 `/verify`에서 유효하지 않은 결제는 HTTP 오류가 아니에요. 응답은 **200**이고, 결과는 본문의 `isValid` /
`success`와 `invalidReason` / `errorReason`에 있어요. HTTP 오류는 요청 자체에 관한 거예요:

| 코드 | `error` | 뜻 | 할 일 |
|---|---|---|---|
| 400 | — | 본문이 잘못됨 (`x402Version`, `paymentPayload`, `paymentRequirements` 중 하나가 없음) | 요청을 고치세요 |
| 401 | `api_key_required` | `/settle`에 키가 없거나, 키가 유효하지 않거나 철회됨 | 패널에서 키를 만들거나 확인하세요 |
| 402 | `fee_credit_insufficient` | 수수료 크레딧 부족: 수수료 권한이 없거나, 남은 게 모자라거나, 미납 상한에 닿음 | `message` 필드를 읽으세요. 패널에서 권한을 주거나 한도를 올리세요. 미납 상한이면 다음 수금 뒤에 풀려요 |
| 403 | `pay_to_not_allowed` | `payTo`가 허용된 주소가 아님 | 패널에서 주소를 추가하세요 |
| 413 | — | 본문이 16 KB보다 큼 | — |
| 429 | `rate_limited` | 요청 제한. `Retry-After` 헤더만큼 기다리세요 | — |
| 500 | `internal_error` | 예상치 못한 오류 | 다시 시도하세요. 계속되면 알려 주세요 |

**요청 제한:** IP마다 분당 120건(`/verify`, `/supported`, `/pricing`). 키마다 초당 10건, 분당 300건의 정산. 유효하지 않은
키로는 IP마다 분당 30번까지.

---

## 웹훅

선택 사항이에요. 이벤트가 생기면 Allotr가 패널에서 정한 **https** URL로 서명된 JSON 본문을 POST로 보내요. 웹훅은
에이전트의 결제 흐름에 영향을 주지 않아요. 정산 결과는 서버가 `/settle` 응답으로 바로 알 수 있으니, 웹훅은 회계, 주문
기록, 알림용이에요.

패널 → 퍼실리테이터 → **웹훅** → URL + 이벤트 → "URL 추가 (서명)". **서명 비밀값**(`whsec_…`)은 한 번만 보여요. "테스트
보내기"는 `ping` 이벤트를 보내요.

| 이벤트 | 언제 | `data` |
|---|---|---|
| `settlement.succeeded` | 정산이 체인에 올라감. 수수료가 계산되면 보내요(몇 초). 2분 안에 계산하지 못하면 `fee: null` | `transaction`, `payer`, `payTo`, `amount`, `fee`, `settledAt` |
| `settlement.failed` | `/settle`이 실패를 돌려줌 (유효하지 않은 결제, 잔액 없음…) | `payer`, `payTo`, `amount`, `reason`, `transaction` |
| `settlement.rejected` | 크레딧이 모자라 정산을 시도하지 않음 (402). 계정마다 10분에 한 번까지 | `payTo`, `amount`, `reason` |
| `fees.collected` | 쌓인 수수료를 수수료 권한에서 걷음 | `collection`, `grantId`, `amount`, `transaction`, `charges` |
| `fee_grant.low` | 수수료 권한에서 걷을 수 있는 금액이 줄어듦 (미납 상한의 2배 미만. 한 번) | `collectable`, `debtCap`, `grants` |
| `ping` | 패널에서 보낸 테스트 | `message` |

금액은 µUSDC(소수점 6자리) 문자열이에요: `"1000"` = 0.001 USDC.

**본문:**

```json
{
  "id": "evt_…",
  "type": "settlement.succeeded",
  "created": 1795948688,
  "network": "eip155:8453",
  "data": { "transaction": "0x…", "payer": "0x…", "payTo": "0x…", "amount": "1000", "fee": "1824", "settledAt": 1795948687 }
}
```

**헤더:** `Allotr-Signature: t=<유닉스 초>,v1=<hex>`, `Allotr-Event-Id`, `Allotr-Event-Type`.

**서명 확인** (`v1` = HMAC-SHA256(비밀값, `"<t>.<원본 본문>"`)). JSON으로 파싱하기 **전에 원본 텍스트**로 확인하고, `t`가
5분보다 오래됐으면 거부하세요(재전송 방지):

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

**전달 규칙:**

- **2xx**를 돌려주면 = 전달 완료. 그 밖의 경우(10초 시간 제한, 3xx 포함. 리디렉션은 따라가지 않아요)는 다시 시도해요: 30초,
  2분, 10분, 30분, 1시간, 3시간, 6시간, 12시간(모두 9번, 약 하루).
- **최소 한 번:** 같은 이벤트가 여러 번 올 수 있으니 `id`로 중복을 거르세요. 순서는 보장되지 않아요.
- 3일 동안 아무것도 받지 못한 URL은 꺼져요. 패널에서 다시 켤 수 있어요. 패널에 최근 전달과 실패 이유가 나와요.
- URL은 공개 https 주소여야 해요(로컬이나 사설 네트워크 주소는 거부). 계정마다 URL은 최대 5개.

---

## 보안

- **API 키로는 돈을 움직일 수 없어요:** 할 수 있는 건 "이 결제를 정산해"뿐이에요. 유출돼도 정산은 **내가 허용한 주소**로만
  가능하니, 훔친 사람이 자기 주소로 정산하고 수수료를 나에게 물릴 수 없어요. 알아차리면 패널에서 철회하세요. Allotr는 키의
  SHA-256 해시만 저장해요.
- **수수료 권한에는 한도가 있어요:** 수금자는 권한의 일일 한도와 총한도까지만, 그것도 실제로 쌓인 수수료만큼만 가져가요.
  권한은 체인 위에 있고, 패널이나 컨트랙트에서 바로 철회할 수 있어요.
- **패널 작업은 서명이 필요해요:** 키, payTo, 웹훅 URL을 바꾸려면 계정에 연결한 지갑의 서명이 필요해요. 이메일이 털려도
  바꿀 수 없어요.
- **에이전트 쪽 위험:** 최악의 경우에도 에이전트가 잃는 건 서명한 금액 한 번이에요. 진짜 신뢰 문제는 내가 제공하는 것이에요.
  기본 흐름(검증 → 작업 → 정산)이면 실패한 요청에 에이전트가 돈을 내는 일은 없어요.

---

## 자주 묻는 질문

**Allotr가 돈을 보관하나요?** 아니요. 결제는 에이전트에서 내 `payTo` 주소로 바로 가요.

**수수료가 결제에서 빠지나요?** 아니요. 결제는 전액 받고, 수수료는 따로 수수료 권한에서 한꺼번에 걷어요.

**왜 청구서가 아니라 수수료 권한인가요?** 정산 가스비를 우리가 먼저 내기 때문에, 권한으로 미납 위험을 작고 정해진 금액(미납
상한)으로 묶어 둬요. 카드도 청구서도 없고, 계정은 몇 분이면 만들어요.

**에이전트가 Allotr를 써야 하나요?** 아니요. 에이전트는 어떤 x402 클라이언트로든 결제하고, 퍼실리테이터가 누구인지 몰라요.

**다른 퍼실리테이터로 돌아갈 수 있나요?** 네. 서버의 퍼실리테이터 URL만 바꾸면 돼요. 수수료 권한을 철회하기 전에 마지막
수수료가 걷힐 때까지 기다린 뒤(최대 24시간. 패널의 "미납 수수료"가 0이 되면) 패널에서 철회하세요.

**테스트 네트워크가 있나요?** 네. 같은 서비스가 Base Sepolia에서 테스트 USDC로 돌아가요: 패널
`https://testnet.allotr.xyz/app/`, 퍼실리테이터 `https://facilitator-testnet.allotr.xyz`, 네트워크 `eip155:84532`. 거기서는
키가 `alk_test_`로 시작해요.
