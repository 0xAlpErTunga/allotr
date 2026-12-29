---
title: "Architektur und Sicherheit"
description: "Was jeder Teil von Allotr macht, welche Schlüssel es gibt und wer sie hat, was wir speichern und was passiert, wenn etwas schiefgeht."
---

Diese Seite erklärt, wie Allotr aufgebaut ist und wo die Vertrauensgrenzen liegen. Kurz gesagt: Dein Geld bleibt in
deiner Krypto-Wallet, die Limits setzt ein Vertrag durch, den niemand kontrolliert, und mit jedem Schlüssel, den wir
haben, lässt sich nur eine eng begrenzte Aufgabe erfüllen.

> **Status:** Offene Beta auf Base (USDC). Das Gesamtbudget jeder Freigabe ist auf 100 USDC begrenzt.

---

## Die Teile

| Teil | Was er macht | Wo er läuft | Liegt dort Geld? |
|---|---|---|---|
| **SpendController** | Setzt Freigaben durch: Limits, Ablauf, Hierarchie, Widerruf | Base (Smart Contract) | Nein, nie |
| **Agenten-Wallet** | Ein kleiner Puffer, aus dem der Agent Verkäufer bezahlt | Eine Adresse pro Konto | Ja, nur den Puffer |
| **MCP-Server** | Tools für dein KI-Tool, Aufgabenbudgets und Anteile, Zustimmungen, Warnungen | `app.allotr.xyz` | Nein |
| **Relay** | Sendet Aufladungen, Rückerstattungen, Freigaben und Widerrufe, damit niemand ETH braucht | Dieselbe Maschine, eigener Prozess und eigene Wallet | Nur ETH für Gas |
| **Facilitator** | Prüft x402-Zahlungen für API-Anbieter und rechnet sie ab | `facilitator.allotr.xyz` | Nur ETH für Gas |
| **Panel** | Anmelden, Wallets verknüpfen, Freigaben erteilen, zustimmen, widerrufen, Einstellungen | `app.allotr.xyz/app/` | Nein |

**Facilitator und Agenten-Budgets sind zwei getrennte Produkte.** Der Facilitator weiß nichts von Budgets, und Agenten
brauchen unseren Facilitator nicht: Sie bezahlen jeden x402-Verkäufer mit einer gewöhnlichen signierten Überweisung.

---

## Schlüssel und wer sie hat

| Schlüssel | Wer ihn hat | Was er kann | Falls er in falsche Hände gerät |
|---|---|---|---|
| Schlüssel deiner Krypto-Wallet | **Nur du** | Über dein gesamtes Geld verfügen | Wir bekommen ihn nie zu sehen und speichern ihn nie |
| Schlüssel der Agenten-Wallet | Unser Server, mit AES-256-GCM verschlüsselt und an dein Konto gebunden | Innerhalb deiner Freigabe aufladen; Verkäufer aus dem Puffer bezahlen | Der Verlust ist auf den Puffer plus das Tageslimit deiner Freigabe begrenzt, bis du die Freigabe mit einer Signatur stoppst |
| Relay-Schlüssel | Unser Server | Von anderen signierte Transaktionen einreichen; ihr Gas zahlen | Kann kein Nutzergeld bewegen: Jede Aktion braucht die Signatur des Nutzers oder Agenten, und Empfänger und Gebühr sind signiert |
| Abrechnungsschlüssel des Facilitators | Unser Server | Signierte EIP-3009-Überweisungen von Verkäufern einreichen | Kann weder Betrag noch Empfänger ändern; der Verlust ist auf sein eigenes ETH für Gas begrenzt |
| Schlüssel für den Einzug von Gebühren und Abos | Unser Server | Facilitator-Gebühren und das Pro-Abo aus den ihnen erteilten Freigaben einziehen | Begrenzt auf das, was diese Freigaben erlauben; jeder Nutzer kann seine mit einer Signatur widerrufen |
| Gebührenempfänger (Treasury) | Ein Safe auf Base; sein Schlüssel liegt **nicht** auf dem Server | Empfängt unsere Gebühren | Der Schlüssel liegt nicht auf dem Server; wer dort einbricht, kommt also nicht an die eingenommenen Gebühren |

Hauptschlüssel und Dienstschlüssel sind in einem Passwortmanager gesichert, nicht im Code oder im Repository.

### Was wir können und was nicht

