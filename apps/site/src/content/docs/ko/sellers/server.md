---
title: "서버 연결하기"
description: "내 API에 x402를 추가하고 Allotr를 퍼실리테이터로 쓰는 방법: 계정, 키, 코드, 공개하기 전에 확인할 것."
---

가격을 정하고 작업을 처리하는 건 내 서버예요. Allotr는 결제를 확인하고, Base로 전송하고, 가스비를 내요.

<ol class="flow">
<li data-from="에이전트" data-to="내 서버"><span>데이터를 요청해요</span></li>
<li data-from="내 서버" data-to="에이전트"><span>402로 가격과 내 주소를 알려 줘요</span></li>
<li data-from="에이전트" data-to="내 서버"><span>서명한 결제와 함께 다시 요청해요</span></li>
<li data-from="내 서버" data-to="Allotr"><span><code>/verify</code>, 작업 처리, <code>/settle</code> 순서로 진행해요</span></li>
<li data-from="내 서버" data-to="에이전트"><span>데이터와 영수증을 보내요</span></li>
</ol>

<a id="setup"></a>

## 계정 설정하기

브라우저에서 쓸 수 있는 암호화폐 지갑(확장 프로그램이나 지갑 앱에 내장된 브라우저)이 필요해요. `https://app.allotr.xyz/app/sellers`를 열어 이메일 코드, Google, 지갑 중 하나로 로그인하고, 결제를 받을 지갑을 연결하세요. 그다음 **설정 단계** 페이지에서 네 단계를 진행하세요:

<ol class="steps">
<li>

### 수수료 권한

"Allotr에 수수료 권한 주기"를 누르세요. Allotr의 수수료 징수 주소가 내 지갑에서 **쌓인 퍼실리테이터 수수료만** 가져갈 수 있도록 한도가 정해진 권한을 주는 거예요. 이 권한은 체인의 SpendController 컨트랙트에 만들어져요.

- 미리 채워진 값(하루 최대 1 USDC, 총 5 USDC, 90일)은 추천 값이니 판매량에 맞게 바꾸세요(대략적인 계산식은 [수수료와 크레딧](/ko/docs/sellers/fees)에 있어요). 권한은 나중에 수정할 수 없으니, 다른 한도가 필요하면 새 권한을 주고 이전 권한을
철회하세요.
- 서명은 두 번(USDC `permit` + 권한)이고 ETH는 필요 없어요. 이 권한을 주는 데 비용은 들지 않지만, 스팸을 막기 위해 지갑에 최소 **0.10 USDC**가 있어야 해요.
- 팁: **결제를 받는 지갑에서** 주세요. 그러면 판매할 때마다 그 지갑에 돈이 들어오고, 수수료도 거기서 나가요.
- **권한을 다 쓰면 정산이 멈춰요:** 한도를 다 쓰거나, 권한이 만료되거나, 지갑의 USDC가 모자라면 새 권한을 줄 때까지 새 정산은 402(`fee_credit_insufficient`)로 거부돼요. 그 전에 `fee_grant.low` [웹훅](/ko/docs/sellers/webhooks)이 미리 알려 줘요. 권한을 철회해도 정산이
멈춰요.

</li>
<li>

### API 키

"키 만들기(서명)"를 누르세요. 키(`alk_live_…`)는 **한 번만** 표시되니 서버의 비밀값으로 저장해 두세요. 아래 예제는 환경
변수 `ALLOTR_FACILITATOR_KEY`에서 키를 읽어요. 서버마다 다른 키를 쓰세요. 활성 키는 20개까지 만들 수 있고 하나씩 철회할 수
있어요.

</li>
<li>

### 결제 주소 (payTo)

이 목록에 있는 주소로 가는 결제만 정산돼요. 첫 키를 만들면 연결한 지갑이 자동으로 추가돼요. 다른
주소를 추가하거나 지우려면 서명이 필요해요.

</li>
<li>

### 서버에 추가하기

방법은 아래 섹션에 있어요.

</li>
</ol>

