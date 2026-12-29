---
title: "찾게 하고 인증받기"
description: "유료 엔드포인트를 에이전트가 찾는 카탈로그에 올리고, 도메인과 결제 주소가 내 것임을 증명해요."
---

에이전트가 나를 찾고 믿게 하는 두 가지가 있어요. 둘 다 무료예요.

| | 서비스 카탈로그 | 인증된 판매자 |
|---|---|---|
| 보여 주는 것 | 내 유료 엔드포인트와 가격 | 도메인과 결제 주소의 주인이 같음 |
| 방법 | 우리 퍼실리테이터를 거친 첫 결제 뒤 자동으로 | 도메인에 둔 파일과 서명으로 |
| 우리 퍼실리테이터가 필요한가요? | 네 | 아니요 |

<a id="catalog"></a>

## 카탈로그에 올리기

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

<a id="verified"></a>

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

<div class="note care">

**인증은 신원에 대한 것이지 품질에 대한 것이 아니에요.** 30일 안에 서로 다른 계정 10개가 내가 돈만 받고 아무것도 주지 않았다고
신고하면, 모든 Allotr 사용자에게 문제 있는 판매자로 표시돼요. 같은 페이지에서 이의를 제기할 수 있고, 우리가 검토해요.

</div>

- 계정 하나에 도메인을 10개까지, 도메인마다 결제 주소를 5개까지 등록할 수 있어요. 하위 도메인은 별도의 도메인이에요. 유료
  엔드포인트가 있는 도메인을 등록하세요.
- 파일은 하루에 한 번 확인해요. 세 번 연속 실패하면 도메인이 정지되고 이메일로 알려 드려요. 파일이 다시 맞으면 돌아와요.
