---
title: "サーバーをつなぐ"
description: "自分の API に x402 を追加し、Allotr をファシリテーターとして使う方法です。アカウントの設定、キー、コード、公開前の確認を順に説明します。"
---

価格の提示とリクエストの処理は、あなたのサーバーが行います。Allotr は支払いを確認し、Base に送信し、ガス代を払います。

<ol class="flow">
<li data-from="エージェント" data-to="あなたのサーバー"><span>データをリクエストします</span></li>
<li data-from="あなたのサーバー" data-to="エージェント"><span>402 で価格とあなたのアドレスを返します</span></li>
<li data-from="エージェント" data-to="あなたのサーバー"><span>署名した支払いを付けてもう一度リクエストします</span></li>
<li data-from="あなたのサーバー" data-to="Allotr"><span><code>/verify</code>、サーバーの処理、<code>/settle</code> の順に進めます</span></li>
<li data-from="あなたのサーバー" data-to="エージェント"><span>データとレシートを返します</span></li>
</ol>

<a id="setup"></a>

## アカウントを設定する

ブラウザで使える暗号資産ウォレット（拡張機能か、ウォレットアプリ内のブラウザ）が必要です。`https://app.allotr.xyz/app/sellers` を開き、メールのコード、Google、ウォレットのどれかでログインして、支払いを受け取るウォレットを連携します。**セットアップ**ページには 4 つの手順があります。

<ol class="steps">
<li>

### 手数料用の許可

「Allotr に手数料用の許可を出す」で、上限つきの許可をチェーン上（SpendController コントラクト）に作ります。この許可で Allotr があなたのウォレットから引き出せるのは、**たまったファシリテーターの手数料だけ**です。

- あらかじめ入っている値（1 日 1 USDC まで、合計 5 USDC、90 日）は目安なので、販売量に合わせて変えてください（おおよその計算式は[手数料とクレジット](/ja/docs/sellers/fees)にあります）。許可はあとから編集できません。上限を変えたいときは、新しい許可を出して古いほうを取り消します。
- 署名は 2 回（USDC の `permit` + 許可）で、ETH は不要です。この許可は無料ですが、ウォレットに最低 **0.10 USDC** が必要です（使う予定のないキーの大量作成を防ぐため）。
- ヒント：許可は、**支払いを受け取るウォレットから**出すのがおすすめです。売れるたびにそのウォレットにお金が入り、手数料もそこから払えます。
- **許可が使えなくなると精算が止まります：** 上限に達したとき、許可の期限が切れたとき、ウォレットの USDC が足りないときは、新しい許可を出すまで、以降の精算が 402（`fee_credit_insufficient`）で拒否されます。その前に [Webhook](/ja/docs/sellers/webhooks) の `fee_grant.low` でお知らせします。許可を取り消した場合も精算は止まります。

</li>
<li>

### API キー

「キーを作成」を押して署名します。キー（`alk_live_…`）は **1 回しか**表示されないので、サーバーのシークレットに保存してください。下の例では、環境変数 `ALLOTR_FACILITATOR_KEY` から読み込みます。サーバーごとに別のキーを使ってください。有効なキーは 20 個まで作れ、個別に取り消せます。

</li>
<li>

### 支払いアドレス（payTo）

このリストにあるアドレスへの支払いだけが精算されます。最初のキーを作ると、連携したウォレットが自動で追加されます。ほかのアドレスの追加や削除には署名が必要です。

</li>
<li>

### サーバーに追加

方法は下のセクションで説明します。

</li>
</ol>

