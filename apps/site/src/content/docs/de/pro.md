---
title: "Pro: Orchestrierung, Verlauf und Warnungen"
description: "9 USDC im Monat. Dein KI-Tool koordiniert Subagenten mit eigenen Anteilen, dazu parallele Aufgaben, Ausgabenverlauf und Warnungen bei ungewöhnlichem Verhalten."
order: 2
group: agents
---

Pro ist dafür da, mehrere Agenten zusammen laufen zu lassen. Dein KI-Tool wird zum **Orchestrator**: Es startet eine
Aufgabe, teilt das Budget unter Subagenten auf und behält im Blick, was jeder ausgibt. Alles aus
[Nach Nutzung](/de/docs/agents) gilt weiter; Pro fügt die Funktionen unten hinzu.

> **Beta:** Während der Beta ist jede Pro-Funktion für jedes Konto kostenlos freigeschaltet.

| | Nach Nutzung | Pro |
|---|---|---|
| Preis | keiner | 9 USDC / Monat |
| Nutzungsgebühr | 0,25 % der Ausgaben | 0,25 % der Ausgaben |
| Erteilen einer Ausgabefreigabe | 0.01 USDC, einmalig | 0.01 USDC, einmalig |
| Transaktionen | unbegrenzt | unbegrenzt |
| Orchestrator: Subagenten mit eigenen Anteilen | – | ✓ |
| Mehrere Aufgaben gleichzeitig | – | ✓ |
| Warnungen bei ungewöhnlichem Verhalten und Pausieren | – | ✓ |
| Ausgabenverlauf im Panel | – | ✓ |
| Verkäuferprüfungen: Sperrliste, gemeinsame Reputation, Modus nur verifizierte Verkäufer | ✓ | ✓ |

---

## So wird Pro bezahlt

Du bezahlst aus deiner Krypto-Wallet, ganz ohne Karte. Du gibst Allotr eine Ausgabefreigabe von 9 USDC im Monat im
selben SpendController-Vertrag, den deine Agenten nutzen, und sie wird alle 30 Tage einmal eingezogen. Du kannst
jederzeit auf der Seite **Tarif** (im Profilmenü des Panels) kündigen: Pro bleibt bis zum Ende des bezahlten Zeitraums,
und es wird nichts weiter berechnet. Schlägt eine Zahlung fehl (die Freigabe wurde widerrufen oder die Wallet ist knapp),
bleibt Pro noch 3 Tage aktiv, während wir es täglich erneut versuchen, und endet dann. Deine Agenten machen mit „Nach
Nutzung" weiter; deine Freigaben, Limits und Rückerstattungen ändern sich nicht.

---

## Der Orchestrator

```
deine Krypto-Wallet ──Freigabe (Limits on-chain)──▶ Orchestrator (dein KI-Tool, über Allotr MCP)
                                                     ├─ Anteil ─▶ Subagent A ──x402──▶ beliebige kostenpflichtige API
                                                     ├─ Anteil ─▶ Subagent B ──x402──▶ beliebige kostenpflichtige API
                                                     └─ Anteil ─▶ Subagent C ──x402──▶ beliebige kostenpflichtige API
```

Gib deinem KI-Tool eine Aufgabe, ein Budget und wie viele Subagenten es nutzen soll, zum Beispiel: *„Recherchiere
diese drei Firmen mit kostenpflichtigen Datenquellen. Budget 0.10 USDC, nutze bis zu drei Subagenten."* Zusätzlich zu
den Grund-Tools verwendet es:

| Tool | Was es macht |
|---|---|
| `allocate_budget` | gibt einem Subagenten einen Anteil am Aufgabenbudget |
| `paid_fetch` mit `agent` | bezahlt als benannter Subagent, aus dessen Anteil |
| `release_budget` | nimmt den ungenutzten Anteil eines Subagenten zurück, damit er an einen anderen gehen kann |
| `check_budget` | Ausgaben pro Subagent: Zahlungen, verschiedene Verkäufer, meistgekaufte Inhalte, was übrig ist |

