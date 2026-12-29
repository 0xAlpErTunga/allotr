---
title: "판매자용: Allotr 퍼실리테이터로 옮기기"
description: "x402로 요금을 받는 API를 위한 설정, 연결, 수수료, 오류 코드, 웹훅."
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
| 패널 | `https://app.allotr.xyz/app/sellers` |
| 프로토콜 | x402 v2, `exact` 스킴 (EIP-3009 `transferWithAuthorization`) |
| 수수료 | 정산이 성공할 때마다: **실제 가스비 × 1.25, 최소 0.001 USDC**. 검증은 무료 |

목차: [작동 방식](#작동-방식) · [설정 (패널)](#1-설정-패널에서-한-번) · [서버 연결하기](#2-서버-연결하기) ·
[에이전트가 찾을 수 있게 하기](#에이전트가-찾을-수-있게-하기) · [인증된 판매자 되기](#인증된-판매자-되기) ·
[수수료와 크레딧](#수수료와-크레딧) · [결과와 오류](#결과와-오류-코드) · [웹훅](#웹훅) · [보안](#보안) ·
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

브라우저에서 쓸 수 있는 암호화폐 지갑(확장 프로그램이나 지갑 앱 안의 브라우저)이 필요해요. `https://app.allotr.xyz/app/sellers`를
열어 이메일 코드, Google, 지갑 중 하나로 로그인하고, 결제를 받는 지갑을 연결하세요. **설정 단계**
페이지에 네 단계가 있어요:

Allotr는 [일부 국가](/ko/docs/troubleshooting#countries)에서 사용할 수 없어요.

1. **수수료 권한.** "Allotr에 수수료 권한 주기"를 누르면 우리 수수료 수금자에게 내 지갑에서 **쌓인 퍼실리테이터 수수료만**
   가져갈 수 있는 한도 있는 권한(체인 위, SpendController 컨트랙트)을 줘요.
   - 채워져 있는 값(하루 최대 1 USDC, 총 5 USDC, 90일)은 제안이니 판매량에 맞추세요(대략적인 공식은
     [아래](#수수료와-크레딧)에 있어요). 권한은 나중에 수정할 수 없으니, 다른 한도가 필요하면 새 권한을 주고 이전 권한을
     철회하세요.
   - 서명은 두 번(USDC `permit` + 권한)이고 ETH는 필요 없어요. 이 권한은 무료지만 지갑에 최소 **0.10 USDC**가 있어야 해요(빈
     키로 하는 스팸 방지).
   - 팁: **결제를 받는 지갑에서** 주세요. 판매할 때마다 그 지갑에 돈이 들어오고 수수료는 거기서 나가요.
   - **권한을 다 쓰면 정산이 멈춰요:** 한도에 닿거나, 권한이 만료되거나, 지갑의 USDC가 모자라면 새 권한을 줄 때까지 새 정산은
     402(`fee_credit_insufficient`)로 거부돼요. 그 전에 `fee_grant.low` [웹훅](#웹훅)이 미리 알려 줘요. 권한을 철회해도 정산이
     멈춰요.
2. **API 키.** "키 만들기(서명)"를 누르세요. 키(`alk_live_…`)는 **한 번만** 보이니 서버의 비밀값에 저장하세요. 아래 예제는 환경
   변수 `ALLOTR_FACILITATOR_KEY`에서 키를 읽어요. 서버마다 다른 키를 쓰세요. 활성 키는 20개까지 만들 수 있고 하나씩 철회할 수
   있어요.
3. **결제 주소 (payTo).** 이 목록에 있는 주소로 가는 결제만 정산돼요. 첫 키를 만들면 연결한 지갑이 자동으로 추가돼요. 다른
   주소를 추가하거나 지우려면 서명이 필요해요.
4. **서버에 추가하기.** 바로 다음 섹션이에요.

**개요** 페이지에는 최근 7일 동안 정산된 금액이 나오고, 빠진 단계가 있으면 알려 줘요. **정산** 페이지에는 모든 정산과 그
수수료, 우리가 거부한 정산과 이유가 나오고, CSV로 내보낼 수 있어요.

---

## 2. 서버 연결하기

서버에서 바뀌는 건 **퍼실리테이터 URL**과 `/settle` 요청에 붙는 **API 키** 헤더뿐이에요. 가격, `payTo`, 유료 엔드포인트,
에이전트 쪽은 그대로예요.

### x402 공식 패키지 (`@x402/hono`)

`@x402/core` 2.31.0, `@x402/hono` 2.31.0, `@x402/evm` 2.31.0으로 실제로 확인했어요:

```ts
import { Hono } from "hono";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { HTTPFacilitatorClient } from "@x402/core/server";

const facilitator = new HTTPFacilitatorClient({
  url: "https://facilitator.allotr.xyz",
  // /settle needs a key; send it with /verify too, so your own limits apply.
  createAuthHeaders: async () => ({
    verify: { Authorization: `Bearer ${process.env.ALLOTR_FACILITATOR_KEY}` },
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

`payTo` 주소는 패널의 **결제 주소** 목록에 있어야 해요. 없으면 정산이 403을 돌려줘요.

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

const facilitator = httpFacilitator("https://facilitator.allotr.xyz", { apiKey: process.env.ALLOTR_FACILITATOR_KEY });

const app = new Hono();
app.use(
  paymentMiddleware(facilitator, {
    "GET /api/data": { price: "0.01", payTo: "0xYOUR_WALLET", description: "Example paid data" },
  }),
);
app.get("/api/data", (c) => c.json({ ok: true }));
```

결제를 검증하고, 핸들러를 실행한 뒤, 핸들러가 성공했을 때만 정산해요. 정산이 평소보다 오래 걸리면 스스로 다시 물어봐요(최대
45초).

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
- 도박, 베팅(배당률과 예측 시장 포함), 성인 콘텐츠 서비스는 여기에도 인증된 판매자에도 등록되지 않아요.
- 엔드포인트는 하루에 한 번 다시 확인해요. 세 번 연속 확인에 실패하거나 30일 동안 결제가 없으면 목록에서 빠지고, 다음 결제 후 다시 올라와요.
- 패널의 **판매자 → 디렉터리**에서 내 엔드포인트와 등록되지 않은 이유를 보고, 하나 또는 전부를 숨길 수 있어요.
- `/settle` 응답에는 정보가 받아들여졌는지 알려 주는 `EXTENSION-RESPONSES` 헤더(base64 JSON)가 있어요.

카탈로그는 누구나 읽을 수 있어요.

```bash
curl "https://facilitator.allotr.xyz/discovery/search?query=weather"
curl "https://facilitator.allotr.xyz/discovery/resources?limit=20"
```

카탈로그에 있다고 해서 인증된 판매자는 아니에요. 인증은 다음 섹션을 보세요.

---

## 인증된 판매자 되기

인증된 판매자는 도메인과 결제 주소가 같은 소유자의 것임을 증명한 판매자예요. 이런 점이 좋아요: `list_services`와 서비스
페이지에 인증된 판매자로 나오고, 에이전트가 결제하기 전에 "디렉터리에 없는 판매자"라는 안내를 받지 않고, **인증된
판매자에게만** 결제하는 에이전트도 나에게 결제할 수 있어요. 무료이고, 우리 퍼실리테이터를 쓰지 않아도 돼요.

패널에서 **판매자 → 디렉터리**로 가서 도메인과 결제 주소를 입력하세요. 그다음:

1. 패널이 보여 주는 파일을 `https://<내 도메인>/.well-known/allotr.json`에 올리세요:

   ```json
   {
     "allotr": 1,
     "account": "<내 계정 ID, 패널에 표시돼요>",
     "payTo": ["0xYOUR_WALLET"],
     "serviceName": "Example Weather",
     "description": "Weather for any city"
   }
   ```

   리디렉션 없이 https로 바로 열려야 해요. `serviceName`(최대 80자)과 `description`(최대 400자)은 선택이에요.
2. 각 결제 주소의 지갑으로 서명하세요. Safe라면 "Safe로 서명"을 쓰고, 거기서 받은 코드를 붙여 넣으세요.
3. "확인하고 디렉터리에 추가"를 누르세요. 승인을 기다릴 필요는 없어요.

- 계정 하나에 도메인을 10개까지, 도메인마다 결제 주소를 5개까지 등록할 수 있어요. 하위 도메인은 별도의 도메인이에요. 유료
  엔드포인트가 있는 도메인을 등록하세요.
- 파일은 하루에 한 번 확인해요. 세 번 연속 실패하면 도메인이 정지되고 이메일로 알려 드려요. 파일이 다시 맞으면 돌아와요.
- **인증은 신원에 대한 것이지 품질에 대한 것이 아니에요.** 30일 안에 서로 다른 계정 10개가 내가 돈만 받고 아무것도 주지 않았다고
  신고하면, 모든 Allotr 사용자에게 문제 있는 판매자로 표시돼요. 같은 페이지에서 이의를 제기할 수 있고, 우리가 검토해요.

---

## 수수료와 크레딧

**수수료:** 정산이 성공할 때마다 그 거래의 **실제** 가스비(L2 실행 + L1 데이터 수수료, 영수증 기준) × ETH/USD(Chainlink) ×
**1.25**, 최소 **0.001 USDC**. 검증(`/verify`), 실패한 정산, 거부된 요청은 무료예요. 무료 할당량은 없어요. 현재 값:
`GET /pricing`.

가스비 위에 붙는 25%가 Allotr의 몫이에요. 실제로 측정한 정산 예시(가스 약 86k, 건당 가스비 약 0.00128 USDC)로 보면 정산
1,000건에 약 **1.60 USDC**가 들고, 그중 1.28 USDC는 네트워크에 내는 가스비, **0.32 USDC**는 Allotr에 남아요. 가스 가격이
바뀌면 이 숫자도 바뀌어요. 가스비가 0.0008 USDC보다 싸면 최소 금액 0.001이 적용되어 정산 1,000건은 1 USDC예요.

**수금:** 수수료는 먼저 미납액으로 쌓이고, 미납액이 **수금 기준**(최소 0.10 USDC, 새 계정은 0.02 USDC부터, 가스가 오르면 더 높아요)을 넘거나 가장
오래된 수수료가 24시간이 되면 수수료 수금자가 한 번의 거래로 수수료 권한에서 가져가요. 이 거래는 Allotr가 자기 가스로
보내요. 예: 하루 1000건을 정산하는 판매자는 하루 약 16번, 하루 20건인 판매자는 한 번이에요.

**크레딧 확인:** `/settle` 전마다, 미납액 + 이번 정산에서 생길 수 있는 가장 큰 수수료가 다음 중 가장 작은 값 안에 드는지
확인해요:

- 지금 수수료 권한에서 가져갈 수 있는 금액(권한 한도, 지갑의 USDC, 컨트랙트에 준 allowance)
- **미납 상한:** 새 계정은 최소 0.50 USDC(기준의 1.25배). 다만 약 0.06 USDC에서 시작해 수금할 때마다 단계적으로 올라갑니다. 최소 1 USDC를 냈고, 만든 지 7일이 지났고, 마지막 수금이 실패하지 않은 계정은
  최소 1 USDC(기준의 3배).

들지 않으면 정산을 **아예 보내지 않고** 402를 돌려줘요(아래). 즉, 수수료 권한을 다 쓰거나 만료되면 판매가 멈춰요. 한도는
판매량보다 넉넉하게 두고 `fee_grant.low`를 지켜보세요. 권한 한도를 빠듯하게 잡지 마세요. 한도는 청구서가 아니라 상한이고,
실제로 쌓인 수수료만 가져가요. 대략: 일일 한도 ≈ 하루 정산 수 × 평균 수수료(`/pricing`) × 3, 최소 1 USDC(예: 하루 1000건
× ~0.0015 → ~5 USDC).

---

## 결과와 오류 코드

유효하지 않은 결제는 HTTP 오류가 아니에요. `/verify`와 `/settle`은 **200**으로 응답하고, 결과는 본문에 있어요.

- `/verify`: `isValid`. false면 `invalidReason`도 있어요.
- `/settle`: `success`. false면 `errorReason`도 있어요.

자주 보게 될 이유:

- **`address_not_allowed`**: 구매자나 내 주소가 제재 목록에 있어요. 제공하지 마세요. 다시 요청해도 결과는 같아요.
- **`insufficient_funds`**: 구매자의 USDC가 모자라요. 다시 402로 응답하세요.
- **`invalid_exact_evm_payload_authorization_valid_before`**: 서명한 결제가 만료됐어요. 다시 402로 응답하세요. 작업이 오래
  걸리면 `maxTimeoutSeconds`를 늘리세요.
- **`invalid_exact_evm_payload_authorization_value_mismatch`** 또는 **`invalid_exact_evm_payload_recipient_mismatch`**: 금액이나
  주소가 요청한 것과 달라요. 결과를 주지 말고, `/verify`와 `/settle`에 같은 결제 조건을 보내는지 확인하세요.
- **`invalid_exact_evm_nonce_already_used`** 또는 **`duplicate_settlement`**: 이 결제는 이전 요청에서 이미 정산됐어요. 결과를 두
  번 주지 마세요.
- **`settlement_pending`**: 거래를 보냈지만 아직 확정되지 않았어요. 거래 해시는 `transaction`에 있어요. 몇 초 뒤에 같은
  `/settle` 요청을 다시 보내세요.
- **`settlement_in_progress`**: 같은 결제를 지금 정산하고 있어요. 몇 초 뒤에 같은 `/settle` 요청을 다시 보내세요.
  지금은 이 구매자의 결제를 보낼 수 없다는 뜻일 수도 있어요(`/verify`의 `invalidReason`으로도 나와요). 이때 돈은 움직이지 않았어요.
- **`invalid_exact_evm_facilitator_insufficient_balance`**: 우리 쪽 문제이고 결제에는 이상이 없어요. 잠시 뒤에 다시 시도하세요.

`/settle` 요청은 반복해도 안전해요. 서명한 결제는 돈을 한 번만 옮길 수 있고, 수수료도 한 번만 내요.

HTTP 오류는 요청 자체에 관한 거예요:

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

**요청 제한:** IP마다 분당 120건(`/verify`, `/supported`, `/pricing`). 키마다 초당 10건, 분당 300건의 정산(구매자 한 명은 최대 약 8건과 240건). 유효하지 않은
키로는 IP마다 분당 30번까지.
`/verify`에도 키를 함께 보내세요. 그러면 `/settle`과 같은 제한이 적용되고, 우리가 정산할 수 없는 결제(허용되지 않은 주소, 수수료 크레딧 부족)는 작업을 하기 전에 거절돼요.

---

## 웹훅

선택 사항이에요. 이벤트가 생기면 Allotr가 패널에서 정한 **https** URL로 서명된 JSON 본문을 POST로 보내요. 웹훅은
에이전트의 결제 흐름에 영향을 주지 않아요. 정산 결과는 서버가 `/settle` 응답으로 바로 알 수 있으니, 웹훅은 회계, 주문
기록, 알림용이에요.

패널에서: **판매자 → 설정 단계 → 웹훅** → URL과 이벤트 → "URL 추가(서명)". **서명 비밀값**(`whsec_…`)은 한 번만 보여요.
"테스트 보내기"는 `ping` 이벤트를 보내요.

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

**구매자에게 환불하려면 어떻게 하나요?** 내 지갑에서 구매자의 주소(`/settle` 응답의 `payer`)로 USDC를 보내세요. 차지백(지불
거절)은 없어요. 정산된 결제는 구매자도 우리도 되돌릴 수 없어요.

**에이전트가 Allotr를 써야 하나요?** 아니요. 에이전트는 어떤 x402 클라이언트로든 결제하고, 퍼실리테이터가 누구인지 몰라요.

**다른 퍼실리테이터로 바꿀 수 있나요?** 네. 서버의 퍼실리테이터 URL만 바꾸면 돼요. 수수료 권한을 철회하기 전에 마지막 수수료가
걷힐 때까지 기다리세요(최대 24시간. 그러면 패널의 "미납 수수료"가 0이 돼요).

**테스트 네트워크가 있나요?** 네. 같은 서비스가 Base Sepolia에서 테스트 USDC로 돌아가요: 패널
`https://testnet.allotr.xyz/app/`, 퍼실리테이터 `https://facilitator-testnet.allotr.xyz`, 네트워크 `eip155:84532`. 거기서는
키가 `alk_test_`로 시작해요.