- **Wir können nicht** mehr aus deiner Wallet nehmen, als deine Freigabe erlaubt, eine Freigabe verlängern, ihre Limits
  ändern oder dich daran hindern, sie zu widerrufen. Der Vertrag hat dafür keine Funktion.
- **Der Schlüssel der Agenten-Wallet liegt bei uns.** Der Puffer darin (standardmäßig 2 USDC) bleibt dort, bis er ausgegeben
  oder zurückerstattet wird; wie groß er ist, bestimmst du.
- **Wir legen den Gebührensatz fest.** Er ist nicht im Vertrag festgeschrieben. Jede Gebühr steht in der signierten
  Nachricht und ist on-chain sichtbar, eine Nutzungsgebühr aus deiner Freigabe wird auf deren Limits angerechnet, und Änderungen
  kündigen wir mindestens 30 Tage vorher an.
- **Aufgabenbudgets, Anteile, Zustimmungen und Regeln für Verkäufer** setzt unser Server durch, nicht die Chain. Würde
  jemand in den Server einbrechen, gälten die Limits deiner Freigabe trotzdem.

---

## Signaturen, die Geld schützen

Mit einer E-Mail-Sitzung allein lässt sich dein Geld nicht ausgeben; die einzige Überweisung, die damit möglich ist, ist
die Rücksendung des Puffers an die Wallet, aus der er kam. Diese Aktionen brauchen eine **EIP-712-Signatur einer verknüpften
Krypto-Wallet** (Domain `Allotr MCP`):

- eine Wallet verknüpfen oder entfernen und ihre Reihenfolge ändern,
- ein KI-Tool mit deinem Konto verbinden (OAuth-Zustimmung),
- einer großen oder pausierten Zahlung zustimmen,
- Agenten-Einstellungen ändern (Puffer, Zustimmungsschwelle, Verkäufermodus),
- die E-Mail-Adresse des Kontos ändern oder das Konto löschen,
- Facilitator-API-Schlüssel, Zahlungsadressen und Webhooks anlegen oder widerrufen.

Jede dieser Signaturen gilt nur einmal und läuft ab (spätestens nach einer Stunde), deshalb lässt sich eine alte Signatur
nicht noch einmal verwenden. Das Erteilen und Widerrufen von Freigaben wird für den Vertrag selbst signiert (Domain
`Allotr SpendController`).

---

## Anmeldung und Verbindungen

- Konten lassen sich mit einem E-Mail-Code, Google oder einer Wallet (SIWE, EIP-4361) eröffnen. Ein Konto kann mehrere
  Wallets verknüpfen.
- E-Mail-Codes haben 6 Ziffern, gelten 10 Minuten und funktionieren nur in dem Browser, der sie angefordert hat. Eine
  Panel-Sitzung hält 30 Tage ab der letzten Nutzung, höchstens 90 Tage. Hat dein Konto eine E-Mail-Adresse, schreiben wir
  dir, wenn sich eine Wallet aus einem neuen Browser anmeldet. Auf der Seite Konto kannst du dich überall abmelden.
- KI-Tools verbinden sich über **OAuth 2.1**: PKCE (S256) ist Pflicht, Tokens sind an die MCP-Ressource gebunden
  (RFC 8707), Access-Tokens gelten 1 Stunde, Refresh-Tokens 30 Tage und rotieren bei jeder Nutzung; wird ein altes
  Refresh-Token erneut verwendet, wird die ganze Kette widerrufen (mit 30 Sekunden Spielraum für verlorene Antworten).
  Clients registrieren sich dynamisch (DCR).
- Anmeldeseiten nutzen eine strenge Content Security Policy und lassen sich nicht einbetten. Anfragen, die etwas
  ändern, prüfen Origin und ein CSRF-Token, und die Zahl der Anfragen ist pro IP begrenzt.

---

## Was wir speichern

- **On-chain (öffentlich):** Freigaben, Aufladungen, Gebühren, Widerrufe, Zahlungen.
- **Auf unserem Server (SQLite):** Konten und verknüpfte Wallets, verschlüsselte Agentenschlüssel, Aufgaben und
  Anteile, offene Zustimmungen, Einstellungen, Ausgabenverlauf, Sperrlisten-Einträge, Facilitator-API-Schlüssel (nur
  als SHA-256-Hashes), Webhook-Geheimnisse (verschlüsselt). E-Mail-Codes und Tokens werden nur als Hashes gespeichert.
- **Nicht gespeichert:** deine Wallet-Schlüssel, Kartendaten (es gibt keine Karten).

