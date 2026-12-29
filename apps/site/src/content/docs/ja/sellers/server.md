---
title: "サーバーをつなぐ"
description: "自分の API に x402 を加え、Allotr をファシリテーターとして使います。アカウント、キー、コード、公開前の確認。"
---

価格を示して処理をするのはあなたのサーバーです。Allotr は支払いを確認し、Base で送信し、ガス代を払います。

<ol class="flow">
<li data-from="エージェント" data-to="あなたのサーバー"><span>データを求めます</span></li>
<li data-from="あなたのサーバー" data-to="エージェント"><span>402 で価格とあなたのアドレスを返します</span></li>
<li data-from="エージェント" data-to="あなたのサーバー"><span>署名した支払いを付けてもう一度求めます</span></li>
<li data-from="あなたのサーバー" data-to="Allotr"><span><code>/verify</code>、あなたの処理、<code>/settle</code> の順</span></li>
<li data-from="あなたのサーバー" data-to="エージェント"><span>データと領収を渡します</span></li>
</ol>

<a id="setup"></a>

## アカウントを設定する

ブラウザで使える暗号資産ウォレット（拡張機能か、ウォレットアプリ内のブラウザ）が必要です。`https://app.allotr.xyz/app/sellers` を開き、メールのコード、Google、ウォレットのどれかでログインして、支払いを受け取るウォレットを連携します。**セットアップ**ページには 4 つの手順があります：

<ol class="steps">
<li>

### 手数料用の許可

「Allotr に手数料用の許可を出す」で、Allotr の手数料回収者に、あなたのウォレットから**たまったファシリテーターの手数料だけ**を引き出せる、上限つきの許可（チェーン上、SpendController コントラクト）を与えます。

- 入っている値（1 日 1 USDC まで、合計 5 USDC、90 日）は提案なので、販売量に合わせてください（おおよその計算式は[手数料とクレジット](/ja/docs/sellers/fees)）。許可は後から編集できません。上限を変えたいときは、新しい許可を与えて古いほうを取り消します。
- 署名は 2 回（USDC の `permit` + 許可）で、ETH は不要です。この許可は無料ですが、ウォレットに最低 **0.10 USDC** が必要です（空のキーによるスパム対策）。
- ヒント：**支払いを受け取るウォレットから**与えてください。売れるたびにそこにお金が入り、手数料もそこから払われます。
- **許可を使い切ると精算が止まります：** 上限に達した、許可の期限が切れた、ウォレットの USDC が足りない、のいずれかになると、新しい精算は、新しい許可を与えるまで 402（`fee_credit_insufficient`）で拒否されます。その前に [Webhook](/ja/docs/sellers/webhooks) の `fee_grant.low` でお知らせします。許可を取り消した場合も精算は止まります。

</li>
<li>

### API キー

「キーを作成」（署名）。キー（`alk_live_…`）は**1 回だけ**表示されるので、サーバーのシークレットに保存してください。下の例では、環境変数 `ALLOTR_FACILITATOR_KEY` から読み込みます。サーバーごとに別のキーを使ってください。有効なキーは 20 個まで作れ、個別に取り消せます。

</li>
<li>

### 支払いアドレス（payTo）

このリストにあるアドレスへの支払いだけが精算されます。最初のキーを作ると、連携したウォレットが自動で追加されます。ほかのアドレスの追加や削除には署名が必要です。

</li>
<li>

### サーバーに追加

方法は下のセクションにあります。

</li>
</ol>

Allotr は [一部の国](/ja/docs/troubleshooting#countries)では利用できません。

<a id="connect"></a>

## コードに加える

サーバーで変わるのは、**ファシリテーターの URL** と、`/settle` のリクエストに付ける **API キー**のヘッダーだけです。価格、`payTo`、有料のエンドポイント、エージェント側はそのままです。

<a id="official"></a>

### x402 公式パッケージ（`@x402/hono`）

`@x402/core` 2.31.0、`@x402/hono` 2.31.0、`@x402/evm` 2.31.0 で実際に確認しました：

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

`payTo` のアドレスは、パネルの**支払いアドレス**のリストに入っている必要があります。入っていないと精算は 403 を返します。

これらのパッケージも `@x402/core` の `HTTPFacilitatorClient` でファシリテーターとやり取りします。上と同じように `url` と `createAuthHeaders` を渡してください。うまくいかないときはお知らせください。

<a id="own-package"></a>

### `@allotrxyz/server`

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

支払いを検証し、ハンドラーを実行して、ハンドラーが成功したときだけ精算します。精算にいつもより時間がかかるときは、自動で問い合わせ直します（最大 45 秒）。

<a id="any-language"></a>

### ほかの言語 / 自前の x402 コード

自分のコードから 2 つのエンドポイントを呼び出します。例は[ファシリテーター API](/ja/docs/facilitator-api)のページにあります。 おすすめの順番（x402 の標準の流れ）：**検証 → 処理 → 成功したら精算**。失敗したリクエストは精算しないでください。

<a id="before-live"></a>

## 公開する前に

- **まずテストネットワークで試してください。** 変わるのはファシリテーターのアドレス、ネットワーク、キーだけです：[ネットワークとアドレス](/ja/docs/networks)。
- **「まだ」の応答に対応する。** `settlement_pending` と `settlement_in_progress` は失敗ではなく、数秒後にもう一度尋ねるという意味です：[エラーと上限](/ja/docs/sellers/errors)。
- **手数料用の許可に余裕を持たせる。** 使い切ると販売が止まります：[手数料とクレジット](/ja/docs/sellers/fees)。

**概要**ページには過去 7 日間の精算額が表示され、足りない手順があればお知らせが出ます。**精算**ページには、すべての精算とその手数料、拒否した精算とその理由が並び、CSV で書き出せます。

<a id="security"></a>

## セキュリティ

- **API キーではお金を動かせません：** できるのは「この支払いを精算する」ことだけです。漏れても、精算できるのは**あなたが許可したアドレス**だけなので、盗んだ人が自分のアドレスに精算させて手数料をあなたに払わせることはできません。気づいたらパネルで取り消してください。Allotr が保存するのはキーの SHA-256 ハッシュだけです。
- **手数料用の許可には上限があります：** 回収者が引き出せるのは許可の 1 日と合計の上限までで、しかも実際にたまった手数料の分だけです。許可はチェーン上にあり、パネルかコントラクトから直接取り消せます。
- **パネルの操作は署名つき：** キー、payTo、Webhook の URL を変えるには、アカウントに連携したウォレットの署名が必要です。メールが乗っ取られても変更できません。
- **エージェント側のリスク：** 最悪でもエージェントが失うのは、署名した額を 1 回分です。本当の信頼の問題はあなたが届けるものです。標準の流れ（検証 → 処理 → 精算）なら、失敗したリクエストでエージェントが払うことはありません。

<a id="faq"></a>

## よくある質問

### Allotr がお金を預かるのですか？

いいえ。支払いはエージェントからあなたの `payTo` アドレスに直接届きます。

### 購入者に返金するには？

あなたのウォレットから、購入者のアドレス（`/settle` の応答の `payer`）に USDC を送り返してください。チャージバックはありません。精算された支払いを、購入者や私たちが取り戻すことはできません。

### エージェントは Allotr を使う必要がありますか？

いいえ。エージェントはどの x402 クライアントでも払え、ファシリテーターが誰かを知りません。

### 別のファシリテーターに切り替えられますか？

はい。サーバーのファシリテーター URL を変えるだけです。手数料用の許可を取り消す前に、最後の手数料が回収されるまで待ってください（最大 24 時間。回収されるとパネルの「未払いの手数料」が 0 になります）。
