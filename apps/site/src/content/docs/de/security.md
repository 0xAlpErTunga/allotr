---
title: "Architektur und Sicherheit"
description: "Was jeder Teil von Allotr macht, welche Schlüssel es gibt und wer sie hält, was wir speichern und was passiert, wenn etwas schiefgeht."
order: 21
group: reference
---

Diese Seite erklärt, wie Allotr aufgebaut ist und wo die Vertrauensgrenzen liegen. Kurz gesagt: Dein Geld bleibt in
deiner Krypto-Wallet, Limits werden von einem Vertrag durchgesetzt, den niemand kontrolliert, und jeder Schlüssel, den
wir halten, kann nur eine enge, begrenzte Aufgabe erfüllen.

> **Status:** offene Beta auf Base (USDC): Das Gesamtbudget jeder Freigabe ist auf 100 USDC begrenzt.

---

## Die Teile

| Teil | Was er macht | Wo er läuft | Hält er Geld? |
|---|---|---|---|
| **SpendController** | Setzt Freigaben durch: Limits, Ablauf, Hierarchie, Widerruf | Base (Smart Contract) | Nein, hält nie Token |
| **Ausgabe-Wallet des Agenten** | Ein kleiner Puffer, aus dem der Agent Verkäufer bezahlt | Eine Adresse pro Konto | Ja, nur den Puffer |
| **MCP-Server** | Tools für dein KI-Tool, Aufgabenbudgets und Anteile, Zustimmungen, Warnungen | `app.allotr.xyz` | Nein |
| **Relay** | Sendet Aufladungen, Rückerstattungen, Freigaben und Widerrufe, damit niemand ETH braucht | Dieselbe Maschine, eigener Prozess und eigene Wallet | Nur ETH für Gas |
| **Facilitator** | Prüft und rechnet x402-Zahlungen für API-Anbieter ab | `facilitator.allotr.xyz` | Nur ETH für Gas |
| **Panel** | Anmelden, Wallets verknüpfen, Freigaben erteilen, zustimmen, widerrufen, Einstellungen | `app.allotr.xyz/app/` | Nein |

**Facilitator und Agenten-Budgets sind getrennte Produkte.** Der Facilitator weiß nichts von Budgets, und Agenten
brauchen unseren Facilitator nicht: Sie bezahlen jeden x402-Verkäufer mit einer standardmäßigen signierten Überweisung.

---

## Schlüssel und wer sie hält

| Schlüssel | Gehalten von | Was er kann | Falls er abfließt |
|---|---|---|---|
| Schlüssel deiner Krypto-Wallet | **Nur dir** | Alles mit deinem Geld | Wir sehen oder speichern ihn nie |
| Sitzungsschlüssel des Agenten (Orchestrator) | Unser Server, mit AES-256-GCM verschlüsselt und an dein Konto gebunden | Innerhalb deiner Freigabe aufladen; Verkäufer aus dem Puffer bezahlen | Verlust begrenzt auf den Puffer plus das Tageslimit deiner Freigabe; Widerruf mit einer Signatur |
| Relay-Schlüssel | Unser Server | Von anderen signierte Transaktionen einreichen; ihr Gas zahlen | Kann kein Nutzergeld bewegen: Jede Aktion braucht die Signatur des Nutzers oder Agenten, und Empfänger und Gebühr sind signiert |
| Abrechnungsschlüssel des Facilitators | Unser Server | Signierte EIP-3009-Überweisungen von Verkäufern einreichen | Kann Betrag oder Empfänger nicht ändern; Verlust begrenzt auf sein eigenes Gas-ETH |
| Gebühren- und Abo-Einzieher | Unser Server | Facilitator-Gebühren und das Pro-Abo aus den ihnen erteilten Freigaben einziehen | Begrenzt auf das, was diese Freigaben erlauben; jeder Nutzer kann seine mit einer Signatur widerrufen |
| Gebührenempfänger (Treasury) | Eine eigene Wallet, **nicht** auf dem Server | Empfängt Relay-Gebühren | Nicht auf dem Server, deshalb kann ein Servereinbruch die eingenommenen Gebühren nicht abgreifen |

