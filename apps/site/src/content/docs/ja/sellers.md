---
title: "販売者向け：Allotr のファシリテーターに切り替える"
description: "x402 で課金する API のための設定、接続、手数料、エラーコード、Webhook。"
order: 10
group: sellers
---

API が [x402](https://www.x402.org/) で課金しているなら（HTTP 402 → エージェントが署名した支払いを送る → あなたが精算する）、精算は **Allotr のファシリテーター**に任せられます。エージェントの支払いは**あなたのウォレットに直接**届き、私たちが取引をチェーンに送ってガス代を払います。サーバー側に暗号資産のインフラ（RPC、ガス用ウォレット、nonce の管理）は要りません。

> **Base でオープンベータ中：** Base（`eip155:8453`）、USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`。誰でもアカウントを作れます。テスト用 USDC で試すなら：`https://facilitator-testnet.allotr.xyz`、`eip155:84532`、キーは `alk_test_` で始まります。

| | |
|---|---|
| ファシリテーターの URL | `https://facilitator.allotr.xyz` |
| パネル | `https://app.allotr.xyz/app/` → **ファシリテーター**セクション |
| プロトコル | x402 v2、`exact` スキーム（EIP-3009 `transferWithAuthorization`） |
| 手数料 | 精算が成功するごとに：**実際のガス代 × 1.25、最低 0.001 USDC**。検証は無料 |

目次：[しくみ](#しくみ) · [設定（パネル）](#1-設定パネルで1-回だけ) · [サーバーをつなぐ](#2-サーバーをつなぐ) · [エージェントに見つけてもらう](#エージェントに見つけてもらう) · [手数料とクレジット](#手数料とクレジット) · [エラーコード](#エラーコード) · [Webhook](#webhook) · [セキュリティ](#セキュリティ) · [よくある質問](#よくある質問)

---

## しくみ

```
エージェント ──(1) GET /api/data──────────────▶ あなたのサーバー ──▶ 402 + 支払い条件（価格、payTo = あなたのウォレット）
エージェント ──(2) 署名した支払い (PAYMENT-SIGNATURE)▶ あなたのサーバー ──(3) POST /verify ─▶ Allotr ファシリテーター
                                               あなたのサーバー：処理をする
                                               あなたのサーバー ──(4) POST /settle + API キー ─▶ Allotr ファシリテーター ──▶ チェーン
エージェント ◀──(5) データ + 領収 (PAYMENT-RESPONSE)── あなたのサーバー
                                               （後で、任意）Allotr ──Webhook──▶ あなたのサーバー
```

- エージェントは Allotr について何も知らず、知る必要もありません。どの x402 クライアントでも払えます。
- お金はエージェントからあなたの `payTo` アドレスへ**直接**届き、Allotr が持つことはありません。
- 私たちの手数料は支払いから引かれません。エージェントが 0.01 払えば、あなたは 0.01 受け取ります。手数料は未払い額として記録し、あなたが与える**手数料の許可**からまとめて回収します（[下記](#手数料とクレジット)）。

---

## 1. 設定（パネルで、1 回だけ）

`https://app.allotr.xyz/app/` を開きます。

1. **ログイン：** メールのコードかウォレット（SIWE）で。
2. **ウォレットを連携：** 支払いを受け取るウォレットを連携します（署名）。お金を動かす操作や設定の変更にはすべて、このウォレットの署名が必要です。メールでのログインだけでは足りません。
3. **手数料の許可を与える：** ファシリテーター →「Allotr に手数料の許可を与える」。Allotr の手数料回収者に、あなたのウォレットから**たまったファシリテーターの手数料だけ**を引き出せる、上限つきの許可（チェーン上、SpendController コントラクト）を与えます。
   - 上限は与えるときに選びます。パネルに入っている値（1 日 1 USDC まで、合計 5 USDC、90 日）は提案にすぎないので、販売量に合わせてください（おおよその計算式は[下記](#手数料とクレジット)）。許可はチェーン上で後から編集できないので、上限を変えたいときは新しい許可を与えて古いほうを取り消します。
   - **許可を使い切ると精算が止まります：** 1 日か合計の上限に達した、許可の期限が切れた、ウォレットの USDC が足りない、のいずれかになると、新しい精算は新しい許可を与えるまで 402（`fee_credit_insufficient`）で拒否されます。Webhook の `fee_grant.low` が事前に知らせます。許可はパネルからいつでも取り消せます（取り消すと精算も止まります）。
   - 署名は 2 回（USDC の `permit` + 許可）で、ETH は不要、取引は Allotr が送ります。許可は無料ですが、ウォレットに最低 **0.10 USDC** が必要です（空のキーによるスパム対策）。
   - ヒント：**支払いを受け取るウォレットから**与えてください。売れるたびにそのウォレットにお金が入り、手数料はそこから払われます。
4. **API キーを作る：** ファシリテーター →「キーを作成」（署名）。キー（`alk_live_…`）は**1 回だけ**表示されるので、サーバーのシークレット（たとえば環境変数 `ALLOTR_FACILITATOR_KEY`）に保存してください。サーバーごとにキーを作り、個別に取り消せます。
5. **許可した受け取りアドレス（payTo）：** このリストにあるアドレスへの支払いだけが精算されます。最初のキーを作ると、アカウントに連携したウォレットが自動で追加されます。ほかのアドレスの追加や削除には署名が必要です。

どれかの手順が足りないと、ファシリテーターセクションの上部に案内が表示されます。

---

## 2. サーバーをつなぐ

サーバーで変わるのは、**ファシリテーターの URL** と、`/settle` のリクエストに付ける **API キー**のヘッダーだけです。価格、`payTo`、有料のエンドポイント、エージェント側はそのままです。

### x402 公式パッケージ（`@x402/hono`）— 確認済み

`@x402/core` 2.31.0、`@x402/hono` 2.31.0、`@x402/evm` 2.31.0 で実際に確認しました：

```ts
import { Hono } from "hono";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { HTTPFacilitatorClient } from "@x402/core/server";

const facilitator = new HTTPFacilitatorClient({
  url: "https://facilitator.allotr.xyz",
  // /settle needs a key; /verify and /supported are open.
  createAuthHeaders: async () => ({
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

`payTo` のアドレスは、パネルの**許可した受け取りアドレス**のリストに入っている必要があります。入っていないと精算は 403 を返します。

### ほかの公式パッケージ（`@x402/express`、`@x402/next` …）

これらのパッケージも `@x402/core` の `HTTPFacilitatorClient` でファシリテーターとやり取りします。上と同じように `url` と `createAuthHeaders` を渡してください。うまくいかないときはお知らせください。

### ほかの言語 / 自前の x402 コード

ファシリテーターは標準の x402 v2 HTTP インターフェースを提供します：

| エンドポイント | キー | 説明 |
|---|---|---|
| `GET /supported` | 不要 | 対応するスキーム/ネットワークと署名者のアドレス |
| `POST /verify` | 不要 | `{ x402Version, paymentPayload, paymentRequirements }` → `{ isValid, invalidReason?, invalidMessage?, payer? }` |
| `POST /settle` | **必要** | 同じ本文 → `{ success, transaction, network, payer?, amount?, errorReason?, errorMessage? }` |
| `GET /pricing` | 不要 | 現在の価格と、過去 24 時間の平均手数料 |

`/settle` のリクエストには `Authorization: Bearer alk_live_…` ヘッダーを付けます。例：

```bash
curl https://facilitator.allotr.xyz/supported
curl https://facilitator.allotr.xyz/pricing
```

おすすめの順番（x402 の標準の流れ）：**検証 → 処理 → 成功したら精算**。失敗したリクエストは精算しないでください。

### `@allotrxyz/server`

私たち自身の Hono 用ミドルウェアです。価格は USDC の金額で、Base のメインネットでは `ALLOTR_NETWORK=base` を設定します（初期値は Base Sepolia）。

```bash
npm install @allotrxyz/server hono viem
```

```ts
import { Hono } from "hono";
import { paymentMiddleware, httpFacilitator } from "@allotrxyz/server";

const facilitator = httpFacilitator("https://facilitator.allotr.xyz", { apiKey: process.env.FACILITATOR_API_KEY });

const app = new Hono();
app.use(
  paymentMiddleware(facilitator, {
    "GET /api/data": { price: "0.01", payTo: "0xYOUR_WALLET", description: "Example paid data" },
  }),
);
app.get("/api/data", (c) => c.json({ ok: true }));
```

支払いを検証し、ハンドラーを実行して、ハンドラーが成功したときだけ精算します。

---

## エージェントに見つけてもらう

ファシリテーターは、自身を通して精算された有料エンドポイントの公開**サービスカタログ**を持っています。Allotr を使うエージェントは `list_services` でこのカタログを検索でき、パネルのサービスページにも表示されます。無料で、登録は不要です。

掲載するには、エンドポイントの 402 応答に x402 の [`bazaar` 拡張](https://github.com/x402-foundation/x402/blob/main/specs/extensions/bazaar.md)で説明を付けます。`@allotrxyz/server` では、ルートに `discovery` と `service` を追加します。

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

この情報を含む最初の支払いがあなたの API キーで精算されると、ファシリテーターは支払いなしでエンドポイントを一度呼び出します。402 を返し、支払い先がアカウントで許可されたアドレスのいずれかであれば掲載されます。価格、説明、名前はこの応答から読み取り、購入者から送られた内容は使いません。

- 掲載されるのは `https` の `GET` と `POST` のエンドポイントだけです。クエリパラメーターは掲載内容に含まれません。`/users/:id` のようなルートテンプレートは 1 件として掲載されます。
- エンドポイントは 1 日 1 回、再確認されます。3 回続けて確認に失敗するか、30 日間支払いがないと一覧から外れ、次の支払いの後に戻ります。
- パネルの**ファシリテーター → ディレクトリ**で、自分のエンドポイントや掲載されない理由を確認でき、1 件ずつ、またはすべてを非表示にできます。
- `/settle` の応答には、情報が受け入れられたかどうかを示す `EXTENSION-RESPONSES` ヘッダー（base64 の JSON）が付きます。

カタログは誰でも読めます。

```bash
curl "https://facilitator.allotr.xyz/discovery/search?query=weather"
curl "https://facilitator.allotr.xyz/discovery/resources?limit=20"
```

カタログへの掲載は販売者の認証ではありません。認証済みの販売者として表示するには、同じパネルのページでドメインを証明してください。

---

## 手数料とクレジット

**手数料：** 精算が成功するごとに、その取引の**実際の**ガス代（L2 の実行 + L1 のデータ手数料、領収から）× ETH/USD（Chainlink）× **1.25**、最低 **0.001 USDC**。検証（`/verify`）、失敗した精算、拒否されたリクエストは無料です。無料枠はありません。現在の値：`GET /pricing`。

ガス代に上乗せする 25% が Allotr の取り分です。実測した精算の例（ガス約 86k、1 回あたりガス代約 0.00128 USDC）では、1,000 回の精算でかかるのは約 **1.60 USDC** で、そのうち 1.28 USDC がネットワークへのガス代、**0.32 USDC** が Allotr に残ります。ガス価格は変わるので、この数字も変わります。ガス代が 0.0008 USDC より安いときは最低額 0.001 が適用され、1,000 回の精算は 1 USDC です。

**回収：** 手数料はまず未払い額としてたまり、未払い額が**回収しきい値**（最低 0.10 USDC、ガスが上がると高くなる）を超えるか、いちばん古い手数料が 24 時間たつと、手数料回収者が 1 回の取引であなたの手数料の許可から引き出します。この取引は Allotr が自分のガスで送ります。例：1 日 1000 回精算する販売者では 1 日約 16 回、1 日 20 回の販売者では 1 回です。

**クレジットの確認：** `/settle` のたびに、未払い額 + この精算で考えられる最大の手数料が、次のうちいちばん小さい値に収まるかを確認します：

- 手数料の許可から今引き出せる額（許可の上限、ウォレットの USDC、コントラクトに与えた allowance）
- **未払い額の上限：** 新しいアカウントはしきい値の 1.25 倍。最低 1 USDC を払い、作成から 7 日たち、直近の回収が失敗していないアカウントは最低 1 USDC（しきい値の 3 倍）。

収まらなければ精算は**送られず**、402 を返します（下記）。つまり、手数料の許可を使い切るか期限が切れると、販売が止まります。上限は販売量より十分に高くしておき、`fee_grant.low` に注意してください。許可の上限をぎりぎりにしないでください。上限は請求額ではなく天井で、引き出されるのは実際にたまった手数料だけです。目安：1 日の上限 ≈ 1 日の精算数 × 平均手数料（`/pricing`）× 3、最低 1 USDC（たとえば 1 日 1000 回 × ~0.0015 → ~5 USDC）。

---

## エラーコード

`/settle` と `/verify` では、無効な支払いは HTTP エラーではありません。応答は **200** で、結果は本文の `isValid` / `success` と `invalidReason` / `errorReason` に入ります。HTTP エラーはリクエストそのものに関するものです：

| コード | `error` | 意味 | 対処 |
|---|---|---|---|
| 400 | — | 本文が不正（`x402Version`、`paymentPayload`、`paymentRequirements` のどれかがない） | リクエストを直す |
| 401 | `api_key_required` | `/settle` にキーがない、またはキーが無効か取り消されている | パネルでキーを作成 / 確認する |
| 402 | `fee_credit_insufficient` | 手数料のクレジットが足りない：手数料の許可がない、残りが少ない、または未払い額の上限に達した | `message` を読む。パネルで許可を与える / 上限を上げる。未払い額の上限なら次の回収のあとに解消する |
| 403 | `pay_to_not_allowed` | `payTo` が許可したアドレスにない | パネルでアドレスを追加する |
| 413 | — | 本文が 16 KB を超える | — |
| 429 | `rate_limited` | レート制限。`Retry-After` ヘッダーの時間だけ待つ | — |
| 500 | `internal_error` | 想定外のエラー | もう一度試す。続くならお知らせください |

**レート制限：** IP ごとに 1 分 120 リクエスト（`/verify`、`/supported`、`/pricing`）。キーごとに 1 秒 10 回・1 分 300 回の精算。無効なキーでは IP ごとに 1 分 30 回まで。

---

## Webhook

任意です。イベントが起きると、Allotr はパネルで設定した **https** の URL に署名つきの JSON 本文を POST します。Webhook はエージェントの支払いの流れには影響しません。精算の結果はサーバーが `/settle` の応答ですぐにわかるので、Webhook は会計、注文の記録、通知のためのものです。

パネル → ファシリテーター → **Webhook** → URL + イベント →「URL を追加（署名）」。**署名用シークレット**（`whsec_…`）は 1 回だけ表示されます。「テストを送信」で `ping` イベントが届きます。

| イベント | いつ | `data` |
|---|---|---|
| `settlement.succeeded` | 精算がチェーンに載った。手数料が計算されると送られる（数秒）。2 分以内に計算できなければ `fee: null` | `transaction`, `payer`, `payTo`, `amount`, `fee`, `settledAt` |
| `settlement.failed` | `/settle` が失敗を返した（無効な支払い、残高不足…） | `payer`, `payTo`, `amount`, `reason`, `transaction` |
| `settlement.rejected` | クレジットが足りず精算を試みなかった（402）。アカウントごとに 10 分に 1 回まで | `payTo`, `amount`, `reason` |
| `fees.collected` | たまった手数料を手数料の許可から回収した | `collection`, `grantId`, `amount`, `transaction`, `charges` |
| `fee_grant.low` | 手数料の許可から回収できる額が少なくなった（未払い額の上限の 2 倍未満。1 回） | `collectable`, `debtCap`, `grants` |
| `ping` | パネルからのテスト | `message` |

金額は µUSDC（小数 6 桁）の文字列です：`"1000"` = 0.001 USDC。

**本文：**

```json
{
  "id": "evt_…",
  "type": "settlement.succeeded",
  "created": 1795948688,
  "network": "eip155:8453",
  "data": { "transaction": "0x…", "payer": "0x…", "payTo": "0x…", "amount": "1000", "fee": "1824", "settledAt": 1795948687 }
}
```

**ヘッダー：** `Allotr-Signature: t=<UNIX 秒>,v1=<hex>`、`Allotr-Event-Id`、`Allotr-Event-Type`。

**署名を確認する**（`v1` = HMAC-SHA256(シークレット, `"<t>.<生の本文>"`)）。JSON として解析する**前に、生のテキスト**で確認し、`t` が 5 分より古ければ拒否します（再送対策）：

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

**配信のルール：**

- **2xx** を返す = 配信完了。それ以外（10 秒のタイムアウト、3xx を含む。リダイレクトはたどらない）は再試行されます：30 秒、2 分、10 分、30 分、1 時間、3 時間、6 時間、12 時間（合計 9 回、約 1 日）。
- **少なくとも 1 回：** 同じイベントが複数回届くことがあるので、`id` で重複を除いてください。順番は保証されません。
- 3 日間何も受け取らない URL は無効になります。パネルで再び有効にできます。パネルには最近の配信と失敗の理由が表示されます。
- URL は公開の https アドレスでなければなりません（ローカルやプライベートネットワークのアドレスは拒否）。アカウントごとに最大 5 つの URL。

---

## セキュリティ

- **API キーではお金を動かせません：** できるのは「この支払いを精算する」ことだけです。漏れても、精算できるのは**あなたが許可したアドレス**だけなので、盗んだ人が自分のアドレスに精算させて手数料をあなたに払わせることはできません。気づいたらパネルで取り消してください。Allotr が保存するのはキーの SHA-256 ハッシュだけです。
- **手数料の許可には上限があります：** 回収者が引き出せるのは許可の 1 日と合計の上限までで、しかも実際にたまった手数料の分だけです。許可はチェーン上にあり、パネルかコントラクトから直接取り消せます。
- **パネルの操作は署名つき：** キー、payTo、Webhook の URL を変えるには、アカウントに連携したウォレットの署名が必要です。メールが乗っ取られても変更できません。
- **エージェント側のリスク：** 最悪でもエージェントが失うのは、署名した額を 1 回分です。本当の信頼の問題はあなたが届けるものです。標準の流れ（検証 → 処理 → 精算）なら、失敗したリクエストでエージェントが払うことはありません。

---

## よくある質問

**Allotr がお金を預かるのですか？** いいえ。支払いはエージェントからあなたの `payTo` アドレスに直接届きます。

**手数料は支払いから差し引かれますか？** いいえ。支払いは全額受け取れ、手数料は別に、まとめて手数料の許可から回収します。

**なぜ請求書ではなく手数料の許可なのですか？** 精算のガス代を私たちが先に払うので、許可によって未払いのリスクを小さく決まった額（未払い額の上限）に抑えられます。カードも請求書も要らず、アカウントは数分で作れます。

**エージェントは Allotr を使う必要がありますか？** いいえ。エージェントはどの x402 クライアントでも払え、ファシリテーターが誰かを知りません。

**別のファシリテーターに戻せますか？** はい。サーバーのファシリテーター URL を変えるだけです。手数料の許可を取り消す前に、最後の手数料が回収されるまで待ち（最大 24 時間。パネルの「未払いの手数料」が 0 になったら）、そのあとパネルから取り消してください。

**テストネットワークはありますか？** はい。同じサービスが Base Sepolia でテスト用 USDC を使って動いています：パネル `https://testnet.allotr.xyz/app/`、ファシリテーター `https://facilitator-testnet.allotr.xyz`、ネットワーク `eip155:84532`。そこではキーは `alk_test_` で始まります。
