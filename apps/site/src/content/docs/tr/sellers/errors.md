---
title: "Hatalar ve sınırlar"
description: "Facilitator'ın bir ödeme ya da istek için verebileceği cevaplar; ne zaman teslim edeceğin, ne zaman yeniden deneyeceğin."
---

Geçersiz ödeme HTTP hatası sayılmaz: `/verify` ve `/settle` **200** döndürür, sonuç gövdede yazar.

- `/verify`: `isValid`; ödeme geçersizse `invalidReason`.
- `/settle`: `success`; tahsilat başarısızsa `errorReason`.

<div class="note care">

**Yalnızca `success` `true` ise teslim et.** İşi yaptıysan ama ödeme başarısız olduysa sonucu gönderme.

</div>

<a id="again"></a>

## Yeniden dene

Ödeme hâlâ geçerli olabilir. Aynı isteği yeniden gönder.

- **`settlement_pending`**: işlem gönderildi ama henüz onaylanmadı; işlem numarası `transaction` alanında. Birkaç saniye sonra aynı
  `/settle` isteğini yeniden gönder.
- **`settlement_in_progress`**: ödeme şu an tahsil ediliyor ya da henüz gönderilemedi. Birkaç saniye sonra aynı isteği yeniden gönder. `/verify` da bu cevabı verebilir; o zaman isteği, işi yapmadan önce yeniden gönder. Nedeni mesaj alanında yazar (`errorMessage`, `/verify`'da `invalidMessage`).
- **`unexpected_verify_error`** ya da **`unexpected_settle_error`**: sonucu belirleyemedik, örneğin zincir okunamadı. Hiçbir şey gönderilmedi. Aynı ödeme kısa süre sonra yeniden denenebilir.
- **`invalid_exact_evm_facilitator_insufficient_balance`**: sorun bizim tarafımızda, ödeme geçerli. Kısa süre sonra yeniden
  dene.

Bir `/settle` isteğini tekrarlamak güvenlidir: imzalı bir ödeme parayı yalnızca bir kez hareket ettirir ve senden tek ücret
alınır.

<a id="refused"></a>

## Ödeme reddedildi

- **`address_not_allowed`**: alıcının ya da senin adresin bir yaptırım listesinde. Teslim etme; yeniden denemek sonucu değiştirmez.
- **`insufficient_funds`**: alıcının yeterli USDC'si yok. Yeniden 402 döndür.
- **`invalid_exact_evm_payload_authorization_valid_before`**: imzalı ödemenin süresi dolmuş. Yeniden 402 döndür; işin uzun
  sürüyorsa `maxTimeoutSeconds`'ı büyüt.
- **`invalid_exact_evm_payload_authorization_value_mismatch`** ya da **`invalid_exact_evm_payload_recipient_mismatch`**:
  tutar ya da adres senin istediğin değil. Teslim etme; `/verify` ve `/settle`'a aynı koşulları gönderdiğini kontrol et.
- **`invalid_exact_evm_nonce_already_used`** ya da **`duplicate_settlement`**: bu ödeme daha önceki bir istek için zaten
  tahsil edilmiş. İkinci kez teslim etme.
- **`invalid_exact_evm_smart_wallet_unsupported`** ya da **`invalid_exact_evm_unsupported_signature`**: alıcı akıllı cüzdandan ödüyor; bu tür ödemeleri henüz tahsil edemiyoruz. Sıradan bir cüzdandan ödemesi gerekir.

<a id="http"></a>

## HTTP hataları

Bunlar ödemeyle değil, isteğin kendisiyle ilgilidir.

| Kod | `error` | Anlamı | Ne yapmalı |
|---|---|---|---|
| 400 | — | gövde hatalı (`x402Version`, `paymentPayload`, `paymentRequirements` eksik) | isteği düzelt |
| 401 | `api_key_required` | `/settle`'da anahtar yok, geçersiz ya da iptal edilmiş | panelden anahtar oluştur / kontrol et |
| 402 | `fee_credit_insufficient` | ücret kredisi yetmiyor: ücret izni yok, izinde yeterli tutar kalmamış ya da borç tavana ulaşmış | `message` alanına bak; panelden yeni izin ver (Kurulum, 1. adım); borç tavana ulaştıysa sonraki çekimden sonra düzelir |
| 403 | `pay_to_not_allowed` | `payTo` izinli adreslerde değil | panelden adresi ekle (Kurulum, 3. adım) |
| 403 | `region_blocked` | hesap bir haftadan uzun süredir [hizmet vermediğimiz bir ülkeden](/tr/docs/troubleshooting#countries) kullanılıyor | paneli başka bir ülkeden aç |
| 413 | — | gövde 16 KB'tan büyük | — |
| 429 | `rate_limited` | çok fazla istek geldi | `Retry-After` başlığındaki süre kadar bekle |
| 500 | `internal_error` | beklenmeyen hata | tekrar dene, sürerse bize yaz |
| 503 | `sanctions_unavailable` | yaptırım listesi şu an okunamıyor | bir dakika sonra yeniden dene |

<a id="limits"></a>

## Hız sınırları

IP başına dakikada 120 istek (`/verify`, `/supported`, `/pricing`); anahtar başına saniyede 10 ve
dakikada 300 tahsilat (tek bir alıcı için en çok yaklaşık 8 ve 240); geçersiz anahtarla IP başına dakikada 30 deneme.
Anahtarını `/verify` isteğine de ekle: o zaman `/settle` ile aynı sınırlar geçerli olur ve senin için tahsil edemeyeceğimiz bir ödeme (izin verilmeyen adres, yetersiz ücret kredisi) sen işi yapmadan reddedilir.

<a id="payment-limits"></a>

## Diğer sınırlar

| | |
|---|---|
| Hesap başına API anahtarı | 20 |
| Hesap başına web kancası adresi | 5 |
| Hesap başına doğrulanmış alan adı | 10 |