Hauptschlüssel und Dienstschlüssel sind in einem Passwortmanager gesichert, nicht im Code oder im Repository.

---

## Signaturen, die Geld schützen

Eine E-Mail-Sitzung allein kann kein Geld bewegen. Diese Aktionen brauchen eine **EIP-712-Signatur einer verknüpften
Krypto-Wallet** (Domain `Allotr MCP`):

- eine Wallet verknüpfen oder entfernen und ihre Reihenfolge ändern,
- ein KI-Tool mit deinem Konto verbinden (OAuth-Zustimmung),
- einer großen oder pausierten Zahlung zustimmen,
- Agenten-Einstellungen ändern (Puffer, Zustimmungsschwelle, Verkäufermodus),
- Facilitator-API-Schlüssel, Auszahlungsadressen und Webhooks anlegen oder widerrufen.

Signaturen für Einstellungen tragen eine steigende Frist, damit eine alte Signatur nicht erneut verwendet werden kann.
Zustimmungen gelten nur einmal und laufen ab.

---

## Anmeldung und Verbindungen

- Konten lassen sich mit einem E-Mail-Code oder einer Wallet (SIWE, EIP-4361) eröffnen. Ein Konto kann mehrere Wallets
  verknüpfen.
- KI-Tools verbinden sich über **OAuth 2.1**: PKCE (S256) ist Pflicht, Tokens sind an die MCP-Ressource gebunden
  (RFC 8707), Access-Tokens gelten 1 Stunde, Refresh-Tokens 30 Tage und rotieren bei jeder Nutzung; wird ein altes
  Refresh-Token erneut verwendet, wird die ganze Kette widerrufen. Clients registrieren sich dynamisch (DCR).
- Anmeldeseiten nutzen eine strenge Content Security Policy und lassen sich nicht einbetten. Anfragen, die etwas
  ändern, prüfen Origin und ein CSRF-Token, und Endpunkte sind pro IP begrenzt.

---

## Was wir speichern

- **On-chain (öffentlich):** Freigaben, Aufladungen, Gebühren, Widerrufe, Zahlungen.
- **Auf unserem Server (SQLite):** Konten und verknüpfte Wallets, verschlüsselte Agentenschlüssel, Aufgaben und
  Anteile, offene Zustimmungen, Einstellungen, Ausgabenverlauf, Sperrlisten-Einträge, Facilitator-API-Schlüssel (nur
  als SHA-256-Hashes), Webhook-Geheimnisse (verschlüsselt). E-Mail-Codes und Tokens werden nur als Hashes gespeichert.
- **Nicht gespeichert:** deine Wallet-Schlüssel, Kartendaten (es gibt keine Karten).

Die Datenbank wird alle 6 Stunden auf dem verschlüsselten Volume des Servers gesichert, zusätzlich zu den
Volume-Snapshots des Hosting-Anbieters.

---

<a id="base"></a>

## Welches Netzwerk und was es absichert

