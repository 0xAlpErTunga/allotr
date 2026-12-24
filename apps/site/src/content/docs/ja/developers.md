---
title: "開発者向け：オープンソースのパッケージ"
description: "x402 クライアント、サーバー用ミドルウェア、ファシリテーターのコア、コントラクトの SDK を、Allotr のアカウントなしで自分のコードに組み込めます。"
order: 22
group: reference
---

Allotr のうち、支払いに署名し、確認し、精算する部分は、npm でオープンソースのパッケージとして公開しています。**Allotr のアカウントなしで**自分のコードに組み込めます。鍵はあなたの手元に残り、私たちのファシリテーターか relay を選ばない限り、私たちのサーバーを呼び出すことはありません。ライセンスは Apache-2.0 です。

| パッケージ | すること |
|---|---|
| [`@allotrxyz/client`](https://www.npmjs.com/package/@allotrxyz/client) | エージェント向け：あなたが決めた上限（予算、1 回の最大額、承認、ブロックリスト）の範囲で 402 応答に支払う |
| [`@allotrxyz/server`](https://www.npmjs.com/package/@allotrxyz/server) | API 向け：エンドポイントに課金する（Hono のミドルウェア） |
| [`@allotrxyz/facilitator`](https://www.npmjs.com/package/@allotrxyz/facilitator) | API 向け：自分のプロセスの中で支払いを検証し精算する |
| [`@allotrxyz/spend-controller`](https://www.npmjs.com/package/@allotrxyz/spend-controller) | [SpendController コントラクト](/ja/docs/spend-controller)の読み取りと、そのための署名 |
| [`@allotrxyz/delegation`](https://www.npmjs.com/package/@allotrxyz/delegation) | MetaMask の delegation と Coinbase の spend permission のための任意のアダプター |
| [`@allotrxyz/shared`](https://www.npmjs.com/package/@allotrxyz/shared) | ほかのパッケージが共有するもの：ネットワーク、USDC のアドレス、x402 の型 |

パッケージは ES モジュールで、Node 22 以降で動きます。1 つのプロセスで使えるネットワークは 1 つで、環境変数 `ALLOTR_NETWORK` で選びます。`base` か、テスト用 USDC の `base-sepolia`（初期値）です。プロセスを起動する前に設定してください。

> パッケージはバージョン 0.1 なので、バージョンによって細かい部分が変わることがあります。使うバージョンを固定してください。

---

## どれを使えばいいですか？

- **AI ツールに API の支払いをさせたい：** パッケージは要りません。[ホスティング版の MCP サーバー](/ja/docs/agents)をつないでください。
- **自分でエージェントを書いていて、そのエージェントが自分の鍵を持つ：** `@allotrxyz/client`。
- **API を売っている：** `@allotrxyz/server` とファシリテーター、または x402 の公式パッケージ。[販売者ガイド](/ja/docs/sellers)をご覧ください。
- **ホスティングされたファシリテーターに頼りたくない：** `@allotrxyz/facilitator` を自分のサーバーの中で動かします。

---

## 自分のウォレットを持つエージェント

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

エージェントのアドレスに置く USDC は少額にしてください。ここでの上限はチェーン上ではなく、あなたのプログラムの中にあります。ETH は不要で、ガス代は販売者のファシリテーターが払います。

**ポリシー**

| オプション | すること |
|---|---|
| `assets` | 使ってよいトークンとネットワーク（必須） |
| `maxPerRequest` | 1 回の支払いの最大額 |
| `budget` | 合計（`"total"`）または過去 24 時間（`"24h"`）の最大額 |
| `confirmAbove` | しきい値を超える支払いの前に、あなたの関数に確認する |
| `allowedHosts`, `allowedPayTo` | これらのサイトやアドレスにだけ支払う |
| `maxValiditySeconds` | 署名した支払いの有効時間（初期値は 120） |

**知っておくとよいこと**

- **予算は署名の前に確保されます。** 販売者が支払いを確認しなくても、署名の期限が切れるまではその額が確保されたままです。販売者がまだ使えるからです。期限のあとに `paidFetch.reconcile()` を呼ぶと、チェーンを確認して解放します。これにはチェーンを読むための関数が必要です（下記）。
- **台帳は初期設定ではメモリ上にあります。** 上の例のようにファイルに保存すれば、再起動しても予算の記録が残ります。
- **リダイレクトはたどりません。** 署名が別のサイトに渡ることはありません。
- **支払いを受けても何も渡さない販売者**はブロックリスト（`paidFetch.blocklist`）に入ります。7 日以内に警告が 2 回になると 24 時間、次に 7 日間、その後は永久にブロックします。

支払いをチェーン上で確認するには、viem のクライアントから作った 2 つの関数を渡します：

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

## 自前のファシリテーターで動かす有料 API

`@allotrxyz/server` は、ホスティングされたファシリテーター（[例](/ja/docs/sellers#allotrxyzserver)）でも、自分のプロセスの中で動くファシリテーターでも使えます：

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

この鍵が払うのはガス代だけで、支払いは `payTo` に直接届きます。この用途には別の鍵を使い、1 つの鍵につき 1 つのプロセスで動かし、自分の RPC アドレスを `BASE_MAINNET_RPC_URL` に設定してください。この部分には Node 24 以降が必要です（組み込みの SQLite を使うため）。

初期設定では、支払いを検証し、ハンドラーを実行して、ハンドラーが成功したときだけ精算します。処理に大きなコストがかかる場合は、ルートに `flow: "upfront"` を付けると先に精算します。

---

## 許可を読み取る

`@allotrxyz/spend-controller` には、コントラクトの ABI、許可を読み取る関数、すべての署名操作の EIP-712 メッセージが入っています：

```ts
import { createPublicClient, http } from "viem";
import { base } from "viem/chains";
import { availableToTopUp, readGrant } from "@allotrxyz/spend-controller";

const client = createPublicClient({ chain: base, transport: http() });
const grant = await readGrant(client, 1n);
console.log(grant.owner, grant.agent, await availableToTopUp(client, 1n)); // in µUSDC
```

---

## サービス全体を動かす

ホスティングされたサービス（MCP サーバー、パネル、relay、ファシリテーター）も同じ [GitHub リポジトリ](https://github.com/0xAlpErTunga/allotr)にあり、自分のマシンで動かせます。必要なものは [Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md)（英語）に書いてあります。ライセンス（FSL-1.1-ALv2）では、競合するサービスとして提供することは認められていません。各バージョンは 2 年後に Apache-2.0 になります。

不具合を見つけたり、足りないものがあったりしたら、GitHub で issue を立ててください。セキュリティの問題は、issue ではなく [security@allotr.xyz](mailto:security@allotr.xyz) までお知らせください。
