---
title: "Für Entwickler: die Open-Source-Pakete"
description: "Nutze x402-Client, Server-Middleware, Facilitator-Kern und Vertrags-SDK in deinem eigenen Code, ohne Allotr-Konto."
---

Die Teile von Allotr, die Zahlungen signieren, prüfen und abrechnen, sind Open-Source-Pakete auf npm. Du kannst sie in
deinem eigenen Code nutzen, **ohne Allotr-Konto**: Deine Schlüssel bleiben bei dir, und unsere Server sind nur
beteiligt, wenn du dich für unseren Facilitator oder unser Relay entscheidest. Die Lizenz ist Apache-2.0.

| Paket | Was es macht |
|---|---|
| [`@allotrxyz/client`](https://www.npmjs.com/package/@allotrxyz/client) | für Agenten: bezahlt 402-Antworten innerhalb der Limits, die du festlegst (Budget, Preisobergrenze, Zustimmung, Sperrliste) |
| [`@allotrxyz/server`](https://www.npmjs.com/package/@allotrxyz/server) | für APIs: verlangt Geld für einen Endpunkt (Hono-Middleware) |
| [`@allotrxyz/facilitator`](https://www.npmjs.com/package/@allotrxyz/facilitator) | für APIs: prüft Zahlungen in deinem eigenen Prozess und rechnet sie ab |
| [`@allotrxyz/spend-controller`](https://www.npmjs.com/package/@allotrxyz/spend-controller) | liest den [SpendController-Vertrag](/de/docs/spend-controller) aus und signiert Nachrichten für ihn |
| [`@allotrxyz/delegation`](https://www.npmjs.com/package/@allotrxyz/delegation) | optionale Adapter für MetaMask-Delegationen und Coinbase Spend Permissions |
| [`@allotrxyz/shared`](https://www.npmjs.com/package/@allotrxyz/shared) | was die anderen gemeinsam nutzen: Netzwerke, USDC-Adressen, x402-Typen |

Die Pakete sind ES-Module für Node 22 oder neuer. Sie arbeiten pro Prozess mit einem Netzwerk, das du mit der
Umgebungsvariable `ALLOTR_NETWORK` wählst: `base` oder, für Test-USDC, `base-sepolia` (der Standard). Setz sie, bevor der
Prozess startet.

> Die Pakete stehen bei Version 0.1, deshalb können sich Details zwischen Versionen noch ändern. Leg die Version fest, die
> du nutzt.

---

## Welches brauche ich?

- **Mein KI-Tool soll APIs bezahlen:** Du brauchst kein Paket. Verbinde den [gehosteten MCP-Server](/de/docs/agents).
- **Ich schreibe meinen eigenen Agenten, und er hat seinen eigenen Schlüssel:** `@allotrxyz/client`.
- **Ich verkaufe eine API:** `@allotrxyz/server` mit einem Facilitator oder die offiziellen x402-Pakete. Siehe die
  [Anleitung für Verkäufer](/de/docs/sellers).
- **Ich will nicht von einem gehosteten Facilitator abhängen:** `@allotrxyz/facilitator`, in deinem Server.

---

## Ein Agent mit eigener Wallet

```bash
npm install @allotrxyz/client viem
```

```ts
import { privateKeyToAccount } from "viem/accounts";
import { createPaidFetch, PolicyRejectedError, usdc, USDC_ASSET } from "@allotrxyz/client";
import { JsonFileLedgerStore } from "@allotrxyz/client/node";

const paidFetch = createPaidFetch({
  signer: privateKeyToAccount(process.env.AGENT_PRIVATE_KEY as `0x${string}`),
  policy: {
    assets: [USDC_ASSET],
    maxPerRequest: usdc("0.05"),
    budget: { limit: usdc("1"), window: "24h" },
    confirmAbove: { threshold: usdc("0.02"), confirm: ({ url, amount }) => askSomeone(url, amount) },
  },
  ledgerStore: new JsonFileLedgerStore("data/ledger.json"),
});

try {
  const res = await paidFetch("https://demo.allotr.xyz/api/joke");
  console.log(await res.json());
} catch (e) {
  if (e instanceof PolicyRejectedError) console.log("not paid:", e.message);
  else throw e;
}

// Your own way of asking; anything but true means "don't pay".
async function askSomeone(url: string, amount: bigint) {
  return false;
}
```

Lass nur einen kleinen USDC-Betrag auf der Adresse des Agenten: Die Limits stecken hier in deinem Programm, nicht on-chain.
ETH ist nicht nötig; der Facilitator des Verkäufers zahlt das Gas.

**Policy**

| Option | Was sie macht |
|---|---|
| `assets` | die Token und Netzwerke, die ausgegeben werden dürfen (Pflicht) |
| `maxPerRequest` | der Höchstbetrag für eine einzelne Zahlung |
| `budget` | der Höchstbetrag insgesamt (`"total"`) oder in den letzten 24 Stunden (`"24h"`) |
| `confirmAbove` | fragt vor einer Zahlung über der Schwelle deine Funktion |
| `allowedHosts`, `allowedPayTo` | bezahlt nur diese Websites oder Adressen |
| `maxValiditySeconds` | wie lange eine signierte Zahlung gültig bleibt (standardmäßig 120) |

**Gut zu wissen**

- **Das Budget wird vor dem Signieren reserviert.** Bestätigt der Verkäufer die Zahlung nicht, bleibt der Betrag
  reserviert, bis die Signatur abläuft, denn der Verkäufer könnte sie noch nutzen. `paidFetch.reconcile()` prüft danach die
  Chain und gibt ihn frei. Dafür braucht es einen Lesezugriff auf die Chain; siehe unten.
- **Das Ausgabenbuch liegt standardmäßig im Arbeitsspeicher.** Mit einem Dateispeicher wie oben übersteht das Budget einen
  Neustart.
- **Weiterleitungen werden nicht verfolgt,** damit eine Signatur nicht an eine andere Website weitergereicht werden kann.
- **Verkäufer, die kassieren, ohne zu liefern,** landen auf einer Sperrliste (`paidFetch.blocklist`): Nach zwei
  Verstößen innerhalb von 7 Tagen werden sie für 24 Stunden gesperrt, dann für 7 Tage, dann dauerhaft.

Um Zahlungen on-chain zu prüfen, übergib zwei Funktionen, die auf einem viem-Client aufbauen:

```ts
import { createPublicClient, http, type Chain } from "viem";
import { base } from "viem/chains";
import { viemAuthorizationChecker, viemSettlementVerifier } from "@allotrxyz/client";

const chain = createPublicClient({ chain: base as Chain, transport: http() });
const checks = {
  isAuthorizationUsed: viemAuthorizationChecker(chain),
  verifySettlement: viemSettlementVerifier(chain),
};
// createPaidFetch({ ...checks, signer, policy })
```

---

## Eine kostenpflichtige API mit eigenem Facilitator

`@allotrxyz/server` funktioniert mit einem gehosteten Facilitator ([Beispiel](/de/docs/sellers/server#own-package)) oder mit
einem, der in deinem Prozess läuft:

```bash
npm install @allotrxyz/server @allotrxyz/facilitator hono viem
```

```ts
import { Hono } from "hono";
import { paymentMiddleware } from "@allotrxyz/server";
import { createNodeFacilitator } from "@allotrxyz/facilitator/node";

const { facilitator } = createNodeFacilitator({
  privateKey: process.env.FACILITATOR_PRIVATE_KEY as `0x${string}`, // pays the gas: keep a little ETH on it
  dbPath: "data/settlements.db",
});

const app = new Hono();
app.use(
  paymentMiddleware(facilitator, {
    "GET /api/data": { price: "0.01", payTo: "0xYOUR_WALLET", description: "Example paid data" },
  }),
);
app.get("/api/data", (c) => c.json({ ok: true }));
```

Dieser Schlüssel zahlt nur das Gas; Zahlungen gehen direkt an `payTo`. Nimm dafür einen eigenen Schlüssel, betreibe pro
Schlüssel nur einen Prozess und setz mit `BASE_MAINNET_RPC_URL` deine eigene RPC-Adresse. Dieser Teil braucht Node 24 oder
neuer (er nutzt das eingebaute SQLite).

Standardmäßig wird erst die Zahlung geprüft, dann läuft dein Handler, und abgerechnet wird nur, wenn er erfolgreich war.
Ist die Arbeit selbst teuer, kannst du mit `flow: "upfront"` an einer Route zuerst abrechnen.

---

## Freigaben lesen

`@allotrxyz/spend-controller` enthält das ABI des Vertrags, Funktionen zum Lesen von Freigaben und die EIP-712-Nachrichten
für jede signierte Aktion:

```ts
import { createPublicClient, http } from "viem";
import { base } from "viem/chains";
import { availableToTopUp, readGrant } from "@allotrxyz/spend-controller";

const client = createPublicClient({ chain: base, transport: http() });
const grant = await readGrant(client, 1n);
console.log(grant.owner, grant.agent, await availableToTopUp(client, 1n)); // in µUSDC
```

---

## Den ganzen Dienst selbst betreiben

Die gehosteten Dienste (MCP-Server, Panel, Relay, Facilitator) liegen im selben
[GitHub-Repository](https://github.com/0xAlpErTunga/allotr) und laufen auch auf deiner eigenen Maschine;
[Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md) (auf Englisch) beschreibt, was sie
brauchen. Ihre Lizenz (FSL-1.1-ALv2) erlaubt nicht, sie als konkurrierenden Dienst anzubieten; jede Version wird nach zwei
Jahren Apache-2.0.

Einen Fehler gefunden, oder fehlt etwas? Öffne ein Issue auf GitHub. Bei Sicherheitsproblemen schreib stattdessen an
[security@allotr.xyz](mailto:security@allotr.xyz).