Der Vertrag, der Limits, Freigaben und Widerrufe durchsetzt, läuft auf **Base**, einem von Coinbase gebauten Netzwerk,
das auf Ethereum aufsetzt (ein Ethereum-„L2"). Auf Base werden Transaktionen schnell und günstig verarbeitet, die
Garantien kommen aber von Ethereum:

- **Die Daten liegen auf Ethereum:** Die Transaktionsdaten von Base werden auf Ethereum veröffentlicht (EIP-4844-„Blobs").
  Jeder kann den Zustand von Base daraus neu berechnen.
- **Jeder kann widersprechen:** Den Zustand, den Base an Ethereum meldet, prüft ein Beweissystem, und jeder kann eine
  falsche Behauptung anfechten, ohne um Erlaubnis zu fragen.
- **Abhebungen brauchen keine Erlaubnis:** Jeder kann eine Abhebung von Base nach Ethereum selbst auf Ethereum beweisen
  und abschließen; es gibt eine Wartezeit.

Es gibt Grenzen, die man kennen sollte:

- **Ein Sequencer:** Ein einzelner Sequencer ordnet die Transaktionen auf Base heute. Er kann Transaktionen verzögern,
  aber nicht für dich signieren oder dein Geld nehmen. Eine ausgelassene Transaktion kann über den Base-Vertrag auf
  Ethereum eingereicht werden und muss dann innerhalb von etwa 12 Stunden auf Base aufgenommen werden.
- **Upgrades:** Die Verträge von Base auf Ethereum können aktualisiert werden. Dafür braucht es Signaturen sowohl von
  Coinbase als auch von einem Security Council, dessen Mitglieder unabhängig von Coinbase sind; keine Seite kann sie
  allein ändern.
- **Reife:** Auf der für L2s üblichen Skala steht Base auf „Stage 1": Das Beweissystem läuft und ist für alle offen,
  aber ein Security Council kann in Notfällen noch eingreifen.

Unser eigener Vertrag (SpendController) fügt daran nichts hinzu und nimmt nichts weg: Er hat keinen Eigentümer oder
Admin, kann nicht geändert werden und hält kein Geld. Solange der Vertrag derselbe bleibt, können weder wir noch sonst
jemand seine Regeln ändern; wie weit du dem Netzwerk selbst vertrauen kannst, hängt von den Punkten oben ab.

Der Dienst läuft auf **Base** mit USDC. Eine separate Testinstallation läuft auf Base Sepolia (`testnet.allotr.xyz`);
das Geld dort ist nicht echt. Details findest du in der Dokumentation von Base: [docs.base.org](https://docs.base.org).

---

## Was dich schützt, wenn etwas schiefgeht

1. **Der Vertrag:** Keine Transaktion kann mehr bewegen, als deine Freigabe erlaubt, egal wer sie sendet. Ein Widerruf
   braucht eine Signatur und wirkt sofort für die Freigabe und alles darunter.
2. **Der MCP-Server:** Aufgabenbudgets, Anteile der Subagenten, Zustimmung bei großen Zahlungen, Pausen bei
   ungewöhnlichem Verhalten.
3. **Der Client:** Der Agent signiert keine Zahlung über seiner Richtlinie und keine Gebühr über seiner Obergrenze.

Wären unsere Server morgen weg, wäre dein Geld immer noch in deiner Krypto-Wallet. Du kannst Freigaben selbst in einem
Block-Explorer widerrufen (mit etwas ETH für Gas), und der Puffer in der Wallet des Agenten ist durch deine
Einstellungen begrenzt.

## Verkäufer und Zahlungssicherheit

- Kostenpflichtige Aufrufe gehen nur an öffentliche https-Adressen (aufgelöste IPs werden geprüft, und die Verbindung
  geht an diese IP), ohne Weiterleitungen, mit 20 Sekunden Timeout und 1 MB Antwortlimit.
- Agenten bezahlen mit EIP-3009, deshalb kann ein schlechter Verkäufer im schlimmsten Fall eine einzige Zahlung
  behalten, die der Agent signiert hat. Wiederholungstäter kommen auf die Sperrliste, und wenn genug Konten denselben
  Verkäufer melden, wird er in jedem Plan für alle markiert.

---

## Lizenzen

Bibliotheken, der Vertrag und Beispiele stehen unter **Apache-2.0**. Gehostete Dienste (MCP-Server, Relay,
Facilitator, Panel) stehen unter **FSL-1.1-ALv2**: Du kannst sie lesen und betreiben, aber nicht als konkurrierenden
gehosteten Dienst anbieten; jede Version wird nach zwei Jahren Apache-2.0. Der Quellcode liegt auf
[GitHub](https://github.com/0xAlpErTunga/allotr).
