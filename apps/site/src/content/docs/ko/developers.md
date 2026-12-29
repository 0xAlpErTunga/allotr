---
title: "개발자용: 오픈 소스 패키지"
description: "Allotr 계정 없이 x402 클라이언트, 서버 미들웨어, 퍼실리테이터 코어, 컨트랙트 SDK를 내 코드에서 쓰는 방법."
---

Allotr에서 결제에 서명하고, 검증하고, 정산하는 부분은 npm에 오픈 소스 패키지로 공개돼 있어요. **Allotr 계정 없이** 내 코드에서 쓸 수 있어요. 키는 내가 관리하고, 우리 퍼실리테이터나 relay를 쓰도록 직접 설정하지 않는 한 우리 서버를 호출하지 않아요. 라이선스는
Apache-2.0이에요.

| 패키지 | 하는 일 |
|---|---|
| [`@allotrxyz/client`](https://www.npmjs.com/package/@allotrxyz/client) | 에이전트용: 내가 정한 한도(예산, 가격 상한, 승인, 차단 목록) 안에서 402 응답에 결제해요 |
| [`@allotrxyz/server`](https://www.npmjs.com/package/@allotrxyz/server) | API용: 엔드포인트에 요금을 받아요(Hono 미들웨어) |
| [`@allotrxyz/facilitator`](https://www.npmjs.com/package/@allotrxyz/facilitator) | API용: 내 프로세스 안에서 결제를 검증하고 정산해요 |
| [`@allotrxyz/spend-controller`](https://www.npmjs.com/package/@allotrxyz/spend-controller) | [SpendController 컨트랙트](/ko/docs/spend-controller)를 읽고 서명을 만들어요 |
| [`@allotrxyz/delegation`](https://www.npmjs.com/package/@allotrxyz/delegation) | MetaMask 위임과 Coinbase spend permission을 위한 선택적 어댑터 |
| [`@allotrxyz/shared`](https://www.npmjs.com/package/@allotrxyz/shared) | 다른 패키지가 공통으로 쓰는 네트워크, USDC 주소, x402 타입 |

패키지는 ES 모듈이고 Node 22 이상이 필요해요. 프로세스 하나는 네트워크 하나에서만 작동하고, 네트워크는 환경 변수 `ALLOTR_NETWORK`로 정해요. 값은 `base` 또는 테스트 USDC를 쓰는 `base-sepolia`(기본값)예요. 프로세스를 시작하기 전에 설정하세요.

> 패키지는 아직 0.1 버전이라 버전이 올라가면서 세부 내용이 바뀔 수 있어요. 쓰는 버전을 고정해 두세요.

---

## 어떤 패키지가 필요한가요?

- **내 AI 도구가 API에 결제하게 하고 싶어요:** 패키지가 필요 없어요. [호스팅 MCP 서버](/ko/docs/agents)를 연결하세요.
- **에이전트를 직접 만들고, 에이전트에 자체 키를 주고 싶어요:** `@allotrxyz/client`를 쓰세요.
- **API를 팔고 싶어요:** `@allotrxyz/server`와 퍼실리테이터를 쓰거나, x402 공식 패키지를 쓰세요. 자세한 내용은 [판매자 안내서](/ko/docs/sellers)에 있어요.
- **호스팅 퍼실리테이터에 의존하고 싶지 않아요:** 내 서버 안에서 `@allotrxyz/facilitator`를 실행하세요.

---

## 자기 지갑을 가진 에이전트

```bash
npm install @allotrxyz/client viem
```

```ts
import { privateKeyToAccount } from "viem/accounts";
import { createPaidFetch, PolicyRejectedError, usdc, USDC_ASSET } from "@allotrxyz/client";
import { JsonFileLedgerStore } from "@allotrxyz/client/node";

const paidFetch = createPaidFetch({
  signer: privateKeyToAccount(process.env.AGENT_PRIVATE_KEY as `0x${string}`),
  policy: {
    assets: [USDC_ASSET],
    maxPerRequest: usdc("0.05"),
    budget: { limit: usdc("1"), window: "24h" },
    confirmAbove: { threshold: usdc("0.02"), confirm: ({ url, amount }) => askSomeone(url, amount) },
  },
  ledgerStore: new JsonFileLedgerStore("data/ledger.json"),
});

try {
  const res = await paidFetch("https://demo.allotr.xyz/api/joke");
  console.log(await res.json());
} catch (e) {
  if (e instanceof PolicyRejectedError) console.log("not paid:", e.message);
  else throw e;
}

// Your own way of asking; anything but true means "don't pay".
async function askSomeone(url: string, amount: bigint) {
  return false;
}
```

에이전트 주소에는 USDC를 조금만 두세요. 이 방식에서는 체인이 아니라 내 프로그램이 한도를 지켜요. ETH는 필요 없어요. 가스비는
판매자의 퍼실리테이터가 내요.

**정책**

| 옵션 | 하는 일 |
|---|---|
| `assets` | 쓸 수 있는 토큰과 네트워크(필수) |
| `maxPerRequest` | 결제 한 번의 최대 금액 |
| `budget` | 전체(`"total"`) 또는 최근 24시간(`"24h"`) 동안의 최대 금액 |
| `confirmAbove` | 기준을 넘는 결제를 하기 전에 내 함수를 호출해 확인받아요 |
| `allowedHosts`, `allowedPayTo` | 여기에 적은 사이트나 주소에만 결제해요 |
| `maxValiditySeconds` | 서명한 결제가 유효한 시간(기본값 120) |

**알아 두면 좋은 점**

- **서명하기 전에 결제 금액을 예산에서 먼저 떼어 둬요.** 판매자가 결제를 확인해 주지 않아도 나중에 그 서명을 쓸 수 있기 때문에, 서명이 만료될 때까지 그 금액을 묶어 둬요. 그다음 `paidFetch.reconcile()`이 체인을 확인하고 풀어 줘요. 이때 체인을 읽는 함수가 필요해요. 아래 예제를 보세요.
- **지출 장부는 기본적으로 메모리에 저장돼요.** 위 예제처럼 파일 저장소를 쓰면 프로그램을 다시 시작해도 장부가 유지돼요.
- **리디렉션은 따라가지 않아요.** 그래서 서명이 다른 사이트로 넘어갈 수 없어요.
- **돈만 받고 아무것도 주지 않는 판매자**는 차단 목록(`paidFetch.blocklist`)에 들어가요. 7일 안에 경고를 두 번 받으면 24시간,
  그다음 7일, 그 뒤에는 영구 차단돼요.

체인에서 결제를 확인하려면 viem 클라이언트로 만든 함수 두 개를 넘기세요:

```ts
import { createPublicClient, http, type Chain } from "viem";
import { base } from "viem/chains";
import { viemAuthorizationChecker, viemSettlementVerifier } from "@allotrxyz/client";

const chain = createPublicClient({ chain: base as Chain, transport: http() });
const checks = {
  isAuthorizationUsed: viemAuthorizationChecker(chain),
  verifySettlement: viemSettlementVerifier(chain),
};
// createPaidFetch({ ...checks, signer, policy })
```

---

## 자체 퍼실리테이터를 쓰는 유료 API

`@allotrxyz/server`는 호스팅 퍼실리테이터([예제](/ko/docs/sellers/server#own-package))와도, 내 프로세스 안에서 실행하는 퍼실리테이터와도 함께 쓸 수 있어요:

```bash
npm install @allotrxyz/server @allotrxyz/facilitator hono viem
```

```ts
import { Hono } from "hono";
import { paymentMiddleware } from "@allotrxyz/server";
import { createNodeFacilitator } from "@allotrxyz/facilitator/node";

const { facilitator } = createNodeFacilitator({
  privateKey: process.env.FACILITATOR_PRIVATE_KEY as `0x${string}`, // pays the gas: keep a little ETH on it
  dbPath: "data/settlements.db",
});

const app = new Hono();
app.use(
  paymentMiddleware(facilitator, {
    "GET /api/data": { price: "0.01", payTo: "0xYOUR_WALLET", description: "Example paid data" },
  }),
);
app.get("/api/data", (c) => c.json({ ok: true }));
```

이 키는 가스비를 내는 데만 쓰이고, 결제 금액은 `payTo`로 바로 들어가요. 이 용도로만 쓸 키를 따로 만들고, 키 하나로는 프로세스 하나만 실행하고, `BASE_MAINNET_RPC_URL`에 내 RPC 주소를 설정하세요. 이 부분은 Node 24 이상이 필요해요(내장 SQLite를 써요).

기본 설정에서는 결제를 검증하고 핸들러를 실행한 뒤, 핸들러가 성공했을 때만 정산해요. 처리 비용이 큰 작업이라면 경로에
`flow: "upfront"`를 넣어 먼저 정산하게 할 수 있어요.

---

## 권한 읽기

`@allotrxyz/spend-controller`에는 컨트랙트의 ABI, 권한을 읽는 함수, 서명이 필요한 모든 작업의 EIP-712 메시지가 들어 있어요:

```ts
import { createPublicClient, http } from "viem";
import { base } from "viem/chains";
import { availableToTopUp, readGrant } from "@allotrxyz/spend-controller";

const client = createPublicClient({ chain: base, transport: http() });
const grant = await readGrant(client, 1n);
console.log(grant.owner, grant.agent, await availableToTopUp(client, 1n)); // in µUSDC
```

---

## 전체 서비스 직접 운영하기

호스팅 서비스(MCP 서버, 패널, relay, 퍼실리테이터)도 같은 [GitHub 저장소](https://github.com/0xAlpErTunga/allotr)에 있고, 내 컴퓨터에서 직접 실행할 수 있어요. 준비할 것은
[Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md)(영어)에 나와 있어요.
라이선스(FSL-1.1-ALv2)에 따라 Allotr와 경쟁하는 서비스로 제공할 수는 없고, 각 버전은 2년 뒤 Apache-2.0으로 바뀌어요.

버그를 찾았거나 필요한 기능이 있나요? GitHub에 이슈를 열어 주세요. 보안 문제는 이슈 대신
[security@allotr.xyz](mailto:security@allotr.xyz)로 보내 주세요.
