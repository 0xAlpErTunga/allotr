---
title: "エラーと上限"
description: "支払いやリクエストに対するファシリテーターの応答ごとに、データを返してよいか、いつ再リクエストするかを説明します。"
---

支払いが無効でも HTTP エラーにはなりません。`/verify` と `/settle` は **200** を返し、結果は本文に入ります。

- `/verify` の結果は `isValid` です。false のときは `invalidReason` も入ります。
- `/settle` の結果は `success` です。false のときは `errorReason` も入ります。

<div class="note care">

**データを返すのは、`success` が `true` のときだけにしてください。** 処理が済んでいても、支払いが失敗したら結果を返さないでください。

</div>

<a id="again"></a>

## もう一度リクエストする

次の応答では、支払いがまだ成立する可能性があります。同じリクエストをもう一度送ってください。

- **`settlement_pending`**：取引は送信しましたが、まだ確定していません。ハッシュは `transaction` に入っています。数秒後に同じ `/settle` リクエストをもう一度送ってください。
- **`settlement_in_progress`**：支払いを精算している途中か、まだ送信できていません。数秒後に同じリクエストをもう一度送ってください。`/verify` がこの応答を返すこともあります。その場合は、処理を行う前にもう一度検証してください。理由はメッセージ（`errorMessage`、`/verify` では `invalidMessage`）に入っています。
- **`unexpected_verify_error`** または **`unexpected_settle_error`**：チェーンを読み取れないなどの理由で、結果を確かめられませんでした。取引は送信していません。少し待てば、同じ支払いをもう一度試せます。
- **`invalid_exact_evm_facilitator_insufficient_balance`**：Allotr 側の問題で、支払いには問題ありません。少し待ってからもう一度試してください。

`/settle` のリクエストは繰り返しても安全です。同じ署名の支払いでお金が動くのは 1 回だけで、手数料も 1 回分しかかかりません。

<a id="refused"></a>

## 支払いが拒否された場合

- **`address_not_allowed`**：購入者またはあなたのアドレスが制裁リストに載っています。データを返さないでください。もう一度送っても結果は変わりません。
- **`insufficient_funds`**：購入者の USDC が足りません。もう一度 402 を返してください。
- **`invalid_exact_evm_payload_authorization_valid_before`**：署名した支払いの期限が切れています。もう一度 402 を返してください。処理に時間がかかる場合は `maxTimeoutSeconds` を長くします。
- **`invalid_exact_evm_payload_authorization_value_mismatch`** または **`invalid_exact_evm_payload_recipient_mismatch`**：金額かアドレスが、あなたの指定したものと違います。データは返さずに、`/verify` と `/settle` に同じ支払い条件を送っているか確認してください。
- **`invalid_exact_evm_nonce_already_used`** または **`duplicate_settlement`**：この支払いは、以前のリクエストですでに精算されています。データを二重に返さないでください。
- **`invalid_exact_evm_smart_wallet_unsupported`** または **`invalid_exact_evm_unsupported_signature`**：購入者がスマートウォレットから支払っています。スマートウォレットの精算にはまだ対応していないため、購入者は通常のウォレットで支払う必要があります。

<a id="http"></a>

## HTTP エラー

支払いではなく、リクエスト自体の問題です。

| コード | `error` | 意味 | 対処 |
|---|---|---|---|
| 400 | — | 本文が正しくない（`x402Version`、`paymentPayload`、`paymentRequirements` のどれかがない） | リクエストを直す |
| 401 | `api_key_required` | `/settle` にキーがない、またはキーが無効か取り消されている | パネルでキーを作成 / 確認する |
| 402 | `fee_credit_insufficient` | 手数料のクレジットが足りない：手数料用の許可がない、残りが足りない、または未払い額の上限に達した | `message` で理由を確認し、パネルで新しい許可を出す（セットアップの手順 1）。未払い額の上限が理由なら、次の回収のあとに解消する |
| 403 | `pay_to_not_allowed` | `payTo` が許可したアドレスに含まれていない | パネルでアドレスを追加する（セットアップの手順 3） |
| 403 | `region_blocked` | アカウントが 1 週間を超えて[利用できない国](/ja/docs/troubleshooting#countries)から使われている | 別の国からパネルを開く |
| 413 | — | 本文が 16 KB を超える | — |
| 429 | `rate_limited` | レート制限を超えた | `Retry-After` ヘッダーの時間だけ待つ |
| 500 | `internal_error` | 想定外のエラー | もう一度試す。続く場合は Allotr に連絡する |
| 503 | `sanctions_unavailable` | 制裁リストを今は読み取れない | 1 分後にもう一度試す |

<a id="limits"></a>

## レート制限

`/verify`、`/supported`、`/pricing` は IP ごとに 1 分 120 リクエストまでです。精算はキーごとに 1 秒 10 回、1 分 300 回までです（購入者が 1 人だけの場合は、最大で約 8 回と 240 回）。無効なキーでの試行は IP ごとに 1 分 30 回までです。
`/verify` にもキーを付けてください。`/settle` と同じ上限が適用され、精算できない支払い（許可されていないアドレスへの支払いや、手数料クレジットが足りない場合）は、処理を行う前に拒否されます。

<a id="payment-limits"></a>

## そのほかの上限

| | |
|---|---|
| アカウントごとの API キー | 20 |
| アカウントごとの Webhook の URL | 5 |
| アカウントごとの確認済みドメイン | 10 |