Allotr는 [일부 국가](/ko/docs/troubleshooting#countries)에서 사용할 수 없어요.

<a id="connect"></a>

## 코드에 추가하기

서버에서 바꿀 것은 **퍼실리테이터 URL**과 `/settle` 요청에 붙이는 **API 키** 헤더뿐이에요. 가격, `payTo`, 유료 엔드포인트,
에이전트 쪽은 그대로예요.

<a id="official"></a>

### x402 공식 패키지 (`@x402/hono`)

`@x402/core` 2.31.0, `@x402/hono` 2.31.0, `@x402/evm` 2.31.0으로 작동하는 것을 확인했어요:

```ts
import { Hono } from "hono";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { HTTPFacilitatorClient } from "@x402/core/server";

const facilitator = new HTTPFacilitatorClient({
  url: "https://facilitator.allotr.xyz",
  // /settle needs a key; send it with /verify too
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

`payTo` 주소는 패널의 **결제 주소** 목록에 있어야 해요. 목록에 없으면 정산 요청이 403으로 거부돼요.

다른 공식 x402 패키지도 `@x402/core`의 `HTTPFacilitatorClient`로 퍼실리테이터와 통신해요. 위와 똑같이 `url`과 `createAuthHeaders`를
넘기세요. 문제가 있으면 알려 주세요.

<a id="own-package"></a>

### `@allotrxyz/server`

우리가 만든 Hono용 미들웨어예요. 가격은 USDC 금액으로 적고, Base 메인넷에서는 `ALLOTR_NETWORK=base`를 설정하세요(기본값은 Base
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

결제를 검증하고, 핸들러를 실행한 뒤, 핸들러가 성공했을 때만 정산해요. 정산이 평소보다 오래 걸리면 자동으로 다시 요청해요(최대 45초).

유료 경로는 앱의 루트부터 정확한 전체 경로로 적으세요. 매개변수(`/users/:id`)와 와일드카드(`/files/*`)는 지원하지 않아요. 쓰면
서버가 시작되지 않고, 어떤 경로가 잘못됐는지 알려 줘요. 0.1.2 이전 버전에서는 이런 경로가 결제 없이 열렸으니, 쓰고 있다면
패키지를 업데이트하세요.

<a id="any-language"></a>

### 다른 언어 / 직접 만든 x402 코드

내 코드에서 엔드포인트 두 개를 호출하면 돼요. 예시는 [퍼실리테이터 API](/ko/docs/facilitator-api) 페이지에 있어요. 권장 순서(x402 기본 흐름)는 **검증 → 작업 처리 → 성공하면 정산**이에요. 실패한 요청은 정산하지 마세요.

<a id="before-live"></a>

## 공개하기 전에

- **먼저 테스트 네트워크에서 시험해 보세요.** 퍼실리테이터 주소, 네트워크, 키만 바꾸면 돼요: [네트워크와 주소](/ko/docs/networks).
- **아직 진행 중이라는 응답도 처리하세요.** `settlement_pending`과 `settlement_in_progress`는 실패가 아니라 몇 초 뒤 다시 요청하라는 뜻이에요: [오류와 제한](/ko/docs/sellers/errors).
- **수수료 권한의 한도를 넉넉하게 잡으세요.** 다 쓰면 판매가 멈춰요: [수수료와 크레딧](/ko/docs/sellers/fees).

**개요** 페이지에는 최근 7일 동안 정산된 금액이 나오고, 빠진 단계가 있으면 알려 줘요. **정산** 페이지에는 모든 정산과 그
수수료, 우리가 거부한 정산과 이유가 나오고, CSV로 내보낼 수 있어요.

<a id="security"></a>

## 보안

- **API 키로는 돈을 움직일 수 없어요:** 이 키로 할 수 있는 건 결제 정산을 요청하는 것뿐이에요. 키가 유출돼도 정산은 **내가 허용한 주소**로만 되니, 키를 훔친 사람이 자기 주소로 정산하면서 수수료를 나에게 떠넘길 수 없어요. 유출된 걸 알게 되면 패널에서 키를 철회하세요. Allotr는 키의
  SHA-256 해시만 저장해요.
- **수수료 권한에는 한도가 있어요:** Allotr는 권한의 일일 한도와 총한도 안에서, 그것도 실제로 쌓인 수수료만큼만 징수할 수 있어요. 권한은 체인에 있고, 패널이나 컨트랙트에서 바로 철회할 수 있어요.
- **패널 작업은 서명이 필요해요:** 키, payTo, 웹훅 URL을 바꾸려면 계정에 연결한 지갑의 서명이 필요해요. 이메일이 해킹당해도 이 설정은 바꿀 수 없어요.
- **에이전트 쪽 위험:** 최악의 경우에도 에이전트는 서명한 금액을 한 번 잃는 데 그쳐요. 정말 신뢰가 필요한 부분은 판매자가 제공하는 결과예요. 기본 흐름(검증 → 작업 → 정산)을 따르면 실패한 요청에 에이전트가 돈을 내는 일은 없어요.

<a id="faq"></a>

## 자주 묻는 질문

### Allotr가 돈을 보관하나요?

아니요. 결제 금액은 에이전트에게서 내 `payTo` 주소로 바로 들어와요.

### 구매자에게 환불하려면 어떻게 하나요?

내 지갑에서 구매자의 주소(`/settle` 응답의 `payer`)로 USDC를 보내세요. 차지백(지불
거절)은 없어요. 정산된 결제는 구매자도 우리도 되돌릴 수 없어요.

### 에이전트가 Allotr를 써야 하나요?

아니요. 에이전트는 어떤 x402 클라이언트로든 결제하고, 퍼실리테이터가 누구인지 몰라요.

### 다른 퍼실리테이터로 바꿀 수 있나요?

네. 서버의 퍼실리테이터 URL만 바꾸면 돼요. 수수료 권한은 마지막 수수료가 징수된 뒤에 철회하세요. 최대 24시간이 걸리고, 징수가 끝나면 패널의 "미납 수수료"가 0이 돼요.
