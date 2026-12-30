---
title: "Server anbinden"
description: "Ergänz deine API um x402, mit Allotr als Facilitator: Konto, Schlüssel, Code und was du vor dem Start prüfst."
---

Dein Server nennt den Preis und macht die Arbeit. Allotr prüft die Zahlung, sendet sie auf Base und zahlt das Gas.

<ol class="flow">
<li data-from="Agent" data-to="Dein Server"><span>Fragt nach den Daten</span></li>
<li data-from="Dein Server" data-to="Agent"><span>Antwortet mit 402, Preis und deiner Adresse</span></li>
<li data-from="Agent" data-to="Dein Server"><span>Fragt erneut, mit signierter Zahlung</span></li>
<li data-from="Dein Server" data-to="Allotr"><span><code>/verify</code>, dann deine Arbeit, dann <code>/settle</code></span></li>
<li data-from="Dein Server" data-to="Agent"><span>Liefert Daten und Beleg</span></li>
</ol>

<a id="setup"></a>

## Konto einrichten

Du brauchst eine Krypto-Wallet, die im Browser funktioniert (eine Erweiterung oder der Browser in einer Wallet-App). Öffne
`https://app.allotr.xyz/app/sellers`, melde dich mit einem E-Mail-Code, Google oder einer Wallet an und verknüpfe die Wallet,
die deine Zahlungen empfängt. Die Seite **Einrichtung** hat vier Schritte:

<ol class="steps">
<li>

### Gebührenfreigabe

Mit „Allotr eine Gebührenfreigabe geben“ erlaubst du uns in begrenztem Umfang (on-chain, im SpendController-Vertrag),
**nur aufgelaufene Facilitator-Gebühren** aus deiner Wallet einzuziehen.

- Die vorausgefüllten Werte (höchstens 1 USDC pro Tag, 5 USDC insgesamt, 90 Tage) sind ein Vorschlag; passe sie an dein
Verkaufsvolumen an (eine grobe Formel steht [unter Gebühren und Kredit](/de/docs/sellers/fees)). Eine Freigabe lässt sich nachträglich nicht
bearbeiten: Für andere Limits gibst du eine neue und widerrufst die alte.
- Du signierst zweimal (USDC-`permit` + die Freigabe); kein ETH nötig. Diese Freigabe ist kostenlos, aber in deiner
Wallet müssen mindestens **0.10 USDC** liegen (zum Schutz vor Spam mit Schlüsseln ohne Guthaben).
- Tipp: Gib sie **aus der Wallet, die Zahlungen empfängt**; dort kommt mit jedem Verkauf Geld an, aus dem die Gebühren
bezahlt werden.
- **Ist die Freigabe aufgebraucht, wird nichts mehr abgerechnet:** Wenn ein Limit erreicht ist, die Freigabe abläuft oder
deine Wallet zu wenig USDC hat, werden neue Abrechnungen mit 402 (`fee_credit_insufficient`) abgelehnt, bis du eine neue
gibst. Der [Webhook](/de/docs/sellers/webhooks) `fee_grant.low` warnt dich vorher. Auch wenn du die Freigabe widerrufst,
wird nichts mehr abgerechnet.

</li>
<li>

### API-Schlüssel

Drück auf „Schlüssel erstellen (Signatur)“. Der Schlüssel (`alk_live_…`) wird nur **einmal** angezeigt; speichere ihn in den Secrets deines Servers. Die Beispiele unten lesen ihn aus der Umgebungsvariable `ALLOTR_FACILITATOR_KEY`. Nimm
für jeden Server einen eigenen Schlüssel; du kannst bis zu 20 aktive Schlüssel haben und sie einzeln widerrufen.

</li>
<li>

### Zahlungsadressen (payTo)

Abgerechnet wird nur an Adressen auf dieser Liste. Wenn du deinen ersten Schlüssel
erstellst, werden deine verknüpften Wallets automatisch hinzugefügt; um eine andere Adresse hinzuzufügen oder zu
entfernen, brauchst du eine Signatur.

</li>
<li>

### Zu deinem Server hinzufügen

Wie das geht, zeigt der Abschnitt darunter.

</li>
</ol>