**Backups:** alle 6 Stunden auf dem verschlüsselten Volume des Servers und einmal am Tag eine Kopie außerhalb des
Hosting-Anbieters. Diese Kopie wird verschlüsselt, bevor sie den Server verlässt, der Schlüssel zum Entschlüsseln liegt
nicht auf dem Server, und nach 30 Tagen wird sie gelöscht.

**Dein Konto löschen:** Das geht auf der Seite Konto mit einer Wallet-Signatur (oder einem E-Mail-Code, wenn keine Wallet
verknüpft ist). Die Agenten-Wallet muss vorher leer sein. Deine E-Mail-Adresse, Wallet-Verknüpfungen, Sitzungen,
Verbindungen und Einstellungen werden gelöscht; Zahlungsdaten bleiben erhalten, aber ohne alles, was sie mit dir verbindet.
Freigaben liegen on-chain; stoppe sie deshalb, bevor du das Konto löschst. Details stehen in der
[Datenschutzerklärung](/de/privacy).

---

<a id="base"></a>

## Welches Netzwerk und was es absichert

Der Vertrag, der Limits, Freigaben und Widerrufe durchsetzt, läuft auf **Base**, einem von Coinbase gebauten Netzwerk,
das auf Ethereum aufsetzt (ein Ethereum-„L2“). Auf Base werden Transaktionen schnell und günstig verarbeitet, die
Garantien kommen aber von Ethereum:

- **Die Daten liegen auf Ethereum:** Die Transaktionsdaten von Base werden auf Ethereum veröffentlicht (EIP-4844-„Blobs“).
  Jeder kann den Zustand von Base daraus neu berechnen.
- **Jeder kann widersprechen:** Den Zustand, den Base an Ethereum meldet, prüft ein Beweissystem, und jeder kann eine
  falsche Behauptung anfechten, ohne um Erlaubnis zu fragen.
- **Abhebungen brauchen keine Erlaubnis:** Jeder kann eine Abhebung von Base nach Ethereum selbst auf Ethereum beweisen
  und abschließen; es gibt eine Wartezeit.

Es gibt Grenzen, die man kennen sollte:

- **Ein Sequencer:** Derzeit legt ein einzelner Sequencer die Reihenfolge der Transaktionen auf Base fest. Er kann Transaktionen verzögern,
  aber nicht für dich signieren oder dein Geld nehmen. Eine ausgelassene Transaktion kann über den Base-Vertrag auf
  Ethereum eingereicht werden und muss dann innerhalb von etwa 12 Stunden auf Base aufgenommen werden.
- **Upgrades:** Die Verträge von Base auf Ethereum können aktualisiert werden. Dafür braucht es Signaturen sowohl von
  Coinbase als auch von einem Security Council, dessen Mitglieder unabhängig von Coinbase sind; keine Seite kann sie
  allein ändern.
- **Reife:** Auf der für L2s üblichen Skala steht Base auf „Stage 1“: Das Beweissystem läuft und ist für alle offen,
  aber ein Security Council kann in Notfällen noch eingreifen.

Unser eigener Vertrag (SpendController) ändert daran nichts: Er hat weder Eigentümer noch Admin, kann nicht geändert
werden, und es liegt kein Geld darin. Solange der Vertrag derselbe bleibt, können weder wir noch sonst jemand seine
Regeln ändern; wie weit du dem Netzwerk selbst vertrauen kannst, hängt von den Punkten oben ab.