- **Anteile sind kostenlos.** Sie sind Limits im MCP-Server, keine On-Chain-Freigaben, deshalb kostet das Aufteilen und
  Verschieben von Budget nichts.
- **Das Modell teilt auf, der Server setzt durch.** Das LLM entscheidet, wer wie viel bekommt; der MCP-Server lehnt jede
  Zahlung über dem Anteil eines Subagenten ab, und die On-Chain-Freigabe begrenzt weiterhin alles.
- Subagenten sind die eigene Subagenten-Funktion deines KI-Tools. Sie teilen sich eine MCP-Verbindung, deshalb sind
  Anteile eine logische Aufteilung; die echte Sicherheitsgrenze ist deine Freigabe.

## Mehrere Aufgaben gleichzeitig

Verschiedene Chats im selben Konto können jeweils gleichzeitig eine Aufgabe ausführen (standardmäßig bis zu 10). Jede
Aufgabe hat ihre eigene Nummer, ihr eigenes Budget und eigene Anteile, und sie vermischen sich nicht. Alle greifen auf
dieselbe Freigabe und denselben Puffer zu. Eine Aufgabe kann bis zu 50 Subagenten haben.

---

## Warnungen bei ungewöhnlichem Verhalten

Der MCP-Server beobachtet jeden Subagenten und informiert den Orchestrator (und dich, im Panel unter
**Aktivität → Zustimmungen**):

- **Information:** Ein Subagent hat 50 %, 80 % und 100 % seines Anteils ausgegeben; derselbe Inhalt wurde innerhalb von
  10 Minuten von 3 verschiedenen Adressen gekauft; dieselbe URL 5-mal in 10 Minuten; 30 Anfragen in 60 Sekunden.
- **Pause:** 3 Versuche, den Anteil innerhalb von 10 Minuten zu überschreiten, 3 Zahlungen, die innerhalb von
  10 Minuten nicht abgerechnet wurden, oder eine Zahlung an einen Verkäufer mit Sperrlisten-Strikes. Die Zahlungen eines
  pausierten Subagenten warten auf deine Zustimmung; du setzt ihn im Panel fort.
- **Zustimmung beim Anteil (optional, standardmäßig aus; unter Einstellungen):** Jede Zahlung, die einen Subagenten über
  einen von dir gewählten Prozentsatz seines Anteils bringen würde, wartet auf deine Zustimmung. Ist sie erteilt, ist der
  Rest dieses Anteils für die Aufgabe freigegeben.

## Ausgabenverlauf

Die Seite **Aktivität** listet deine Aufgaben mit dem, was jede gekauft hat, dazu jede Aufladung und Rückerstattung. Du
kannst nach Datum, Website, Subagent und Aufgabe filtern und zu jeder Zahlung die Transaktion öffnen.

## Verkäuferprüfungen

Verkäuferprüfungen sind nicht Teil von Pro: Deine eigene Sperrliste, das gemeinsame Reputationsnetz und der Modus nur
verifizierte Verkäufer funktionieren in jedem Plan. Sie sind unter
[Schutzmechanismen in jedem Plan](/de/docs/agents#schutzmechanismen-in-jedem-plan) beschrieben.

---

## Gebühren bei Pro

| | Pro |
|---|---|
| Abo | 9 USDC / Monat |
| Nutzungsgebühr (das Relay sendet die Aufladungen und zahlt das Gas) | 0,25 % dessen, was die Agenten ausgeben, kein Minimum |
| Erteilen einer Ausgabefreigabe (einmal pro Freigabe) | 0.01 USDC |
| Widerrufe | kostenlos |
| Rückerstattungen | kostenlos, sobald die seit der letzten Rückerstattung gezahlten Gebühren 0.01 USDC erreichen (4 USDC Ausgaben); darunter wird die Differenz von der Rückerstattung abgezogen, zusammen mit einer noch offenen Nutzungsgebühr |

Die Nutzungsgebühr ist in beiden Plänen gleich: 10 USDC Ausgaben kosten 0.025 USDC. Das Abo bezahlt die Funktionen
oben.
