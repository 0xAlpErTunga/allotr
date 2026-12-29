---
title: "Für Verkäufer: Wechsel zum Allotr-Facilitator"
description: "Einrichtung, Anbindung, Gebühren, Fehlercodes und Webhooks für APIs, die mit x402 abrechnen."
---

Wenn deine API mit [x402](https://www.x402.org/) abrechnet (HTTP 402 → der Agent sendet eine signierte Zahlung → du
rechnest sie ab), kann der **Allotr-Facilitator** die Abrechnung übernehmen. Zahlungen der Agenten gehen **direkt an
deine Wallet**; wir senden die Transaktion on-chain und zahlen ihr Gas. Dein Server braucht keine Krypto-Infrastruktur
(RPC, Gas-Wallet, Nonce-Verwaltung).

> **Offene Beta auf Base:** Base (`eip155:8453`), USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`; jeder kann ein
> Konto eröffnen. Zum Ausprobieren mit Test-USDC: `https://facilitator-testnet.allotr.xyz`, `eip155:84532`, Schlüssel
> beginnen mit `alk_test_`.

| | |
|---|---|
| Facilitator-URL | `https://facilitator.allotr.xyz` |
| Panel | `https://app.allotr.xyz/app/sellers` |
| Protokoll | x402 v2, Schema `exact` (EIP-3009 `transferWithAuthorization`) |
| Gebühr | pro erfolgreicher Abrechnung: **tatsächliche Gaskosten × 1.25, mindestens 0.001 USDC**; die Prüfung ist kostenlos |

