---
title: "AI エージェントから代金を受け取る"
description: "呼び出しごとの代金を、エージェントから直接あなたのウォレットに USDC で受け取れます。2 つの販売方法と、それを支えるファシリテーターのエンドポイントを説明します。"
---

データが必要なエージェントは、あなたの API にリクエストを送り、返ってきた価格を支払って、データを受け取ります。このためのプロトコルが [x402](https://www.x402.org/) です。ブロックチェーンに関わる処理は Allotr が引き受け、支払いの確認、Base への送信、ガス代の支払いを行います。お金はエージェントからあなたのアドレスへ直接届き、Allotr が預かることはありません。

<a id="two-ways"></a>

## 2 つの販売方法

<div class="ways">
<div>

### コードなし

API キーで使う API がすでにある場合の方法です。価格はパネルで決め、エージェントは Allotr が用意するアドレスを通して呼び出します。

- サーバーの変更は不要
- JSON を返す `GET` エンドポイント
- 1 回 0.01 USDC から
- 売上の 2% と精算の手数料

[コードなしで販売 →](/ja/docs/sellers/no-code)

</div>
<div>

### 自分のサーバーで

数行のコードで API に x402 を追加し、Allotr をファシリテーターとして使います。

- メソッドも応答の形式も自由
- アドレスもルールも自分で決められる
- 価格は自由
- 精算の手数料だけ

[サーバーをつなぐ →](/ja/docs/sellers/server)

</div>
</div>

どちらも同じ販売者アカウント、支払いアドレス、手数料用の許可を使います。コードなしで始めて、あとから自分のサーバーでの販売に切り替えることもできます。

<a id="account"></a>

## アカウントを設定する

[app.allotr.xyz/app/sellers](https://app.allotr.xyz/app/sellers) を開いてログインし、支払いを受け取るウォレットを連携します。続いて、**セットアップ**ページで次の設定をします。

<ol class="steps">
<li>

### 手数料用の許可を出す

手数料は売上からは引かれません。たまった分を、ここで出す少額の許可から回収します。おすすめの値は 1 日 1 USDC、合計 5 USDC、90 日です。署名は 2 回で、費用も ETH もかかりませんが、ウォレットに 0.10 USDC 以上が必要です。

</li>
<li>

### API キーを作る

支払いを精算するときに、サーバーが送るキーです。`alk_live_` で始まります。1 回しか表示されないので、サーバーのシークレットに保存してください。コードなし販売では不要です。

</li>
<li>

### 支払いアドレスを確認する

精算できるのは、このリストにあるアドレスへの支払いだけです。最初のキーを作ると、連携したウォレットが自動で追加されます。キーが盗まれても、売上を別の場所へ送ることはできません。

</li>
</ol>

<div class="note care">

**手数料用の許可が使えなくなると、販売が止まります。** 上限に達したとき、期限が切れたとき、ウォレットの USDC が足りないときです。1 日の上限は、見込みより十分高くしておいてください。上限を高くしても、回収するのは実際の手数料だけです。

</div>

<a id="connect"></a>

## サーバーをつなぐ

価格の設定もエージェント側も、標準の x402 のままです。追加するのはファシリテーターのアドレスとキーだけです。手順は[サーバーをつなぐ](/ja/docs/sellers/server)にあります。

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

Allotr 製の Hono 用ミドルウェアです。価格は USDC の金額で、Base のメインネットでは `ALLOTR_NETWORK=base` を設定します（初期値は Base Sepolia）。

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
<div data-label="ほかの言語">

下の 2 つのエンドポイントを自分のコードから呼び出します。順番は**検証、処理、成功したら精算**です。この順番なら、失敗したリクエストに代金はかかりません。

```bash
curl https://facilitator.allotr.xyz/supported
```

</div>
</div>

<a id="endpoints"></a>

## ファシリテーターのエンドポイント

アドレスは `https://facilitator.allotr.xyz` です。Base（`eip155:8453`）上の x402 バージョン 2 と `exact` スキームに対応しています。

| エンドポイント | キー | はたらき |
|---|---|---|
| `POST /verify` | 推奨 | 署名済みの支払いを、送信せずに検証します。無料 |
| `POST /settle` | **必要** | 支払いをチェーンに送信し、取引を返します |
| `GET /supported` | 不要 | スキーム、ネットワーク、送信元アドレス |
| `GET /pricing` | 不要 | 現在の手数料と過去 24 時間の平均 |

`/verify` と `/settle` の本文は同じです。どちらにも `Authorization: Bearer alk_live_…` ヘッダーを付けてください。

```json
{ "x402Version": 2, "paymentPayload": { }, "paymentRequirements": { } }
```

`/verify` はキーなしでも応答します。キーを付けるとあなた自身の上限が適用され、精算できない支払い（リストにないアドレスへの支払いや、手数料クレジットが足りない場合）は、処理の前に拒否されます。

支払いが無効でも HTTP エラーにはなりません。ステータスは 200 で、理由は本文に入ります。

<div class="note">

**`settlement_pending` と `settlement_in_progress` はエラーではありません。** 支払いは送信中か、まだ送信できていない状態です。数秒後に同じリクエストをもう一度送ってください。`/verify` がこの応答を返したときは、処理の前にもう一度検証してください。応答の一覧は[エラーと上限](/ja/docs/sellers/errors)にあります。

</div>

各エンドポイントの例は[ファシリテーター API](/ja/docs/facilitator-api)にあります。

<a id="cost"></a>

## 費用

精算が成功するごとに、実際のガス代 × 1.25（最低 0.001 USDC）がかかります。検証、失敗した支払い、拒否されたリクエストは無料です。エージェントが 0.01 USDC 払えば、0.01 USDC がそのまま届きます。実測では、1,000 回の精算で約 1.60 USDC でした。詳しくは[手数料とクレジット](/ja/docs/sellers/fees)をご覧ください。

<a id="security"></a>

## セキュリティ

- **API キーではお金を動かせません：** キーでできるのは、支払いの精算を依頼することだけです。漏れても、精算できるのは**あなたが許可したアドレス**だけなので、盗んだ人が自分のアドレスに精算させて手数料をあなたに払わせることはできません。漏れに気づいたら、パネルでキーを取り消してください。Allotr が保存するのはキーの SHA-256 ハッシュだけです。
- **手数料用の許可には上限があります：** 引き出せるのは許可の 1 日の上限と合計の上限までで、しかも実際にたまった手数料の分だけです。許可はチェーン上にあり、パネルからでも、コントラクトで直接でも取り消せます。
- **販売者は互いに分けて扱われます：** 支払いの失敗は販売者ごとに記録し、対策もその販売者だけに適用します。対策中は、その販売者への支払いの一部に数秒余計に時間がかかったり、購入者がもう一度試す必要があったりします。

一部の支払いで使われるコントラクトなど、そのほかの点は[アーキテクチャとセキュリティ](/ja/docs/security)で説明しています。

<a id="test"></a>

## 本物のお金を使わずに試す

同じサービスが Base Sepolia でも、テスト用 USDC を使って動いています。パネルは `https://testnet.allotr.xyz/app/`、ファシリテーターは `https://facilitator-testnet.allotr.xyz`、ネットワークは `eip155:84532` です。テスト用のキーは `alk_test_` で始まります。
