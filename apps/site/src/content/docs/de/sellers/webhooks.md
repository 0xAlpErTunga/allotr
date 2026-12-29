---
title: "Webhooks"
description: "Signierte Nachrichten an deinen Server, wenn eine Zahlung abgerechnet wird oder scheitert oder wenn deine Gebührenfreigabe knapp wird."
---

Webhooks sind optional. Tritt ein Ereignis ein, sendet Allotr per POST einen signierten JSON-Body an die **https**-URL,
die du im Panel festlegst. Auf den Zahlungsablauf des Agenten haben Webhooks keinen Einfluss: Das Ergebnis der
Abrechnung erfährt dein Server ohnehin sofort aus der Antwort von `/settle`. Gedacht sind sie für Buchhaltung,
Bestellprotokolle und Benachrichtigungen.

<a id="setup"></a>

## Einrichten

Im Panel: **Verkäufer → Einrichtung → Webhooks** → URL und Ereignisse → „URL hinzufügen (Signatur)“. Das
**Signaturgeheimnis** (`whsec_…`) wird nur einmal angezeigt. „Test senden“ schickt dir ein `ping`-Ereignis.

<a id="events"></a>

## Ereignisse

| Ereignis | Wann | `data` |
|---|---|---|
| `settlement.succeeded` | die Abrechnung steht on-chain; gesendet wird, sobald die Gebühr berechnet ist (nach ein paar Sekunden). Lässt sich die Gebühr nicht innerhalb von 2 Minuten berechnen, kommt `fee: null` | `transaction`, `payer`, `payTo`, `amount`, `fee`, `settledAt` |
| `settlement.failed` | `/settle` hat einen Fehlschlag gemeldet (ungültige Zahlung, kein Guthaben…) | `payer`, `payTo`, `amount`, `reason`, `transaction` |
| `settlement.rejected` | die Abrechnung wurde nicht versucht, weil der Kredit nicht reichte (402); höchstens einmal pro 10 Minuten und Konto | `payTo`, `amount`, `reason` |
| `fees.collected` | aufgelaufene Gebühren wurden aus deiner Gebührenfreigabe eingezogen | `collection`, `grantId`, `amount`, `transaction`, `charges` |
| `fee_grant.low` | der aus deinen Gebührenfreigaben einziehbare Betrag wird knapp (weniger als 2 × die Schuldengrenze; wird einmal gemeldet) | `collectable`, `debtCap`, `grants` |
| `ping` | Test aus dem Panel | `message` |

<div class="note good">

Wenn du nur ein Ereignis auswählst, dann `fee_grant.low`: Es warnt dich, bevor du nichts mehr verkaufen kannst.

</div>

<a id="body"></a>

## Was ankommt

```json
{
  "id": "evt_…",
  "type": "settlement.succeeded",
  "created": 1795948688,
  "network": "eip155:8453",
  "data": { "transaction": "0x…", "payer": "0x…", "payTo": "0x…", "amount": "1000", "fee": "1824", "settledAt": 1795948687 }
}
```

Beträge sind µUSDC-Strings (6 Dezimalstellen): `"1000"` = 0.001 USDC.

**Header:** `Allotr-Signature: t=<Unix-Sekunden>,v1=<hex>`, `Allotr-Event-Id`, `Allotr-Event-Type`.

<a id="verify"></a>

## Signatur prüfen

**So prüfst du die Signatur** (`v1` = HMAC-SHA256(Geheimnis, `"<t>.<roher Body>"`)): Nimm dafür den **rohen Text,
bevor** du ihn als JSON parst, und lehn die Nachricht ab, wenn `t` älter als 5 Minuten ist (zum Schutz vor
Replay-Angriffen):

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

## Zustellung und Wiederholung

- Antwortet dein Server mit **2xx**, gilt die Nachricht als zugestellt. Bei allem anderen (10 s Timeout, auch 3xx;
  Weiterleitungen werden nicht verfolgt) versuchen wir es erneut, und zwar nach 30 s, 2 min, 10 min, 30 min, 1 h, 3 h, 6 h, 12 h (insgesamt 9 Versuche, etwa ein Tag).
- **Mindestens einmal:** Dasselbe Ereignis kann mehr als einmal ankommen; entferne Duplikate anhand der `id`. Die
  Reihenfolge ist nicht garantiert.
- Eine URL, die 3 Tage lang nichts annimmt, wird deaktiviert; du kannst sie im Panel wieder aktivieren. Das Panel zeigt
  die letzten Zustellungen und die Gründe für Fehlschläge.
- Die URL muss eine öffentliche https-Adresse sein (lokale/private Netzwerkadressen werden abgelehnt). Höchstens 5 URLs
  pro Konto.
