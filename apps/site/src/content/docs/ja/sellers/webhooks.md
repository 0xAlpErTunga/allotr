---
title: "Webhook"
description: "支払いが精算されたとき、失敗したとき、手数料用の許可の残りが少なくなったときに、署名つきの通知をサーバーに送ります。"
---

Webhook の設定は任意です。イベントが起きると、Allotr はパネルで設定した **https** の URL に署名つきの JSON を POST します。Webhook はエージェントの支払いの流れには影響しません。精算の結果は `/settle` の応答ですぐにわかるので、Webhook は会計、注文の記録、通知などに使います。

<a id="setup"></a>

## 設定する

パネルの**販売者 → セットアップ → Webhook** で URL とイベントを選び、「URL を追加（署名）」を押します。**署名用シークレット**（`whsec_…`）は 1 回だけ表示されます。「テストを送る」を押すと `ping` イベントが届きます。

<a id="events"></a>

## イベント

| イベント | いつ | `data` |
|---|---|---|
| `settlement.succeeded` | 精算がチェーンに記録された。手数料の計算が終わりしだい（数秒で）送信。2 分以内に計算できなければ `fee: null` | `transaction`, `payer`, `payTo`, `amount`, `fee`, `settledAt` |
| `settlement.failed` | `/settle` が失敗を返した（無効な支払い、残高不足など） | `payer`, `payTo`, `amount`, `reason`, `transaction` |
| `settlement.rejected` | クレジットが足りず、精算を行わなかった（402）。アカウントごとに 10 分に 1 回まで | `payTo`, `amount`, `reason` |
| `fees.collected` | たまった手数料を手数料用の許可から回収した | `collection`, `grantId`, `amount`, `transaction`, `charges` |
| `fee_grant.low` | 手数料用の許可から回収できる額が少なくなった（未払い額の上限の 2 倍未満。通知は 1 回） | `collectable`, `debtCap`, `grants` |
| `ping` | パネルからのテスト | `message` |

<div class="note good">

1 つだけ選ぶなら `fee_grant.low` がおすすめです。販売が止まる前に通知が届きます。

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

金額は µUSDC（小数 6 桁）の文字列です。たとえば `"1000"` は 0.001 USDC です。

**ヘッダー：** `Allotr-Signature: t=<UNIX 秒>,v1=<hex>`、`Allotr-Event-Id`、`Allotr-Event-Type`。

<a id="verify"></a>

## 署名を確かめる

**署名は必ず確認してください**（`v1` = HMAC-SHA256(シークレット, `"<t>.<生の本文>"`)）。JSON として解析する**前に、受信したままのテキスト**で確認し、`t` が 5 分より古ければ拒否します（リプレイ攻撃対策）。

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

- **2xx** を返すと配信完了です。それ以外は再送します（10 秒のタイムアウトと 3xx も含みます。リダイレクトはたどりません）。再送の間隔は 30 秒、2 分、10 分、30 分、1 時間、3 時間、6 時間、12 時間です（合計 9 回、約 1 日）。
- **配信は「少なくとも 1 回」です：** 同じイベントが複数回届くことがあるので、`id` で重複を除いてください。届く順番は保証されません。
- 3 日間一度も配信に成功しなかった URL は無効になります。パネルで再び有効にできます。最近の配信と失敗の理由もパネルで確認できます。
- URL は公開の https アドレスにしてください（ローカルやプライベートネットワークのアドレスは拒否されます）。URL はアカウントごとに最大 5 つです。