Allotr は[一部の国](/ja/docs/troubleshooting#countries)では利用できません。

<a id="connect"></a>

## コードに追加する

サーバーで変わるのは、**ファシリテーターの URL** と、`/settle` のリクエストに付ける **API キー**のヘッダーだけです。価格、`payTo`、有料のエンドポイント、エージェント側はそのままです。

<a id="official"></a>

### x402 公式パッケージ（`@x402/hono`）

`@x402/core` 2.31.0、`@x402/hono` 2.31.0、`@x402/evm` 2.31.0 で動作を確認しています。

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

`payTo` のアドレスは、パネルの**支払いアドレス**のリストに入っている必要があります。入っていない場合、精算は拒否され、403 が返ります。

これ以外の公式パッケージも、`@x402/core` の `HTTPFacilitatorClient` でファシリテーターとやり取りします。上と同じように `url` と `createAuthHeaders` を渡してください。うまくいかないときはお知らせください。

<a id="own-package"></a>

### `@allotrxyz/server`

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

支払いを検証し、ハンドラーを実行して、ハンドラーが成功したときだけ精算します。精算にいつもより時間がかかるときは、自動で再確認します（最大 45 秒）。

有料にするパスは、アプリの最上位（`/`）から省略せず正確に書いてください。パラメーター（`/users/:id`）とワイルドカード（`/files/*`）には対応していません。使うとサーバーは起動せず、どのパスが誤っているかを表示します。0.1.2 より前のバージョンでは、こうしたパスが支払いなしで応答していました。使っている場合はパッケージを更新してください。

<a id="any-language"></a>

### ほかの言語 / 自前の x402 コード

自分のコードから 2 つのエンドポイントを呼び出します。例は[ファシリテーター API](/ja/docs/facilitator-api)のページにあります。おすすめの順番は、x402 の標準の流れと同じ**検証 → 処理 → 成功したら精算**です。失敗したリクエストは精算しないでください。

<a id="before-live"></a>

## 公開する前に

- **まずテストネットワークで試してください。** 変わるのはファシリテーターのアドレス、ネットワーク、キーだけです。詳しくは[ネットワークとアドレス](/ja/docs/networks)をご覧ください。
- **処理中を示す応答に対応してください。** `settlement_pending` と `settlement_in_progress` は失敗ではなく、数秒後にもう一度リクエストしてほしいという意味です。詳しくは[エラーと上限](/ja/docs/sellers/errors)をご覧ください。
- **手数料用の許可に余裕を持たせてください。** 使い切ると販売が止まります。詳しくは[手数料とクレジット](/ja/docs/sellers/fees)をご覧ください。

**概要**ページには過去 7 日間の精算額が表示され、終わっていない手順があればお知らせが出ます。**精算**ページでは、すべての精算とその手数料、拒否された精算とその理由を確認でき、CSV で書き出せます。

<a id="security"></a>

## セキュリティ

- **API キーではお金を動かせません：** キーでできるのは、支払いの精算を依頼することだけです。漏れても、精算できるのは**あなたが許可したアドレス**だけなので、盗んだ人が自分のアドレスに精算させて手数料をあなたに払わせることはできません。漏れに気づいたら、パネルでキーを取り消してください。Allotr が保存するのはキーの SHA-256 ハッシュだけです。
- **手数料用の許可には上限があります：** 引き出せるのは許可の 1 日の上限と合計の上限までで、しかも実際にたまった手数料の分だけです。許可はチェーン上にあり、パネルからでも、コントラクトで直接でも取り消せます。
- **パネルの操作には署名が必要です：** キー、payTo、Webhook の URL を変えるには、アカウントに連携したウォレットの署名が要ります。メールアカウントが乗っ取られても、変更されることはありません。
- **エージェント側のリスク：** 最悪の場合でも、エージェントが失うのは署名した 1 回分の額だけです。エージェントが本当に信頼しなければならないのは、代金に見合うものをあなたが提供するかどうかです。標準の流れ（検証 → 処理 → 精算）なら、失敗したリクエストでエージェントが払うことはありません。

<a id="faq"></a>

## よくある質問

### Allotr がお金を預かるのですか？

いいえ。支払いはエージェントからあなたの `payTo` アドレスに直接届きます。

### 購入者に返金するには？

あなたのウォレットから、購入者のアドレス（`/settle` の応答の `payer`）に USDC を送り返してください。チャージバックはありません。精算された支払いは、購入者にも Allotr にも取り消せません。

### エージェントは Allotr を使う必要がありますか？

いいえ。エージェントはどの x402 クライアントからでも支払えます。どのファシリテーターが使われているかを意識することもありません。

### 別のファシリテーターに切り替えられますか？

はい。サーバーのファシリテーター URL を変えるだけです。手数料用の許可を取り消す前に、最後の手数料が回収されるまで待ってください（最大 24 時間。回収されるとパネルの「未払いの手数料」が 0 になります）。
