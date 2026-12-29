---
title: "Lass dich von KI-Agenten bezahlen"
description: "Lass dir jeden Aufruf in USDC bezahlen, direkt an deine Wallet. Zwei Wege dorthin und die Facilitator-Endpunkte, die dahinterstehen."
---

Ein Agent, der deine Daten will, fragt deine API, erfährt den Preis, bezahlt und bekommt die Antwort. Das Protokoll dafür heißt [x402](https://www.x402.org/). Den Blockchain-Teil übernimmt Allotr: Es prüft jede Zahlung, sendet sie auf Base und zahlt das Gas. Das Geld geht vom Agenten direkt an deine Adresse. Wir verwahren es nie.

<a id="two-ways"></a>

## Zwei Wege zu verkaufen

<div class="ways">
<div>

### Ohne Code

Du hast eine API, die mit einem Schlüssel arbeitet. Den Preis legst du im Panel fest, und Agenten rufen sie über eine Adresse auf, die du von uns bekommst.

- An deinem Server ändert sich nichts
- `GET`-Endpunkte, die mit JSON antworten
- Ab 0.01 USDC pro Aufruf
- 2 % von jedem Verkauf plus Abrechnungsgebühr

[Ohne Code verkaufen →](/de/docs/sellers/no-code)

</div>
<div>

### Auf deinem Server

Du ergänzt deine API mit wenigen Zeilen um x402 und nutzt Allotr als Facilitator.

- Jede Methode, jede Art von Antwort
- Deine Adresse, deine Regeln
- Beliebiger Preis
- Nur die Abrechnungsgebühr

[Server anbinden →](/de/docs/sellers/server)

</div>
</div>

Beide Wege nutzen dasselbe Verkäuferkonto, dieselben Zahlungsadressen und dieselbe Gebührenfreigabe. Du kannst ohne Code anfangen und später auf deinen Server umziehen.

<a id="account"></a>

## Konto einrichten

Öffne [app.allotr.xyz/app/sellers](https://app.allotr.xyz/app/sellers), melde dich an und verknüpfe die Wallet, die deine Zahlungen empfängt. Danach geht es auf der Seite **Einrichtung** weiter:

<ol class="steps">
<li>

### Gebührenfreigabe geben

Gebühren werden nicht von deinen Verkäufen abgezogen. Sie sammeln sich an und werden aus dieser kleinen Freigabe eingezogen. Vorgeschlagen sind 1 USDC pro Tag, 5 USDC insgesamt und eine Laufzeit von 90 Tagen. Du signierst zweimal. Das ist kostenlos, und du brauchst kein ETH, aber in der Wallet müssen mindestens 0.10 USDC liegen.

</li>
<li>

### API-Schlüssel erstellen

Dein Server schickt ihn mit, wenn er eine Zahlung abrechnet. Der Schlüssel beginnt mit `alk_live_` und wird nur einmal angezeigt; leg ihn in die Secrets deines Servers. Für den Verkauf ohne Code brauchst du ihn nicht.

</li>
<li>

### Zahlungsadressen prüfen

Abgerechnet wird nur an Adressen auf dieser Liste. Deine verknüpften Wallets kommen dazu, wenn du den ersten Schlüssel erstellst. Mit einem gestohlenen Schlüssel lassen sich deine Einnahmen nicht umleiten.

</li>
</ol>

<div class="note care">

**Ist die Gebührenfreigabe aufgebraucht, kannst du nichts mehr verkaufen.** Das passiert, wenn ein Limit erreicht ist, sie abläuft oder der Wallet die USDC ausgehen. Setz das Tageslimit deutlich höher an, als du an Gebühren erwartest. Es ist nur eine Obergrenze; eingezogen werden allein die tatsächlich angefallenen Gebühren.

</div>

<a id="connect"></a>

## Server anbinden

Bei den Preisen und auf der Seite des Agenten bleibt es beim x402-Standard. Neu sind nur die Adresse des Facilitators und dein Schlüssel. Schritt für Schritt: [Server anbinden](/de/docs/sellers/server).

<div class="tabs">
<div data-label="@x402/hono">

```ts
import { Hono } from "hono";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { HTTPFacilitatorClient } from "@x402/core/server";

const facilitator = new HTTPFacilitatorClient({
  url: "https://facilitator.allotr.xyz",
  // /settle needs a key; send it with /verify too, so your own limits apply.
  createAuthHeaders: async () => ({
    verify: { Authorization: `Bearer ${process.env.ALLOTR_FACILITATOR_KEY}` },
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

</div>
<div data-label="@allotrxyz/server">

Unsere eigene Hono-Middleware. Preise sind USDC-Beträge; setz `ALLOTR_NETWORK=base` für das Base-Mainnet (Standard
ist Base Sepolia).

```bash
npm install @allotrxyz/server hono viem
```

```ts
import { Hono } from "hono";
import { paymentMiddleware, httpFacilitator } from "@allotrxyz/server";

const facilitator = httpFacilitator("https://facilitator.allotr.xyz", { apiKey: process.env.ALLOTR_FACILITATOR_KEY });

const app = new Hono();
app.use(
  paymentMiddleware(facilitator, {
    "GET /api/data": { price: "0.01", payTo: "0xYOUR_WALLET", description: "Example paid data" },
  }),
);
app.get("/api/data", (c) => c.json({ ok: true }));
```

</div>
<div data-label="Jede Sprache">

Ruf die beiden Endpunkte unten selbst auf, in dieser Reihenfolge: **prüfen, Arbeit erledigen, bei Erfolg abrechnen**. So kostet eine gescheiterte Anfrage niemanden etwas.

```bash
curl https://facilitator.allotr.xyz/supported
```

</div>
</div>

<a id="endpoints"></a>

## Die Facilitator-Endpunkte

Die Adresse ist `https://facilitator.allotr.xyz`. Sie arbeitet auf Base (`eip155:8453`) mit x402 Version 2 und dem Schema `exact`.

| Endpunkt | Schlüssel | Was er tut |
|---|---|---|
| `POST /verify` | Empfohlen | Prüft eine signierte Zahlung, ohne sie zu senden. Kostenlos |
| `POST /settle` | **Ja** | Sendet die Zahlung on-chain und gibt die Transaktion zurück |
| `GET /supported` | Nein | Schemata, Netzwerke und Absenderadressen |
| `GET /pricing` | Nein | Aktuelle Gebühr und Durchschnitt der letzten 24 Stunden |

`/verify` und `/settle` erwarten denselben Body. Schick bei beiden den Header `Authorization: Bearer alk_live_…` mit:

```json
{ "x402Version": 2, "paymentPayload": { }, "paymentRequirements": { } }
```

`/verify` antwortet auch ohne Schlüssel. Mit deinem Schlüssel gelten deine eigenen Limits, und eine Zahlung, die wir für dich nicht abrechnen könnten (Adresse nicht auf deiner Liste, zu wenig Gebührenkredit), wird abgelehnt, bevor du die Arbeit machst.

Eine ungültige Zahlung ist kein HTTP-Fehler: Der Status ist 200, der Grund steht im Body.

<div class="note">

**`settlement_pending` und `settlement_in_progress` sind keine Fehler.** Die Zahlung ist unterwegs oder konnte noch nicht gesendet werden. Sende dieselbe Anfrage nach ein paar Sekunden noch einmal; kam die Antwort von `/verify`, frag erneut, bevor du die Arbeit machst. Alle Antworten: [Fehler und Limits](/de/docs/sellers/errors).

</div>

Beispiele für jeden Endpunkt: [Facilitator-API](/de/docs/facilitator-api).

<a id="cost"></a>

## Was es kostet

Für jede erfolgreiche Abrechnung zahlst du die tatsächlichen Gaskosten × 1.25, mindestens 0.001 USDC. Prüfungen, gescheiterte Zahlungen und abgelehnte Anfragen sind kostenlos. Zahlt dir ein Agent 0.01 USDC, erhältst du 0.01 USDC. Nach unserer Messung kosten 1.000 Abrechnungen etwa 1.60 USDC. Mehr dazu: [Gebühren und Kredit](/de/docs/sellers/fees).

<a id="security"></a>

## Sicherheit

- **Ein API-Schlüssel kann kein Geld bewegen:** Mit ihm lassen sich nur Zahlungen abrechnen. Selbst wenn er in falsche
  Hände gerät, gehen Abrechnungen nur an **deine erlaubten Adressen**; ein Dieb kann nicht an seine eigene Adresse
  abrechnen und die Gebühr dir überlassen. Widerrufe ihn im Panel, sobald du es merkst. Allotr speichert nur den SHA-256-Hash des
  Schlüssels.
- **Die Gebührenfreigabe ist begrenzt:** Mehr als das Tages- und das Gesamtlimit der Freigabe können wir nicht
  einziehen, und immer nur so viel, wie an Gebühren aufgelaufen ist. Die Freigabe liegt on-chain; widerrufe sie im Panel oder direkt im
  Vertrag.
- **Verkäufer sind voneinander getrennt:** Fehlgeschlagene Zahlungen werden je Verkäufer erfasst, und Maßnahmen gelten nur für den betroffenen Verkäufer. Solange sie laufen, können manche Zahlungen bei ihm ein paar Sekunden länger dauern, oder der Käufer muss es noch einmal versuchen.

Den Rest, auch den Vertrag, durch den manche Zahlungen laufen, erklärt [Architektur und Sicherheit](/de/docs/security).

<a id="test"></a>

## Ohne echtes Geld ausprobieren

Derselbe Dienst läuft auf Base Sepolia mit Test-USDC: Panel
`https://testnet.allotr.xyz/app/`, Facilitator `https://facilitator-testnet.allotr.xyz`, Netzwerk `eip155:84532`.
Schlüssel beginnen dort mit `alk_test_`.
