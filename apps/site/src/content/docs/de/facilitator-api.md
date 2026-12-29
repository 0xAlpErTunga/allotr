---
title: "Facilitator-API"
description: "Die HTTP-Endpunkte, um x402-Zahlungen zu prüfen und abzurechnen und den Dienstkatalog zu durchsuchen, mit Beispielen."
---

Die Adresse ist `https://facilitator.allotr.xyz`. Die API folgt dem Standard x402 in Version 2 mit dem Schema `exact`, du kannst sie also mit jeder x402-Bibliothek nutzen. Anfragen und Antworten sind JSON, mit bis zu 16 KB pro Anfrage.

| Endpunkt | Schlüssel | |
|---|---|---|
| [`POST /verify`](#verify) | Empfohlen | Prüft eine signierte Zahlung, ohne sie zu senden |
| [`POST /settle`](#settle) | **Ja** | Sendet die Zahlung on-chain |
| [`GET /supported`](#supported) | Nein | Schemata, Netzwerke und unsere Absenderadressen |
| [`GET /pricing`](#pricing) | Nein | Aktuelle Gebühr und Durchschnitt des letzten Tages |
| [`GET /discovery/…`](#discovery) | Nein | Der öffentliche Dienstkatalog |
| `GET /health` | Nein | Zeigt, ob der Dienst läuft |

<a id="body"></a>

## Der Request-Body

`/verify` und `/settle` erwarten denselben Body:

```json
{
  "x402Version": 2,
  "paymentPayload": {
    "x402Version": 2,
    "accepted": {
      "scheme": "exact",
      "network": "eip155:8453",
      "amount": "10000",
      "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      "payTo": "0xYOUR_WALLET",
      "maxTimeoutSeconds": 120,
      "extra": { "name": "USD Coin", "version": "2" }
    },
    "payload": {
      "signature": "0x…",
      "authorization": {
        "from": "0xBUYER", "to": "0xYOUR_WALLET", "value": "10000",
        "validAfter": "0", "validBefore": "1798550000", "nonce": "0x…"
      }
    }
  },
  "paymentRequirements": {
    "scheme": "exact",
    "network": "eip155:8453",
    "amount": "10000",
    "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    "payTo": "0xYOUR_WALLET",
    "maxTimeoutSeconds": 120,
    "extra": { "name": "USD Coin", "version": "2" }
  }
}
```

- `paymentPayload` ist, was der Agent im Header `PAYMENT-SIGNATURE` gesendet hat, aus Base64 dekodiert.
- `paymentRequirements` ist das Angebot aus deiner eigenen 402-Antwort. Nimm es aus deinen Einstellungen, nicht aus dem, was der Agent geschickt hat.
- Beträge sind ganze Zahlen in µUSDC (6 Nachkommastellen): `"10000"` sind 0.01 USDC.

Der Schlüssel steht in einem Header:

```
Authorization: Bearer alk_live_…
```

<a id="verify"></a>

## POST /verify

Prüft Signatur, Betrag, Adresse, Zeitfenster und Guthaben des Käufers. Dabei wird nichts gesendet, und es kostet nichts. Ruf den Endpunkt auf, bevor du die Arbeit machst.

```json
{ "isValid": true, "payer": "0xBUYER" }
```

```json
{ "isValid": false, "invalidReason": "insufficient_funds", "payer": "0xBUYER" }
```

<a id="settle"></a>

## POST /settle

Sendet die Zahlung und wartet auf die Bestätigung. Ruf den Endpunkt erst auf, wenn die Arbeit gelungen ist. Mit derselben Zahlung kannst du den Aufruf gefahrlos wiederholen.

```json
{
  "success": true,
  "transaction": "0x…",
  "network": "eip155:8453",
  "payer": "0xBUYER",
  "amount": "10000"
}
```

```json
{ "success": false, "errorReason": "settlement_pending", "transaction": "0x…", "network": "eip155:8453" }
```

Schick dem Agenten diese Antwort als Base64 im Header `PAYMENT-RESPONSE` zusammen mit den Daten. Alle Gründe stehen unter [Fehler und Limits](/de/docs/sellers/errors).

<a id="supported"></a>

## GET /supported

```bash
curl https://facilitator.allotr.xyz/supported
```

```json
{
  "kinds": [{ "x402Version": 2, "scheme": "exact", "network": "eip155:8453" }],
  "extensions": ["bazaar"],
  "signers": { "eip155:*": ["0x2Cfa7fd8C516586f138Bc769FC43AD444d801970", "…"] }
}
```

<a id="pricing"></a>

## GET /pricing

```bash
curl https://facilitator.allotr.xyz/pricing
```

```json
{
  "model": "gas_cost_plus",
  "asset": "USDC",
  "decimals": 6,
  "multiplier": 1.25,
  "minFee": "1000",
  "ethUsd": "1548.92",
  "last24h": { "settlements": 3, "averageFee": "1008" }
}
```

`minFee` und `averageFee` sind in µUSDC. Die Antwort enthält auch eine `description`, die das in Worten erklärt. Wie die Gebühr funktioniert: [Gebühren und Kredit](/de/docs/sellers/fees).

<a id="discovery"></a>

## GET /discovery

Liest den [Dienstkatalog](/de/docs/sellers/directory#catalog). Jeder kann ihn aufrufen, auch von einer Webseite aus.

```bash
curl "https://facilitator.allotr.xyz/discovery/search?query=weather"
curl "https://facilitator.allotr.xyz/discovery/resources?limit=20"
```

| Parameter | `/discovery/search` | `/discovery/resources` |
|---|---|---|
| `query` | Pflicht. Jedes Wort muss passen | – |
| `limit` | Höchstens 50, Standard ist 20 | Höchstens 100, Standard ist 20 |
| `offset` | – | Startpunkt für die nächste Seite |
| `payTo` | Nur diese Zahlungsadresse | Nur diese Zahlungsadresse |

Die Suche liefert die Liste als `resources`, das Gesamtverzeichnis als `items` mit `pagination`. Die Antworten können bis zu eine Minute alt sein.
