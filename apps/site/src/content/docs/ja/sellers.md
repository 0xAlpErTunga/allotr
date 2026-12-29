---
title: "AI エージェントから代金を受け取る"
description: "エージェントから呼び出しごとに USDC で、直接あなたのウォレットに受け取ります。2 つの方法と、その裏にあるファシリテーターのエンドポイント。"
---

データが欲しいエージェントは、あなたの API に尋ね、価格を知り、支払い、答えを受け取ります。このためのプロトコルが [x402](https://www.x402.org/) です。ブロックチェーンの部分は Allotr が引き受けます。支払いを確認し、Base で送信し、ガス代を払います。お金はエージェントからあなたのアドレスへ直接届き、私たちが預かることはありません。

<a id="two-ways"></a>

## 売り方は 2 つ

<div class="ways">
<div>

### コードなし

キーで動く API がある場合。価格はパネルで決め、エージェントは私たちが用意するアドレスから呼び出します。

- サーバーは変更なし
- JSON を返す `GET` エンドポイント
- 1 回 0.01 USDC から
- 売上の 2% と精算の手数料

[コードなしで販売 →](/ja/docs/sellers/no-code)

</div>
<div>

### 自分のサーバーで

数行で API に x402 を加え、Allotr をファシリテーターとして使います。

- メソッドも応答の種類も自由
- 自分のアドレス、自分のルール
- 価格は自由
- 精算の手数料だけ

[サーバーをつなぐ →](/ja/docs/sellers/server)

</div>
</div>

どちらも同じ販売者アカウント、支払いアドレス、手数料用の許可を使います。コードなしで始めて、あとから自分のサーバーに移れます。

<a id="account"></a>

## アカウントを設定する

[app.allotr.xyz/app/sellers](https://app.allotr.xyz/app/sellers) を開いてログインし、支払いを受け取るウォレットを連携します。次に**セットアップ**ページで：

<ol class="steps">
<li>

### 手数料用の許可を与える

手数料は売上から引かれません。たまった分を、ここで与える小さな許可から回収します。おすすめの値は 1 日 1 USDC、合計 5 USDC、90 日です。署名は 2 回で、無料、ETH も不要ですが、ウォレットに 0.10 USDC 以上が必要です。

</li>
<li>

### API キーを作る

支払いを精算するときにサーバーが送ります。`alk_live_` で始まり、1 回だけ表示されるので、サーバーのシークレットに保存してください。コードなし販売では不要です。

</li>
<li>

### 支払いアドレスを確認する

精算するのは、このリストにあるアドレスだけです。最初のキーを作ると、連携したウォレットが追加されます。キーが盗まれても、売上を別の場所へ送ることはできません。

</li>
</ol>

<div class="note care">

**手数料用の許可を使い切ると、販売が止まります。** 上限に達したとき、期限が切れたとき、ウォレットの USDC が足りないときに起こります。1 日の上限は見込みより十分高くしておいてください。これは天井で、回収するのは実際の手数料だけです。

</div>

<a id="connect"></a>

## サーバーをつなぐ

価格とエージェント側は標準の x402 のままです。加えるのはファシリテーターのアドレスとキーだけです。手順は[サーバーをつなぐ](/ja/docs/sellers/server)にあります。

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

私たち自身の Hono 用ミドルウェアです。価格は USDC の金額で、Base のメインネットでは `ALLOTR_NETWORK=base` を設定します（初期値は Base Sepolia）。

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

下の 2 つのエンドポイントを自分で、この順番で呼び出します：**検証、処理、成功したら精算**。こうすると、失敗したリクエストに代金はかかりません。

```bash
curl https://facilitator.allotr.xyz/supported
```

</div>
</div>

<a id="endpoints"></a>

## ファシリテーターのエンドポイント

アドレスは `https://facilitator.allotr.xyz` です。Base（`eip155:8453`）で、x402 バージョン 2 と `exact` スキームで動きます。

| エンドポイント | キー | はたらき |
|---|---|---|
| `POST /verify` | 推奨 | 署名済みの支払いを、送信せずに検証します。無料 |
| `POST /settle` | **必要** | 支払いをチェーンに送信し、取引を返します |
| `GET /supported` | 不要 | スキーム、ネットワーク、送信元アドレス |
| `GET /pricing` | 不要 | 現在の手数料と過去 24 時間の平均 |

`/verify` と `/settle` の本文は同じです。どちらにも `Authorization: Bearer alk_live_…` ヘッダーを付けてください：

```json
{ "x402Version": 2, "paymentPayload": { }, "paymentRequirements": { } }
```

`/verify` はキーなしでも応答します。キーを付けるとあなた自身の上限が適用され、精算できない支払い（リストにないアドレス、手数料クレジットの不足）は、処理の前に拒否されます。

無効な支払いは HTTP エラーではありません。ステータスは 200 で、理由は本文にあります。

<div class="note">

**`settlement_pending` と `settlement_in_progress` はエラーではありません。** 支払いは送信中か、まだ送信できていません。数秒後に同じリクエストをもう一度送ってください。`/verify` からの応答なら、処理の前にもう一度尋ねてください。応答の一覧：[エラーと上限](/ja/docs/sellers/errors)。

</div>

各エンドポイントの例：[ファシリテーター API](/ja/docs/facilitator-api)。

<a id="cost"></a>

## 費用

精算が成功するごとに、実際のガス代 × 1.25（最低 0.001 USDC）を払います。検証、失敗した支払い、拒否されたリクエストは無料です。エージェントが 0.01 USDC 払えば、0.01 USDC が届きます。測定では 1,000 回の精算で約 1.60 USDC でした。詳しくは[手数料とクレジット](/ja/docs/sellers/fees)。

<a id="security"></a>

## セキュリティ

- **API キーではお金を動かせません：** できるのは「この支払いを精算する」ことだけです。漏れても、精算できるのは**あなたが許可したアドレス**だけなので、盗んだ人が自分のアドレスに精算させて手数料をあなたに払わせることはできません。気づいたらパネルで取り消してください。Allotr が保存するのはキーの SHA-256 ハッシュだけです。
- **手数料用の許可には上限があります：** 回収者が引き出せるのは許可の 1 日と合計の上限までで、しかも実際にたまった手数料の分だけです。許可はチェーン上にあり、パネルかコントラクトから直接取り消せます。
- **販売者は互いに分けて扱われます：** 失敗した支払いは販売者ごとに記録し、対応もその販売者だけに行います。その間、その販売者への支払いの一部は数秒長くかかったり、購入者がもう一度試す必要があったりします。

一部の支払いが通るコントラクトを含め、残りは[アーキテクチャとセキュリティ](/ja/docs/security)で説明しています。

<a id="test"></a>

## 本物のお金を使わずに試す

同じサービスが Base Sepolia でテスト用 USDC を使って動いています：パネル `https://testnet.allotr.xyz/app/`、ファシリテーター `https://facilitator-testnet.allotr.xyz`、ネットワーク `eip155:84532`。そこではキーは `alk_test_` で始まります。
