---
title: "Webhook"
description: "支払いの精算、失敗、手数料用の許可の残り不足を、署名つきでサーバーに知らせます。"
---

任意です。イベントが起きると、Allotr はパネルで設定した **https** の URL に署名つきの JSON 本文を POST します。Webhook はエージェントの支払いの流れには影響しません。精算の結果はサーバーが `/settle` の応答ですぐにわかるので、Webhook は会計、注文の記録、通知のためのものです。

<a id="setup"></a>

## 設定する

パネルの**販売者 → セットアップ → Webhook** で URL とイベントを選び、「URL を追加（署名）」を押します。**署名用シークレット**（`whsec_…`）は 1 回だけ表示されます。「テストを送る」で `ping` イベントが届きます。

<a id="events"></a>

## イベント

| イベント | いつ | `data` |
|---|---|---|
| `settlement.succeeded` | 精算がチェーンに載った。手数料が計算されると送られる（数秒）。2 分以内に計算できなければ `fee: null` | `transaction`, `payer`, `payTo`, `amount`, `fee`, `settledAt` |
| `settlement.failed` | `/settle` が失敗を返した（無効な支払い、残高不足…） | `payer`, `payTo`, `amount`, `reason`, `transaction` |
| `settlement.rejected` | クレジットが足りず精算を試みなかった（402）。アカウントごとに 10 分に 1 回まで | `payTo`, `amount`, `reason` |
| `fees.collected` | たまった手数料を手数料用の許可から回収した | `collection`, `grantId`, `amount`, `transaction`, `charges` |
| `fee_grant.low` | 手数料用の許可から回収できる額が少なくなった（未払い額の上限の 2 倍未満。1 回） | `collectable`, `debtCap`, `grants` |
| `ping` | パネルからのテスト | `message` |

<div class="note good">

1 つだけ選ぶなら `fee_grant.low` を。販売が止まる前に知らせます。

</div>

<a id="body"></a>

## 届く内容

```json
{
  "id": "evt_…",
  "type": "settlement.succeeded",
  "created": 1795948688,
  "network": "eip155:8453",
  "data": { "transaction": "0x…", "payer": "0x…", "payTo": "0x…", "amount": "1000", "fee": "1824", "settledAt": 1795948687 }
}
```

金額は µUSDC（小数 6 桁）の文字列です：`"1000"` = 0.001 USDC。

**ヘッダー：** `Allotr-Signature: t=<UNIX 秒>,v1=<hex>`、`Allotr-Event-Id`、`Allotr-Event-Type`。

<a id="verify"></a>

## 署名を確かめる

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

<a id="delivery"></a>

## 配信と再送

- **2xx** を返す = 配信完了。それ以外（10 秒のタイムアウト、3xx を含む。リダイレクトはたどらない）は再試行されます：30 秒、2 分、10 分、30 分、1 時間、3 時間、6 時間、12 時間（合計 9 回、約 1 日）。
- **少なくとも 1 回：** 同じイベントが複数回届くことがあるので、`id` で重複を除いてください。順番は保証されません。
- 3 日間何も受け取らない URL は無効になります。パネルで再び有効にできます。パネルには最近の配信と失敗の理由が表示されます。
- URL は公開の https アドレスでなければなりません（ローカルやプライベートネットワークのアドレスは拒否）。アカウントごとに最大 5 つの URL。
