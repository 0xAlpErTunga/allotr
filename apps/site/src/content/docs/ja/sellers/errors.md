---
title: "エラーと上限"
description: "支払いやリクエストに対するファシリテーターの応答、渡してよいか、いつ尋ね直すか。"
---

無効な支払いは HTTP エラーではありません。`/verify` と `/settle` は **200** を返し、結果は本文に入ります。

- `/verify`：`isValid`。false のときは `invalidReason` も入ります。
- `/settle`：`success`。false のときは `errorReason` も入ります。

<div class="note care">

**`success` が `true` のときだけ渡してください。** 処理が済んでいても、支払いが失敗したら結果は渡さないでください。

</div>

<a id="again"></a>

## もう一度尋ねる

支払いはまだ有効かもしれません。同じリクエストをもう一度送ってください。

- **`settlement_pending`**：取引は送信しましたが、まだ確定していません。ハッシュは `transaction` にあります。数秒後に同じ `/settle` リクエストをもう一度送ってください。
- **`settlement_in_progress`**：支払いをちょうど精算しているところか、まだ送信できていません。数秒後に同じリクエストをもう一度送ってください。`/verify` がこの応答を返すこともあります。その場合は、処理を行う前にもう一度尋ねてください。理由はメッセージ欄（`errorMessage`、`/verify` では `invalidMessage`）にあります。
- **`unexpected_verify_error`** または **`unexpected_settle_error`**：チェーンを読み取れないなどの理由で、結果を確かめられませんでした。何も送信していません。同じ支払いを少し後にもう一度試せます。
- **`invalid_exact_evm_facilitator_insufficient_balance`**：私たちの側の問題で、支払いには問題ありません。少し待ってからもう一度試してください。

`/settle` のリクエストは繰り返しても安全です。署名した支払いでお金が動くのは 1 回だけで、手数料も 1 回分です。

<a id="refused"></a>

## 支払いが拒否された

- **`address_not_allowed`**：購入者またはあなたのアドレスが制裁リストに載っています。提供しないでください。もう一度送っても結果は変わりません。
- **`insufficient_funds`**：購入者の USDC が足りません。もう一度 402 を返してください。
- **`invalid_exact_evm_payload_authorization_valid_before`**：署名した支払いの期限が切れています。もう一度 402 を返してください。処理に時間がかかる場合は `maxTimeoutSeconds` を長くします。
- **`invalid_exact_evm_payload_authorization_value_mismatch`** または **`invalid_exact_evm_payload_recipient_mismatch`**：金額かアドレスが、あなたの求めたものと違います。何も渡さず、`/verify` と `/settle` に同じ支払い条件を送っているか確認してください。
- **`invalid_exact_evm_nonce_already_used`** または **`duplicate_settlement`**：この支払いは、以前のリクエストですでに精算されています。二重に渡さないでください。
- **`invalid_exact_evm_smart_wallet_unsupported`** または **`invalid_exact_evm_unsupported_signature`**：購入者がスマートウォレットから支払っています。まだ精算に対応していないため、通常のウォレットで支払う必要があります。

<a id="http"></a>

## HTTP エラー

支払いではなく、リクエスト自体の問題です。

| コード | `error` | 意味 | 対処 |
|---|---|---|---|
| 400 | — | 本文が不正（`x402Version`、`paymentPayload`、`paymentRequirements` のどれかがない） | リクエストを直す |
| 401 | `api_key_required` | `/settle` にキーがない、またはキーが無効か取り消されている | パネルでキーを作成 / 確認する |
| 402 | `fee_credit_insufficient` | 手数料のクレジットが足りない：手数料用の許可がない、残りが足りない、または未払い額の上限に達した | `message` を読む。パネルで新しい許可を与える（セットアップの手順 1）。未払い額の上限なら次の回収のあとに解消する |
| 403 | `pay_to_not_allowed` | `payTo` が許可したアドレスにない | パネルでアドレスを追加する（セットアップの手順 3） |
| 403 | `region_blocked` | アカウントが 1 週間を超えて[提供対象外の国](/ja/docs/troubleshooting#countries)から使われている | 別の国からパネルを開く |
| 413 | — | 本文が 16 KB を超える | — |
| 429 | `rate_limited` | レート制限。`Retry-After` ヘッダーの時間だけ待つ | — |
| 500 | `internal_error` | 想定外のエラー | もう一度試す。続くならお知らせください |
| 503 | `sanctions_unavailable` | 制裁リストを今は読み取れない | 1 分後にもう一度試す |

<a id="limits"></a>

## レート制限

IP ごとに 1 分 120 リクエスト（`/verify`、`/supported`、`/pricing`）。キーごとに 1 秒 10 回・1 分 300 回の精算（1 人の購入者では最大で約 8 回と 240 回）。無効なキーでは IP ごとに 1 分 30 回まで。
`/verify` にもキーを付けてください。`/settle` と同じ上限が適用され、精算できない支払い（許可されていないアドレス、手数料クレジットの不足）は、処理を行う前に拒否されます。

<a id="payment-limits"></a>

## そのほかの上限

| | |
|---|---|
| アカウントごとの API キー | 20 |
| アカウントごとの Webhook アドレス | 5 |
| アカウントごとの確認済みドメイン | 10 |
