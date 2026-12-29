---
title: "AI 에이전트에게 돈 받기"
description: "에이전트가 API를 호출할 때마다 USDC를 내 지갑으로 바로 받아요. 판매하는 두 가지 방법과 여기에 쓰이는 퍼실리테이터 엔드포인트를 설명해요."
---

데이터가 필요한 에이전트가 내 API에 요청하면, API가 가격을 알려 주고, 에이전트가 결제한 뒤 답을 받아요. 이 과정을 정한 프로토콜이 [x402](https://www.x402.org/)예요. 블록체인 부분은 Allotr가 맡아서 결제를 확인하고, Base로 전송하고, 가스비를 내요. 돈은 에이전트에게서 내 주소로 바로 들어오고, 우리는 보관하지 않아요.

<a id="two-ways"></a>

## 판매하는 두 가지 방법

<div class="ways">
<div>

### 코드 없이

키로 호출하는 API가 이미 있다면 이 방법을 쓰세요. 패널에서 가격을 정하면 에이전트가 우리가 만들어 준 주소로 호출해요.

- 서버는 바꾸지 않아도 됨
- JSON으로 답하는 `GET` 엔드포인트
- 호출당 0.01 USDC부터
- 판매액의 2%와 정산 수수료

[코드 없이 판매 →](/ko/docs/sellers/no-code)

</div>
<div>

### 내 서버에서

코드 몇 줄로 API에 x402를 추가하고 Allotr를 퍼실리테이터로 써요.

- 모든 메서드, 모든 응답
- 내 주소, 내 규칙
- 원하는 가격
- 정산 수수료만

[서버 연결하기 →](/ko/docs/sellers/server)

</div>
</div>

두 방법 모두 같은 판매자 계정, 결제 주소, 수수료 권한을 써요. 코드 없이 시작했다가 나중에 내 서버로 옮겨도 돼요.

<a id="account"></a>

## 계정 설정하기

[app.allotr.xyz/app/sellers](https://app.allotr.xyz/app/sellers)를 열고 로그인한 다음 결제를 받을 지갑을 연결하세요. 그다음 **설정 단계** 페이지에서 다음을 하세요:

<ol class="steps">
<li>

### 수수료 권한 주기

수수료는 판매액에서 빠지지 않아요. 쌓아 두었다가 여기서 주는 작은 권한에서 징수해요. 추천 값은 하루 1 USDC, 전체 5 USDC, 90일이에요. 서명은 두 번 하고, 비용이나 ETH는 필요 없지만 지갑에 최소 0.10 USDC가 있어야 해요.

</li>
<li>

### API 키 만들기

서버가 결제를 정산할 때 이 키를 함께 보내요. 키는 `alk_live_`로 시작하고 한 번만 표시되니, 서버의 비밀값으로 저장해 두세요. 코드 없이 판매할 때는 필요 없어요.

</li>
<li>

### 결제 주소 확인하기

정산은 이 목록에 있는 주소로만 해요. 첫 키를 만들면 연결한 지갑이 자동으로 추가돼요. 그래서 누가 키를 훔쳐도 판매 대금을 다른 곳으로 보낼 수 없어요.

</li>
</ol>

<div class="note care">

**수수료 권한을 다 쓰면 판매가 멈춰요.** 한도를 다 썼거나, 권한이 만료됐거나, 지갑에 USDC가 부족할 때예요. 일일 한도는 예상보다 넉넉하게 잡으세요. 한도는 상한일 뿐이고, 실제로 쌓인 수수료만 징수해요.

</div>

<a id="connect"></a>

## 서버 연결하기

가격 설정과 에이전트 쪽은 표준 x402 그대로예요. 퍼실리테이터 주소와 내 키만 추가하면 돼요. 단계별 설명: [서버 연결하기](/ko/docs/sellers/server).

<div class="tabs">
<div data-label="@x402/hono">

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

</div>
<div data-label="@allotrxyz/server">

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

</div>
<div data-label="모든 언어">

아래 두 엔드포인트를 직접 호출하되 이 순서를 지키세요: **검증, 작업 처리, 성공하면 정산**. 그러면 실패한 요청에는 요금이 나가지 않아요.

```bash
curl https://facilitator.allotr.xyz/supported
```

</div>
</div>

<a id="endpoints"></a>

## 퍼실리테이터 엔드포인트

주소는 `https://facilitator.allotr.xyz`예요. Base(`eip155:8453`)에서 x402 버전 2와 `exact` 스킴으로 작동해요.

| 엔드포인트 | 키 | 하는 일 |
|---|---|---|
| `POST /verify` | 권장 | 서명된 결제를 확인만 하고 체인에 보내지는 않아요. 무료 |
| `POST /settle` | **필요** | 결제를 체인에 보내고 거래를 돌려줘요 |
| `GET /supported` | 불필요 | 지원하는 스킴과 네트워크, 전송에 쓰는 주소를 알려 줘요 |
| `GET /pricing` | 불필요 | 현재 수수료와 최근 24시간 평균을 알려 줘요 |

`/verify`와 `/settle`은 같은 본문을 받아요. 두 요청 모두 `Authorization: Bearer alk_live_…` 헤더를 붙이세요:

```json
{ "x402Version": 2, "paymentPayload": { }, "paymentRequirements": { } }
```

`/verify`는 키 없이도 응답해요. 키를 붙이면 내 계정의 요청 제한이 적용되고, 정산할 수 없는 결제(목록에 없는 주소, 수수료 크레딧 부족)는 작업을 시작하기 전에 거부돼요.

결제가 유효하지 않아도 HTTP 오류로 응답하지 않아요. 상태 코드는 200이고 이유는 본문에 있어요.

<div class="note">

**`settlement_pending`과 `settlement_in_progress`는 오류가 아니에요.** 결제가 진행 중이거나 아직 전송되지 않았다는 뜻이에요. 몇 초 뒤 같은 요청을 다시 보내세요. `/verify`에서 이 응답을 받았다면 작업을 시작하기 전에 다시 요청하세요. 모든 응답: [오류와 제한](/ko/docs/sellers/errors).

</div>

엔드포인트별 예시: [퍼실리테이터 API](/ko/docs/facilitator-api).

<a id="cost"></a>

## 비용

정산이 성공할 때마다 실제 가스비 × 1.25, 최소 0.001 USDC를 내요. 검증, 실패한 결제, 거부된 요청은 무료예요. 에이전트가 0.01 USDC를 내면 나는 0.01 USDC를 그대로 받아요. 실제로 측정해 보니 정산 1,000건에 약 1.60 USDC가 들었어요. 자세한 내용: [수수료와 크레딧](/ko/docs/sellers/fees).

<a id="security"></a>

## 보안

- **API 키로는 돈을 움직일 수 없어요:** 이 키로 할 수 있는 건 결제 정산을 요청하는 것뿐이에요. 키가 유출돼도 정산은 **내가 허용한 주소**로만 되니, 키를 훔친 사람이 자기 주소로 정산하면서 수수료를 나에게 떠넘길 수 없어요. 유출된 걸 알게 되면 패널에서 키를 철회하세요. Allotr는 키의
  SHA-256 해시만 저장해요.
- **수수료 권한에는 한도가 있어요:** Allotr는 권한의 일일 한도와 총한도 안에서, 그것도 실제로 쌓인 수수료만큼만 징수할 수 있어요. 권한은 체인에 있고, 패널이나 컨트랙트에서 바로 철회할 수 있어요.
- **판매자는 서로 분리돼 있어요:** 실패한 결제는 판매자별로 집계하고, 조치도 해당 판매자에게만 적용해요. 조치가 적용되는 동안에는 그 판매자의 일부 결제가 몇 초 더 걸리거나 구매자가 다시 시도해야 할 수 있어요.

일부 결제가 거치는 컨트랙트를 포함한 나머지는 [아키텍처와 보안](/ko/docs/security)에서 설명해요.

<a id="test"></a>

## 진짜 돈 없이 해 보기

같은 서비스가 Base Sepolia에서 테스트 USDC로 돌아가요: 패널
`https://testnet.allotr.xyz/app/`, 퍼실리테이터 `https://facilitator-testnet.allotr.xyz`, 네트워크 `eip155:84532`. 테스트 네트워크의 키는 `alk_test_`로 시작해요.
