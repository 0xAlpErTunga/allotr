---
title: "Fehler und Limits"
description: "Was der Facilitator zu einer Zahlung oder Anfrage antworten kann, ob du liefern sollst und wann du erneut fragst."
---

Eine ungültige Zahlung ist kein HTTP-Fehler: `/verify` und `/settle` antworten mit **200**, und das Ergebnis steht im Body.

- `/verify`: `isValid`, dazu `invalidReason`, wenn es false ist.
- `/settle`: `success`, dazu `errorReason`, wenn es false ist.

<div class="note care">

**Liefere nur, wenn `success` `true` ist.** Hast du die Arbeit schon gemacht und die Zahlung scheitert, gib das Ergebnis nicht heraus.

</div>

<a id="again"></a>

## Erneut fragen

In diesen Fällen kann die Zahlung trotzdem in Ordnung sein. Sende dieselbe Anfrage erneut.

- **`settlement_pending`**: Die Transaktion wurde gesendet, ist aber noch nicht bestätigt; ihr Hash steht in `transaction`. Sende
  dieselbe `/settle`-Anfrage nach ein paar Sekunden noch einmal.
- **`settlement_in_progress`**: Die Zahlung wird gerade abgerechnet oder konnte noch nicht gesendet werden. Sende dieselbe Anfrage in ein paar Sekunden noch einmal. Auch `/verify` kann so antworten; frag dann erneut, bevor du die Arbeit machst. Der Grund steht im Nachrichtenfeld (`errorMessage`, bei `/verify` `invalidMessage`).
- **`unexpected_verify_error`** oder **`unexpected_settle_error`**: Wir konnten nicht feststellen, ob die Zahlung in Ordnung ist, zum Beispiel weil sich die Chain nicht lesen ließ. Es wurde nichts gesendet. Du kannst es mit derselben Zahlung gleich noch einmal versuchen.
- **`invalid_exact_evm_facilitator_insufficient_balance`**: ein Problem auf unserer Seite, die Zahlung ist in Ordnung.
  Versuch es gleich noch einmal.

Eine `/settle`-Anfrage kannst du gefahrlos wiederholen: Mit einer signierten Zahlung kann nur einmal Geld fließen, und
dir wird nur eine Gebühr berechnet.

<a id="refused"></a>

## Die Zahlung wird abgelehnt

- **`address_not_allowed`**: Die Adresse des Käufers oder deine eigene steht auf einer Sanktionsliste. Liefere nicht; erneutes Fragen hilft nicht.
- **`insufficient_funds`**: Der Käufer hat nicht genug USDC. Antworte noch einmal mit 402.
- **`invalid_exact_evm_payload_authorization_valid_before`**: Die signierte Zahlung ist abgelaufen. Antworte noch einmal mit
  402; wenn deine Arbeit lange dauert, erhöhe `maxTimeoutSeconds`.
- **`invalid_exact_evm_payload_authorization_value_mismatch`** oder **`invalid_exact_evm_payload_recipient_mismatch`**:
  Betrag oder Adresse stimmen nicht mit dem überein, was du verlangt hast. Liefere nicht, und prüf, ob du an `/verify` und `/settle`
  dieselben Zahlungsbedingungen sendest.
- **`invalid_exact_evm_nonce_already_used`** oder **`duplicate_settlement`**: Diese Zahlung wurde schon für eine frühere
  Anfrage abgerechnet. Liefere kein zweites Mal.
- **`invalid_exact_evm_smart_wallet_unsupported`** oder **`invalid_exact_evm_unsupported_signature`**: Der Käufer zahlt aus einer Smart Wallet, die wir noch nicht abrechnen können. Er muss aus einer gewöhnlichen Wallet zahlen.

<a id="http"></a>

## HTTP-Fehler

Sie betreffen die Anfrage, nicht die Zahlung.

| Code | `error` | Bedeutung | Was tun |
|---|---|---|---|
| 400 | — | fehlerhafter Body (`x402Version`, `paymentPayload` oder `paymentRequirements` fehlt) | die Anfrage korrigieren |
| 401 | `api_key_required` | kein Schlüssel bei `/settle`, oder der Schlüssel ist ungültig oder widerrufen | im Panel einen Schlüssel erstellen / prüfen |
| 402 | `fee_credit_insufficient` | nicht genug Gebührenkredit: keine Gebührenfreigabe, zu wenig übrig oder an der Schuldengrenze | das Feld `message` lesen; im Panel eine neue Freigabe geben (Einrichtung, Schritt 1); an der Schuldengrenze löst es sich nach dem nächsten Einzug |
| 403 | `pay_to_not_allowed` | `payTo` ist keine erlaubte Adresse | die Adresse im Panel hinzufügen (Einrichtung, Schritt 3) |
| 403 | `region_blocked` | das Konto wird seit über einer Woche aus einem [Land, das wir nicht bedienen](/de/docs/troubleshooting#countries), benutzt | das Panel aus einem anderen Land öffnen |
| 413 | — | Body größer als 16 KB | — |
| 429 | `rate_limited` | Ratenlimit erreicht | so lange warten, wie der Header `Retry-After` angibt |
| 500 | `internal_error` | unerwarteter Fehler | erneut versuchen; tritt er weiter auf, sag uns Bescheid |
| 503 | `sanctions_unavailable` | die Sanktionsliste lässt sich gerade nicht lesen | in einer Minute noch einmal versuchen |

<a id="limits"></a>

## Ratenlimits

120 Anfragen pro Minute und IP (`/verify`, `/supported`, `/pricing`); 10 Abrechnungen pro Sekunde und
300 pro Minute und Schlüssel (für einen einzelnen Käufer höchstens etwa 8 und 240); 30 Versuche pro Minute und IP mit einem ungültigen Schlüssel.
Sende deinen Schlüssel auch bei `/verify` mit: Dann gelten dieselben Limits wie bei `/settle`, und eine Zahlung, die wir für dich nicht abrechnen könnten (Adresse nicht erlaubt, zu wenig Gebührenkredit), wird abgelehnt, bevor du die Arbeit machst.

<a id="payment-limits"></a>

## Weitere Limits

| | |
|---|---|
| API-Schlüssel pro Konto | 20 |
| Webhook-Adressen pro Konto | 5 |
| Verifizierte Domains pro Konto | 10 |
