---
title: "Errors and limits"
description: "Every response the facilitator can give to a payment or a request, whether to deliver, and when to try again."
---

An invalid payment is not an HTTP error: `/verify` and `/settle` return **200**, and the result is in the body.

- `/verify`: `isValid`, and `invalidReason` when it's false.
- `/settle`: `success`, and `errorReason` when it's false.

<div class="note care">

**Deliver only when `success` is `true`.** If you've already done the work and the payment fails, don't hand over the result.

</div>

<a id="again"></a>

## Try again

The payment may still be fine. Send the same request again.

- **`settlement_pending`**: the transaction has been sent but isn't confirmed yet; its hash is in `transaction`. Send the same
  `/settle` request again after a few seconds.
- **`settlement_in_progress`**: the payment is being settled right now, or couldn't be sent yet. Send the same request again in a few seconds. `/verify` can return this too; in that case, try again before doing the work. The message field says why (`errorMessage`, or `invalidMessage` from `/verify`).
- **`unexpected_verify_error`** or **`unexpected_settle_error`**: we couldn't get a result, for example because the chain couldn't be read. Nothing was sent. You can try the same payment again shortly.
- **`invalid_exact_evm_facilitator_insufficient_balance`**: the problem is on our side; the payment is fine. Try again shortly.

Repeating a `/settle` request is safe: a signed payment can move money only once, and you're charged one fee.

<a id="refused"></a>

## The payment is refused

- **`address_not_allowed`**: the buyer's or your own address is on a sanctions list. Don't deliver; trying again won't help.
- **`insufficient_funds`**: the buyer doesn't have enough USDC. Respond with 402 again.
- **`invalid_exact_evm_payload_authorization_valid_before`**: the signed payment has expired. Respond with 402 again; if your
  work takes a long time, raise `maxTimeoutSeconds`.
- **`invalid_exact_evm_payload_authorization_value_mismatch`** or **`invalid_exact_evm_payload_recipient_mismatch`**: the
  amount or address isn't the one you asked for. Don't deliver, and check that you send the same requirements to `/verify`
  and `/settle`.
- **`invalid_exact_evm_nonce_already_used`** or **`duplicate_settlement`**: this payment has already been settled for an earlier
  request. Don't deliver a second time.
- **`invalid_exact_evm_smart_wallet_unsupported`** or **`invalid_exact_evm_unsupported_signature`**: the buyer is paying from a smart wallet, and we can't settle those payments yet. They need to pay from an ordinary wallet.

<a id="http"></a>

## HTTP errors

These are about the request, not the payment.

| Code | `error` | Meaning | What to do |
|---|---|---|---|
| 400 | — | malformed body (missing `x402Version`, `paymentPayload` or `paymentRequirements`) | fix the request |
| 401 | `api_key_required` | no key on `/settle`, or the key is invalid or revoked | create / check a key in the panel |
| 402 | `fee_credit_insufficient` | not enough fee credit: no fee grant, not enough left on it, or at the debt cap | read the `message` field; give a new grant in the panel (Setup, step 1); if you're at the debt cap, it clears after the next withdrawal |
| 403 | `pay_to_not_allowed` | `payTo` isn't on your payment address list | add the address in the panel (Setup, step 3) |
| 403 | `region_blocked` | the account has been used from a [country we don't serve](/docs/troubleshooting#countries) for more than a week | open the panel from another country |
| 413 | — | body larger than 16 KB | — |
| 429 | `rate_limited` | too many requests; wait as long as the `Retry-After` header says | — |
| 500 | `internal_error` | unexpected error | retry; if it persists, let us know |
| 503 | `sanctions_unavailable` | the sanctions list can't be read right now | try again in a minute |

<a id="limits"></a>

## Rate limits

120 requests per minute per IP (`/verify`, `/supported`, `/pricing`); 10 settlements per second and
300 per minute per key (at most about 8 and 240 for any single buyer); 30 attempts per minute per IP with an invalid key.
Send your key with `/verify` too: it then has the same limits as `/settle`, and a payment we couldn't settle for you (address not allowed, not enough fee credit) is refused before you do the work.

<a id="payment-limits"></a>

## Limits elsewhere

| | |
|---|---|
| API keys per account | 20 |
| Webhook addresses per account | 5 |
| Verified domains per account | 10 |
