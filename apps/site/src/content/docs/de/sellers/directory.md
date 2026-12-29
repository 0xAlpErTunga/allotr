---
title: "Gefunden und verifiziert werden"
description: "Bring deine kostenpflichtigen Endpunkte in den Katalog, den Agenten durchsuchen, und weise Domain und Zahlungsadresse nach."
---

Zwei voneinander unabhängige Dinge helfen Agenten, dich zu finden und dir zu vertrauen. Beide sind kostenlos.

| | Dienstkatalog | Verifizierter Verkäufer |
|---|---|---|
| Was es zeigt | Deine kostenpflichtigen Endpunkte und Preise | Domain und Zahlungsadresse gehören zusammen |
| Wie du hineinkommst | Von selbst, nach der ersten Zahlung über unseren Facilitator | Mit einer Datei auf deiner Domain und einer Signatur |
| Unser Facilitator nötig? | Ja | Nein |

<a id="catalog"></a>

## In den Katalog kommen

Der Facilitator führt einen öffentlichen **Dienstkatalog** der kostenpflichtigen Endpunkte, die über ihn abgerechnet werden. Agenten, die Allotr nutzen, durchsuchen ihn mit `list_services`; außerdem erscheint er im Panel auf der Seite Dienste. Der Eintrag ist kostenlos, und du musst dich dafür nicht anmelden.

Damit ein Endpunkt gelistet wird, beschreibe ihn in seiner 402-Antwort mit der x402-Erweiterung [`bazaar`](https://github.com/x402-foundation/x402/blob/main/specs/extensions/bazaar.md). Mit `@allotrxyz/server` ergänzt du die Route um `discovery` und `service`:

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

<a id="verified"></a>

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
2. Signiere mit der Wallet jeder Zahlungsadresse. Bei einem Safe nimmst du „Mit Safe signieren“ und fügst den Code ein, den
   du dort bekommst.
3. Drück auf „Verifizieren und zum Verzeichnis hinzufügen“. Auf eine Genehmigung musst du nicht warten.

<div class="note care">

**Verifiziert steht für Identität, nicht für Qualität.** Melden 10 verschiedene Konten innerhalb von 30 Tagen, dass du
kassiert hast, ohne zu liefern, wirst du für alle Allotr-Nutzer markiert. Du kannst auf derselben Seite
Einspruch einlegen, und wir prüfen ihn.

</div>

- Ein Konto kann bis zu 10 Domains haben, mit jeweils bis zu 5 Zahlungsadressen. Eine Subdomain zählt als eigene Domain:
  Trag die ein, unter der deine kostenpflichtigen Endpunkte liegen.
- Die Datei wird einmal am Tag geprüft. Nach drei fehlgeschlagenen Prüfungen in Folge wird die Domain gesperrt, und wir
  schreiben dir eine E-Mail; sobald die Datei wieder stimmt, wird die Sperre aufgehoben.