Allotr ist in [einigen Ländern](/de/docs/troubleshooting#countries) nicht verfügbar.

<a id="connect"></a>

## In deinen Code einbauen

Auf deinem Server ändern sich nur die **Facilitator-URL** und der Header mit dem **API-Schlüssel**, der zu
`/settle`-Anfragen hinzukommt. Preise, `payTo`, kostenpflichtige Endpunkte und alles auf der Seite des Agenten bleiben gleich.

<a id="official"></a>

### Offizielle x402-Pakete (`@x402/hono`)

Im Livebetrieb getestet mit `@x402/core` 2.31.0, `@x402/hono` 2.31.0 und `@x402/evm` 2.31.0:

```ts
import { Hono } from "hono";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { HTTPFacilitatorClient } from "@x402/core/server";

const facilitator = new HTTPFacilitatorClient({
  url: "https://facilitator.allotr.xyz",
  // /settle needs a key; send it with /verify too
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

Auch die anderen offiziellen x402-Pakete kommunizieren über `HTTPFacilitatorClient` aus `@x402/core` mit dem Facilitator: Übergib `url` und
`createAuthHeaders` genauso wie oben. Wenn es hakt, sag uns Bescheid.

<a id="own-package"></a>

### `@allotrxyz/server`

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

Sie prüft die Zahlung, führt deinen Handler aus und rechnet nur ab, wenn der Handler erfolgreich war. Dauert
eine Abrechnung länger als üblich, fragt sie von selbst noch einmal nach (bis zu 45 Sekunden lang).

Gib jede bezahlte Route mit ihrem genauen Pfad an, vom Stamm der App aus. Parameter (`/users/:id`) und Platzhalter
(`/files/*`) werden nicht unterstützt: Der Server startet dann nicht und nennt dir die falsche Route. Versionen vor 0.1.2
haben solche Routen ohne Bezahlung ausgeliefert. Wenn du eine davon nutzt, aktualisiere das Paket.

<a id="any-language"></a>

### Eine andere Sprache / eigener x402-Code

Ruf zwei Endpunkte aus deinem Code auf. Die Seite [Facilitator-API](/de/docs/facilitator-api) zeigt beide mit Beispielen. Empfohlene Reihenfolge (der übliche x402-Ablauf): **prüfen → Arbeit erledigen → bei Erfolg abrechnen**. Rechne eine
fehlgeschlagene Anfrage nicht ab.

<a id="before-live"></a>

## Bevor du live gehst

- **Teste zuerst im Testnetz.** Nur Facilitator-Adresse, Netzwerk und Schlüssel ändern sich: [Netzwerke und Adressen](/de/docs/networks).
- **Rechne mit „noch nicht“.** `settlement_pending` und `settlement_in_progress` sind keine Fehler, sondern heißen: in ein paar Sekunden erneut fragen. Mehr dazu: [Fehler und Limits](/de/docs/sellers/errors).
- **Plan bei der Gebührenfreigabe etwas Luft ein.** Ist sie aufgebraucht, kannst du nichts mehr verkaufen: [Gebühren und Kredit](/de/docs/sellers/fees).

Die Seite **Übersicht** zeigt, was in den letzten 7 Tagen abgerechnet wurde, und weist dich darauf hin, wenn ein Schritt
fehlt. Unter **Abrechnungen** findest du jede Abrechnung mit ihrer Gebühr und auch die, die wir abgelehnt haben, samt
Grund. Die Liste kannst du als CSV exportieren.

<a id="security"></a>

## Sicherheit

- **Ein API-Schlüssel kann kein Geld bewegen:** Mit ihm lassen sich nur Zahlungen abrechnen. Selbst wenn er in falsche
  Hände gerät, gehen Abrechnungen nur an **deine erlaubten Adressen**; ein Dieb kann nicht an seine eigene Adresse
  abrechnen und die Gebühr dir überlassen. Widerrufe ihn im Panel, sobald du es merkst. Allotr speichert nur den SHA-256-Hash des
  Schlüssels.
- **Die Gebührenfreigabe ist begrenzt:** Mehr als das Tages- und das Gesamtlimit der Freigabe können wir nicht
  einziehen, und immer nur so viel, wie an Gebühren aufgelaufen ist. Die Freigabe liegt on-chain; widerrufe sie im Panel oder direkt im
  Vertrag.
- **Signierte Panel-Aktionen:** Wer Schlüssel, payTo oder Webhook-URLs ändern will, braucht die Signatur einer Wallet,
  die mit deinem Konto verknüpft ist. Selbst wenn jemand Zugriff auf deine E-Mails hat, kann er sie nicht ändern.
- **Das Risiko des Agenten:** Im schlimmsten Fall verliert ein Agent einmal den Betrag, den er signiert hat; vertrauen
  muss er vor allem darauf, dass du lieferst. Beim Standardablauf (prüfen → arbeiten → abrechnen) bezahlt ein Agent nie
  für eine fehlgeschlagene Anfrage.

<a id="faq"></a>

## Häufige Fragen

### Verwahrt Allotr das Geld?

Nein. Die Zahlung geht vom Agenten direkt an deine `payTo`-Adresse.

### Wie erstatte ich einem Käufer Geld?

Sende die USDC aus deiner eigenen Wallet an die Adresse des Käufers zurück (`payer`
in der Antwort von `/settle`). Rückbuchungen gibt es nicht: Eine abgerechnete Zahlung können weder der Käufer noch wir
zurückholen.

### Müssen Agenten Allotr verwenden?

Nein. Ein Agent bezahlt mit einem beliebigen x402-Client und weiß nicht, wer der
Facilitator ist.

### Kann ich zu einem anderen Facilitator wechseln?

Ja: Ändere die Facilitator-URL auf deinem Server. Bevor du deine
Gebührenfreigabe widerrufst, warte, bis die letzten Gebühren eingezogen sind (das dauert höchstens 24 Stunden;
„Unbezahlte Gebühr“ im Panel steht dann auf null).