Inhalt: [So funktioniert es](#so-funktioniert-es) · [Einrichtung (Panel)](#1-einrichtung-im-panel-einmalig) ·
[Server anbinden](#2-server-anbinden) · [Von Agenten gefunden werden](#von-agenten-gefunden-werden) ·
[Verifizierter Verkäufer werden](#verifizierter-verkäufer-werden) · [Gebühren und Kredit](#gebühren-und-kredit) ·
[Ergebnisse und Fehler](#ergebnisse-und-fehlercodes) · [Webhooks](#webhooks) · [Sicherheit](#sicherheit) ·
[Häufige Fragen](#häufige-fragen)

---

## So funktioniert es

```
Agent ──(1) GET /api/data───────────────▶ dein Server ──▶ 402 + Zahlungsbedingungen (Preis, payTo = deine Wallet)
Agent ──(2) signierte Zahlung (PAYMENT-SIGNATURE)▶ dein Server ──(3) POST /verify ─▶ Allotr-Facilitator
                                          dein Server: erledigt die Arbeit
                                          dein Server ──(4) POST /settle + API-Schlüssel ─▶ Allotr-Facilitator ──▶ Chain
Agent ◀──(5) Daten + Beleg (PAYMENT-RESPONSE)── dein Server
                                          (später, optional) Allotr ──Webhook──▶ dein Server
```

- Der Agent weiß nichts von Allotr und muss es auch nicht; er bezahlt mit einem beliebigen x402-Client.
- Das Geld geht vom Agenten **direkt** an deine `payTo`-Adresse; Allotr hält es nie.
- Unsere Gebühr wird nicht von der Zahlung abgezogen: Zahlt der Agent 0.01, erhältst du 0.01. Gebühren werden als
  Schuld verbucht und gesammelt aus der **Gebührenfreigabe** eingezogen, die du uns gibst
  ([unten](#gebühren-und-kredit)).

---

## 1. Einrichtung (im Panel, einmalig)

Du brauchst eine Krypto-Wallet, die im Browser funktioniert (eine Erweiterung oder der Browser in einer Wallet-App). Öffne
`https://app.allotr.xyz/app/sellers`, melde dich mit einem E-Mail-Code, Google oder einer Wallet an und verknüpfe die Wallet,
die deine Zahlungen empfängt. Die Seite **Einrichtung** hat vier Schritte:

Allotr ist in [einigen Ländern](/de/docs/troubleshooting#countries) nicht verfügbar.

1. **Gebührenfreigabe.** Mit „Allotr eine Gebührenfreigabe geben" erhält unser Gebühren-Einzieher eine begrenzte Erlaubnis
   (on-chain, im SpendController-Vertrag), **nur aufgelaufene Facilitator-Gebühren** aus deiner Wallet einzuziehen.
   - Die vorausgefüllten Werte (höchstens 1 USDC pro Tag, 5 USDC insgesamt, 90 Tage) sind ein Vorschlag; passe sie an dein
     Verkaufsvolumen an (eine grobe Formel steht [unten](#gebühren-und-kredit)). Eine Freigabe lässt sich nachträglich nicht
     bearbeiten: Für andere Limits gibst du eine neue und widerrufst die alte.
   - Du signierst zweimal (USDC-`permit` + die Freigabe); kein ETH nötig. Diese Freigabe ist kostenlos, aber deine Wallet
     muss mindestens **0.10 USDC** halten (gegen Spam mit leeren Schlüsseln).
   - Tipp: Gib sie **aus der Wallet, die Zahlungen empfängt**; jeder Verkauf bringt Geld dorthin, und die Gebühren werden
     daraus bezahlt.
   - **Ist die Freigabe aufgebraucht, stoppen die Abrechnungen:** Wenn ein Limit erreicht ist, die Freigabe abläuft oder
     deine Wallet zu wenig USDC hat, werden neue Abrechnungen mit 402 (`fee_credit_insufficient`) abgelehnt, bis du eine neue
     gibst. Der [Webhook](#webhooks) `fee_grant.low` warnt dich vorher. Auch wenn du die Freigabe widerrufst, stoppen deine
     Abrechnungen.
2. **API-Schlüssel.** „Schlüssel erstellen" (Signatur). Der Schlüssel (`alk_live_…`) wird **einmal** angezeigt; speichere
   ihn in den Secrets deines Servers. Die Beispiele unten lesen ihn aus der Umgebungsvariable `ALLOTR_FACILITATOR_KEY`. Nimm
   für jeden Server einen eigenen Schlüssel; du kannst bis zu 20 aktive Schlüssel haben und sie einzeln widerrufen.
3. **Zahlungsadressen (payTo).** Abgerechnet wird nur an Adressen auf dieser Liste. Wenn du deinen ersten Schlüssel
   erstellst, werden deine verknüpften Wallets automatisch hinzugefügt; eine andere Adresse hinzuzufügen oder zu entfernen
   braucht eine Signatur.
4. **Zu deinem Server hinzufügen.** Das ist der nächste Abschnitt.

Die Seite **Übersicht** zeigt, was in den letzten 7 Tagen abgerechnet wurde, und weist dich darauf hin, wenn ein Schritt
fehlt. **Abrechnungen** listet jede Abrechnung mit ihrer Gebühr und die, die wir abgelehnt haben, samt Grund, und
exportiert sie als CSV.

---

## 2. Server anbinden

Auf deinem Server ändern sich nur die **Facilitator-URL** und der Header mit dem **API-Schlüssel**, der zu
`/settle`-Anfragen hinzukommt. Preise, `payTo`, kostenpflichtige Endpunkte und die Agentenseite bleiben gleich.

### Offizielle x402-Pakete (`@x402/hono`)

Live geprüft mit `@x402/core` 2.31.0, `@x402/hono` 2.31.0 und `@x402/evm` 2.31.0:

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

Die `payTo`-Adresse muss im Panel in deiner Liste **Zahlungsadressen** stehen, sonst gibt die Abrechnung 403 zurück.

### Andere offizielle Pakete (`@x402/express`, `@x402/next` …)

Auch diese Pakete sprechen über `HTTPFacilitatorClient` aus `@x402/core` mit dem Facilitator: Übergib `url` und
`createAuthHeaders` genauso wie oben. Wenn es hakt, sag uns Bescheid.

### Eine andere Sprache / eigener x402-Code

Der Facilitator bietet die standardmäßige x402-v2-HTTP-Schnittstelle:

| Endpunkt | Schlüssel | Beschreibung |
|---|---|---|
| `GET /supported` | nein | unterstützte Schemata/Netzwerke und die Signer-Adresse |
| `POST /verify` | nein | `{ x402Version, paymentPayload, paymentRequirements }` → `{ isValid, invalidReason?, invalidMessage?, payer? }` |
| `POST /settle` | **ja** | gleicher Body → `{ success, transaction, network, payer?, amount?, errorReason?, errorMessage? }` |
| `GET /pricing` | nein | aktuelle Preise und die durchschnittliche Gebühr der letzten 24 Stunden |

Füge `/settle`-Anfragen den Header `Authorization: Bearer alk_live_…` hinzu. Beispiel:

```bash
curl https://facilitator.allotr.xyz/supported
curl https://facilitator.allotr.xyz/pricing
```

Empfohlene Reihenfolge (der übliche x402-Ablauf): **prüfen → Arbeit erledigen → bei Erfolg abrechnen**. Rechne eine
fehlgeschlagene Anfrage nicht ab.

### `@allotrxyz/server`

Unsere eigene Hono-Middleware. Preise sind USDC-Beträge; setze `ALLOTR_NETWORK=base` für das Base-Mainnet (Standard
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

Sie prüft die Zahlung, führt deinen Handler aus und rechnet nur ab, wenn der Handler erfolgreich war. Dauert
eine Abrechnung länger als üblich, fragt sie von selbst noch einmal nach (bis zu 45 Sekunden lang).

---

## Von Agenten gefunden werden

Der Facilitator führt einen öffentlichen **Dienstkatalog** der kostenpflichtigen Endpunkte, die über ihn abgerechnet werden. Agenten, die Allotr nutzen, durchsuchen ihn mit `list_services`; außerdem erscheint er im Panel auf der Seite Dienste. Er ist kostenlos und braucht keine Anmeldung.

Damit ein Endpunkt gelistet wird, beschreibe ihn in seiner 402-Antwort mit der x402-Erweiterung [`bazaar`](https://github.com/x402-foundation/x402/blob/main/specs/extensions/bazaar.md). Mit `@allotrxyz/server` ergänzt du `discovery` und `service` in der Route:

```ts
"GET /api/weather": {
  price: "0.01", payTo: "0xYOUR_WALLET", description: "Weather for a city",
  discovery: {
    query: { city: { required: true, example: "istanbul", description: "City name" } },
    output: { example: { city: "istanbul", tempC: 14 } },
  },
  service: { serviceName: "Example Weather", tags: ["weather"] },
},
```

Sobald die erste Zahlung mit diesen Angaben über deinen API-Schlüssel abgerechnet ist, ruft der Facilitator den Endpunkt einmal ohne Zahlung auf. Er wird gelistet, wenn er mit 402 antwortet und die Zahlung an eine der erlaubten Adressen deines Kontos verlangt. Preis, Beschreibung und Name stammen aus dieser Antwort, nie vom Käufer.

- Gelistet werden nur `GET`- und `POST`-Endpunkte unter einer `https`-Adresse. Query-Parameter gehören nicht zum Eintrag; eine Routenvorlage wie `/users/:id` ergibt einen Eintrag.
- Dienste für Glücksspiel, Wetten (auch Quoten und Prognosemärkte) oder Inhalte für Erwachsene werden nicht gelistet, weder hier noch bei den verifizierten Verkäufern.
- Der Endpunkt wird einmal am Tag erneut geprüft. Nach drei fehlgeschlagenen Prüfungen in Folge oder 30 Tagen ohne Zahlung verschwindet er und kommt nach der nächsten Zahlung zurück.
- Im Panel siehst du deine Endpunkte und warum einer nicht gelistet ist, und kannst einen oder alle ausblenden: **Verkäufer → Verzeichnis**.
- Die Antwort auf `/settle` enthält einen Header `EXTENSION-RESPONSES` (Base64-JSON), der sagt, ob die Angaben angenommen wurden.

Den Katalog kann jeder lesen:

```bash
curl "https://facilitator.allotr.xyz/discovery/search?query=weather"
curl "https://facilitator.allotr.xyz/discovery/resources?limit=20"
```

Ein Eintrag im Katalog ist keine Verifizierung des Verkäufers. Dafür ist der nächste Abschnitt da.

---

## Verifizierter Verkäufer werden

Ein verifizierter Verkäufer hat nachgewiesen, dass eine Domain und ihre Zahlungsadressen zusammengehören. Das bringt dir:
Du erscheinst in `list_services` und auf der Seite Dienste unter den verifizierten Verkäufern, Agenten bekommen vor dem
Bezahlen keinen Hinweis, dass du nicht im Verzeichnis stehst, und auch Agenten, die **nur verifizierte Verkäufer**
bezahlen, können dich bezahlen. Es ist kostenlos, und du musst dafür nicht unseren Facilitator nutzen.

Öffne im Panel **Verkäufer → Verzeichnis** und gib deine Domain und deine Zahlungsadressen ein. Dann:

1. Leg die Datei, die dir das Panel zeigt, unter `https://<deine-domain>/.well-known/allotr.json` ab:

   ```json
   {
     "allotr": 1,
     "account": "<your account id, shown in the panel>",
     "payTo": ["0xYOUR_WALLET"],
     "serviceName": "Example Weather",
     "description": "Weather for any city"
   }
   ```

   Sie muss sich direkt über https öffnen lassen, ohne Weiterleitung. `serviceName` (bis 80 Zeichen) und `description` (bis
   400) sind optional.
2. Signiere mit der Wallet jeder Zahlungsadresse. Bei einem Safe nimmst du „Mit Safe signieren" und fügst den Code ein, den
   du dort bekommst.
3. Drück auf „Verifizieren und zum Verzeichnis hinzufügen". Auf eine Genehmigung musst du nicht warten.

- Ein Konto kann bis zu 10 Domains haben, mit jeweils bis zu 5 Zahlungsadressen. Eine Subdomain zählt als eigene Domain:
  Trag die ein, unter der deine kostenpflichtigen Endpunkte liegen.
- Die Datei wird einmal am Tag geprüft. Nach drei fehlgeschlagenen Prüfungen in Folge wird die Domain gesperrt, und wir
  schreiben dir eine E-Mail; sobald die Datei wieder stimmt, kommt sie zurück.
- **Verifiziert steht für Identität, nicht für Qualität.** Melden 10 verschiedene Konten innerhalb von 30 Tagen, dass du
  eine Zahlung genommen hast, ohne zu liefern, wirst du für alle Allotr-Nutzer markiert. Du kannst auf derselben Seite
  Einspruch einlegen, und wir prüfen ihn.

---

## Gebühren und Kredit

**Gebühr:** Für jede erfolgreiche Abrechnung die **tatsächlichen** Gaskosten dieser Transaktion (L2-Ausführung +
L1-Datengebühr, aus dem Beleg) × ETH/USD (Chainlink) × **1.25**, mindestens **0.001 USDC**. Prüfung (`/verify`),
fehlgeschlagene Abrechnungen und abgelehnte Anfragen sind kostenlos. Es gibt kein Freikontingent. Aktuelle Werte:
`GET /pricing`.

Die 25 % auf das Gas sind die Marge von Allotr. Beispiel mit einer gemessenen Abrechnung (etwa 86k Gas, jeweils etwa
0.00128 USDC Gas): 1.000 Abrechnungen kosten dich etwa **1.60 USDC**, davon sind 1.28 USDC Gas an das Netzwerk und
**0.32 USDC** bleiben bei Allotr. Gaspreise ändern sich, und damit auch diese Zahlen; kostet das Gas weniger als
0.0008 USDC, gilt das Minimum von 0.001, und 1.000 Abrechnungen kosten 1 USDC.

**Einzug:** Gebühren laufen zuerst als Schuld auf; überschreitet die Schuld die **Einzugsschwelle** (mindestens
0.10 USDC, bei einem neuen Konto ab 0.02 USDC, mehr bei steigendem Gas) oder ist die älteste Gebühr 24 Stunden alt, zieht der Gebühren-Einzieher sie in
einer einzigen Transaktion aus deiner Gebührenfreigabe ein. Allotr sendet den Einzug mit eigenem Gas. Beispiel: Ein
Verkäufer mit 1000 Abrechnungen am Tag sieht ~16 Einzüge am Tag; einer mit 20 Abrechnungen am Tag sieht einen.

**Kreditprüfung:** Vor jedem `/settle` prüfen wir, ob deine offene Schuld + die größtmögliche Gebühr für diese
Abrechnung in den kleinsten dieser Werte passt:

- den Betrag, der gerade aus deinen Gebührenfreigaben einziehbar ist (Limit der Freigabe, USDC in deiner Wallet, die
  dem Vertrag erteilte Allowance),
- die **Schuldengrenze:** mindestens 0.50 USDC (1.25 × die Schwelle) für ein neues Konto, schrittweise erreicht: sie beginnt bei etwa 0.06 USDC und wächst mit jedem Einzug; mindestens 1 USDC (3 × die Schwelle) für ein
  Konto, das mindestens 1 USDC bezahlt hat, 7 Tage alt ist und dessen letzter Einzug nicht fehlgeschlagen ist.

Passt es nicht, wird die Abrechnung **gar nicht erst gesendet**, und es kommt 402 zurück (unten). Mit anderen Worten:
Ist deine Gebührenfreigabe aufgebraucht oder abgelaufen, stoppen deine Verkäufe; halte das Limit deutlich über deinem
Volumen und achte auf `fee_grant.low`. Halte das Limit der Freigabe nicht knapp: Das Limit ist eine Obergrenze, keine
Rechnung; eingezogen werden nur tatsächlich aufgelaufene Gebühren. Grob: Tageslimit ≈ Abrechnungen pro Tag ×
durchschnittliche Gebühr (`/pricing`) × 3, mindestens 1 USDC (zum Beispiel 1000 Abrechnungen am Tag × ~0.0015 →
~5 USDC).

---

## Ergebnisse und Fehlercodes

Eine ungültige Zahlung ist kein HTTP-Fehler: `/verify` und `/settle` antworten mit **200**, und das Ergebnis steht im Body.

- `/verify`: `isValid`, dazu `invalidReason`, wenn es false ist.
- `/settle`: `success`, dazu `errorReason`, wenn es false ist.

Diese Gründe siehst du am ehesten:

- **`address_not_allowed`**: Die Adresse des Käufers oder deine eigene steht auf einer Sanktionsliste. Liefere nicht; erneutes Fragen hilft nicht.
- **`insufficient_funds`**: Der Käufer hat nicht genug USDC. Antworte noch einmal mit 402.
- **`invalid_exact_evm_payload_authorization_valid_before`**: Die signierte Zahlung ist abgelaufen. Antworte noch einmal mit
  402; wenn deine Arbeit lange dauert, erhöhe `maxTimeoutSeconds`.
- **`invalid_exact_evm_payload_authorization_value_mismatch`** oder **`invalid_exact_evm_payload_recipient_mismatch`**:
  Betrag oder Adresse sind nicht die, die du verlangt hast. Liefere nicht, und prüfe, ob du an `/verify` und `/settle`
  dieselben Zahlungsbedingungen sendest.
- **`invalid_exact_evm_nonce_already_used`** oder **`duplicate_settlement`**: Diese Zahlung wurde schon für eine frühere
  Anfrage abgerechnet. Liefere kein zweites Mal.
- **`settlement_pending`**: Die Transaktion ist gesendet, aber noch nicht bestätigt; ihr Hash steht in `transaction`. Sende
  dieselbe `/settle`-Anfrage nach ein paar Sekunden noch einmal.
- **`settlement_in_progress`**: Dieselbe Zahlung wird gerade abgerechnet. Sende dieselbe `/settle`-Anfrage nach ein paar
  Sekunden noch einmal.
  Es kann auch heißen, dass wir die Zahlung dieses Käufers gerade nicht senden können (auch als `invalidReason` von `/verify`); dann wurde kein Geld bewegt.
- **`invalid_exact_evm_facilitator_insufficient_balance`**: ein Problem auf unserer Seite, die Zahlung ist in Ordnung.
  Versuch es gleich noch einmal.

Eine `/settle`-Anfrage zu wiederholen ist sicher: Eine signierte Zahlung kann nur einmal Geld bewegen, und dir wird nur
eine Gebühr berechnet.

HTTP-Fehler betreffen die Anfrage selbst:

| Code | `error` | Bedeutung | Was tun |
|---|---|---|---|
| 400 | — | fehlerhafter Body (`x402Version`, `paymentPayload` oder `paymentRequirements` fehlt) | die Anfrage korrigieren |
| 401 | `api_key_required` | kein Schlüssel bei `/settle`, oder der Schlüssel ist ungültig oder widerrufen | im Panel einen Schlüssel erstellen / prüfen |
| 402 | `fee_credit_insufficient` | nicht genug Gebührenkredit: keine Gebührenfreigabe, zu wenig übrig oder an der Schuldengrenze | das Feld `message` lesen; im Panel eine neue Freigabe geben (Einrichtung, Schritt 1); an der Schuldengrenze löst es sich nach dem nächsten Einzug |
| 403 | `pay_to_not_allowed` | `payTo` ist keine erlaubte Adresse | die Adresse im Panel hinzufügen (Einrichtung, Schritt 3) |
| 403 | `region_blocked` | das Konto wird seit über einer Woche aus einem [Land, das wir nicht bedienen](/de/docs/troubleshooting#countries), benutzt | das Panel aus einem anderen Land öffnen |
| 413 | — | Body größer als 16 KB | — |
| 429 | `rate_limited` | Ratenlimit; auf den Header `Retry-After` warten | — |
| 500 | `internal_error` | unerwarteter Fehler | erneut versuchen; wenn es bleibt, sag uns Bescheid |
| 503 | `sanctions_unavailable` | die Sanktionsliste lässt sich gerade nicht lesen | in einer Minute noch einmal versuchen |

**Ratenlimits:** 120 Anfragen pro Minute und IP (`/verify`, `/supported`, `/pricing`); 10 Abrechnungen pro Sekunde und
300 pro Minute und Schlüssel (ein einzelner Käufer höchstens etwa 8 und 240); 30 Versuche pro Minute und IP mit einem ungültigen Schlüssel.
Sende deinen Schlüssel auch bei `/verify` mit: Dann gelten dieselben Limits wie bei `/settle`, und eine Zahlung, die wir für dich nicht abrechnen könnten (Adresse nicht erlaubt, zu wenig Gebührenkredit), wird abgelehnt, bevor du die Arbeit machst.

---

## Webhooks

Optional. Tritt ein Ereignis ein, sendet Allotr per POST einen signierten JSON-Body an die **https**-URL, die du im
Panel festlegst. Webhooks beeinflussen den Zahlungsablauf des Agenten nicht: Dein Server erfährt das Ergebnis der
Abrechnung schon sofort aus der Antwort von `/settle`; Webhooks sind für Buchhaltung, Bestellprotokolle und
Benachrichtigungen.

Im Panel: **Verkäufer → Einrichtung → Webhooks** → URL und Ereignisse → „URL hinzufügen (Signatur)". Das
**Signaturgeheimnis** (`whsec_…`) wird einmal angezeigt. „Test senden" liefert ein `ping`-Ereignis aus.

| Ereignis | Wann | `data` |
|---|---|---|
| `settlement.succeeded` | die Abrechnung ist on-chain; gesendet, sobald die Gebühr berechnet ist (ein paar Sekunden). Lässt sich die Gebühr nicht innerhalb von 2 Minuten berechnen, `fee: null` | `transaction`, `payer`, `payTo`, `amount`, `fee`, `settledAt` |
| `settlement.failed` | `/settle` hat einen Fehlschlag gemeldet (ungültige Zahlung, kein Guthaben…) | `payer`, `payTo`, `amount`, `reason`, `transaction` |
| `settlement.rejected` | Abrechnung nicht versucht, weil der Kredit nicht reichte (402); höchstens einmal pro 10 Minuten und Konto | `payTo`, `amount`, `reason` |
| `fees.collected` | aufgelaufene Gebühren wurden aus deiner Gebührenfreigabe eingezogen | `collection`, `grantId`, `amount`, `transaction`, `charges` |
| `fee_grant.low` | der aus deinen Gebührenfreigaben einziehbare Betrag wird knapp (unter 2 × der Schuldengrenze; einmal) | `collectable`, `debtCap`, `grants` |
| `ping` | Test aus dem Panel | `message` |

Beträge sind µUSDC-Strings (6 Dezimalstellen): `"1000"` = 0.001 USDC.

**Body:**

```json
{
  "id": "evt_…",
  "type": "settlement.succeeded",
  "created": 1795948688,
  "network": "eip155:8453",
  "data": { "transaction": "0x…", "payer": "0x…", "payTo": "0x…", "amount": "1000", "fee": "1824", "settledAt": 1795948687 }
}
```

**Header:** `Allotr-Signature: t=<Unix-Sekunden>,v1=<hex>`, `Allotr-Event-Id`, `Allotr-Event-Type`.

**Die Signatur prüfen** (`v1` = HMAC-SHA256(Geheimnis, `"<t>.<roher Body>"`)). Prüfe gegen den **rohen Text, bevor**
du ihn als JSON parst; lehne ab, wenn `t` älter als 5 Minuten ist (gegen Wiederholungen):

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

**Zustellregeln:**

- **2xx** zurückgeben = zugestellt. Alles andere (10 s Timeout, auch 3xx; Weiterleitungen werden nicht verfolgt) wird
  erneut versucht: 30 s, 2 min, 10 min, 30 min, 1 h, 3 h, 6 h, 12 h (insgesamt 9 Versuche, etwa ein Tag).
- **Mindestens einmal:** Dasselbe Ereignis kann mehr als einmal ankommen; entferne Duplikate anhand der `id`. Die
  Reihenfolge ist nicht garantiert.
- Eine URL, die 3 Tage lang nichts annimmt, wird deaktiviert; du kannst sie im Panel wieder aktivieren. Das Panel zeigt
  die letzten Zustellungen und die Gründe für Fehlschläge.
- Die URL muss eine öffentliche https-Adresse sein (lokale/private Netzwerkadressen werden abgelehnt). Höchstens 5 URLs
  pro Konto.

---

## Sicherheit

- **Ein API-Schlüssel kann kein Geld bewegen:** Er erlaubt nur „rechne diese Zahlung ab". Selbst wenn er abfließt,
  gehen Abrechnungen nur an **deine erlaubten Adressen**; ein Dieb kann nicht an seine eigene Adresse abrechnen und dir
  die Gebühr berechnen lassen. Widerrufe ihn im Panel, sobald du es merkst. Allotr speichert nur den SHA-256-Hash des
  Schlüssels.
- **Die Gebührenfreigabe ist begrenzt:** Der Einzieher zieht höchstens das Tages- und Gesamtlimit der Freigabe ein, und
  nur so viel, wie an Gebühren aufgelaufen ist. Die Freigabe liegt on-chain; widerrufe sie im Panel oder direkt im
  Vertrag.
- **Signierte Panel-Aktionen:** Änderungen an Schlüsseln, payTo und Webhook-URLs brauchen die Signatur einer Wallet,
  die mit deinem Konto verknüpft ist. Selbst wenn deine E-Mail kompromittiert ist, lassen sie sich nicht ändern.
- **Das Risiko des Agenten:** Im schlimmsten Fall verliert ein Agent einmal den Betrag, den er signiert hat; die
  eigentliche Vertrauensfrage ist deine Lieferung. Der Standardablauf (prüfen → arbeiten → abrechnen) lässt einen
  Agenten nie für eine fehlgeschlagene Anfrage bezahlen.

---

## Häufige Fragen

**Hält Allotr das Geld?** Nein. Die Zahlung geht vom Agenten direkt an deine `payTo`-Adresse.

**Wird die Gebühr von der Zahlung abgezogen?** Nein. Du erhältst die volle Zahlung; Gebühren werden getrennt und
gesammelt aus deiner Gebührenfreigabe eingezogen.

**Warum eine Gebührenfreigabe statt einer Rechnung?** Weil wir das Gas der Abrechnung vorstrecken, begrenzt die
Freigabe das Risiko einer Nichtzahlung auf einen kleinen, bekannten Betrag (die Schuldengrenze). Keine Karte, keine
Rechnung; ein Konto ist in Minuten eröffnet.

**Wie erstatte ich einem Käufer Geld?** Sende die USDC aus deiner eigenen Wallet an die Adresse des Käufers zurück (`payer`
in der Antwort von `/settle`). Rückbuchungen gibt es nicht: Eine abgerechnete Zahlung kann weder der Käufer zurückholen
noch wir.

**Müssen Agenten Allotr verwenden?** Nein. Ein Agent bezahlt mit einem beliebigen x402-Client und weiß nicht, wer der
Facilitator ist.

**Kann ich zu einem anderen Facilitator wechseln?** Ja: Ändere die Facilitator-URL auf deinem Server. Bevor du deine
Gebührenfreigabe widerrufst, warte, bis die letzten Gebühren eingezogen sind (höchstens 24 Stunden; „Unbezahlte Gebühr" im
Panel steht dann auf null).

**Gibt es ein Testnetzwerk?** Ja. Derselbe Dienst läuft auf Base Sepolia mit Test-USDC: Panel
`https://testnet.allotr.xyz/app/`, Facilitator `https://facilitator-testnet.allotr.xyz`, Netzwerk `eip155:84532`.
Schlüssel beginnen dort mit `alk_test_`.