Der Dienst läuft auf **Base** mit USDC. Eine separate Testinstallation läuft auf Base Sepolia (`testnet.allotr.xyz`);
das Geld dort ist nicht echt. Details findest du in der Dokumentation von Base: [docs.base.org](https://docs.base.org).

---

## Was dich schützt, wenn etwas schiefgeht

1. **Der Vertrag:** Keine Transaktion kann mehr bewegen, als deine Freigabe erlaubt, egal wer sie sendet. Ein Widerruf
   braucht eine Signatur und wirkt sofort für die Freigabe und alles darunter.
2. **Der MCP-Server:** Aufgabenbudgets, Anteile der Sub-Agenten, Zustimmung bei großen Zahlungen, Pausen bei
   ungewöhnlichem Verhalten.
3. **Der Client:** Der Agent signiert keine Zahlung, die gegen seine Regeln verstößt, und keine Gebühr, die über seiner Obergrenze liegt.

Wären unsere Server morgen weg, wäre dein Geld immer noch in deiner Krypto-Wallet. Du kannst
[Freigaben selbst widerrufen](/de/docs/troubleshooting#eine-freigabe-ohne-uns-stoppen), in einem Block-Explorer (mit etwas
ETH für Gas). Nur der Puffer in der Agenten-Wallet wäre nicht mehr erreichbar, und wie groß der ist, bestimmst du.

## Verkäufer und Zahlungssicherheit

- Kostenpflichtige Aufrufe gehen nur an öffentliche https-Adressen (aufgelöste IPs werden geprüft, und die Verbindung
  geht an diese IP), ohne Weiterleitungen, mit 20 Sekunden Timeout und 1 MB Antwortlimit.
- Agenten bezahlen mit EIP-3009, deshalb kann ein unehrlicher Verkäufer im schlimmsten Fall eine einzige Zahlung
  einbehalten, die der Agent signiert hat. Wiederholungstäter kommen auf die Sperrliste, und wenn genug Konten denselben
  Verkäufer melden, wird er in jedem Tarif für alle markiert.

<a id="settleguard"></a>

## Der Schutzvertrag (SettleGuard)

Der Facilitator sendet manche Zahlungen nicht direkt an USDC, sondern über einen kleinen Vertrag namens SettleGuard, zum Beispiel die erste Zahlung eines Agenten über unseren Facilitator. In einem Block-Explorer steht bei einer solchen Abrechnung diese Adresse statt USDC als Ziel.

| | |
|---|---|
| Base | [`0xcE0004350983ad023eD0D259EC9a4EA78991dc66`](https://basescan.org/address/0xcE0004350983ad023eD0D259EC9a4EA78991dc66) |
| Base Sepolia (Testnetz) | [`0x45bbB1ab65E94CA9D4B720Bc0d2B5B77058aF9CD`](https://sepolia.basescan.org/address/0x45bbB1ab65E94CA9D4B720Bc0d2B5B77058aF9CD) |
| Token | Nur USDC |
| Eigentümer oder Admin | Keiner; der Vertrag lässt sich nicht ändern |
| Quellcode | [Auf Basescan verifiziert](https://basescan.org/address/0xcE0004350983ad023eD0D259EC9a4EA78991dc66#code) (Apache-2.0) |

**Was er tut.** Direkt bevor er eine Zahlung an USDC weitergibt, prüft er drei Dinge: ob das Guthaben des Agenten noch reicht, ob die signierte Zahlung schon benutzt oder widerrufen wurde und ob das zahlende Konto eine gewöhnliche Wallet ist. Schlägt eine dieser Prüfungen fehl, bricht die Transaktion dort ab, und es fließt kein Geld. Eine Zahlung, die nicht durchgehen kann, verbraucht so weniger Gas.

**Was er nicht kann.** In ihm liegt kein Geld, und er verlangt von niemandem eine Ausgabeerlaubnis. Betrag und Empfänger legt die Signatur des Agenten fest; der Vertrag kann sie nicht ändern. Die USDC gehen von der Wallet des Agenten direkt an die Adresse des Verkäufers.

Weder Verkäufer noch Agent müssen etwas tun. Schick kein Geld an diese Adresse: Der Vertrag kann nichts auszahlen, es wäre verloren.

---

## Ein Problem melden

Hast du ein Sicherheitsproblem gefunden? Schreib an [security@allotr.xyz](mailto:security@allotr.xyz); was alles darunter fällt, steht in
unserer [security.txt](https://allotr.xyz/.well-known/security.txt). Bitte teste nicht an Konten oder Geld anderer Leute: Im
Testnetz (`testnet.allotr.xyz`) läuft derselbe Code.

Wenn du glaubst, dass jemand in deinem Konto war, stoppe zuerst deine Freigaben (Seite Wallet), drück dann auf der Seite
Konto auf „Überall abmelden“, trenne deine KI-Tools unter Einstellungen und schreib uns.

Ob die Dienste laufen, siehst du hier: [app.allotr.xyz/status](https://app.allotr.xyz/status).

---

## Lizenzen

Die Bibliotheken, der Vertrag und die Beispiele stehen unter **Apache-2.0**. Gehostete Dienste (MCP-Server, Relay,
Facilitator, Panel) stehen unter **FSL-1.1-ALv2**: Du kannst sie lesen und betreiben, aber nicht als konkurrierenden
gehosteten Dienst anbieten; jede Version wird nach zwei Jahren Apache-2.0. Der Quellcode liegt auf
[GitHub](https://github.com/0xAlpErTunga/allotr).
