---
title: "Pro: Orchestrierung, Verlauf und Warnungen"
description: "9 USDC im Monat. Dein KI-Tool koordiniert Sub-Agenten mit eigenen Anteilen, dazu parallele Aufgaben, Ausgabenverlauf und Warnungen bei ungewöhnlichem Verhalten."
---

Mit Pro lässt du mehrere Agenten zusammenarbeiten. Dein KI-Tool wird zum **Orchestrator**: Es startet eine
Aufgabe, teilt das Budget unter Sub-Agenten auf und behält im Blick, was jeder ausgibt. Alles aus dem Tarif [Nach
Nutzung](/de/docs/agents) gilt weiter; mit Pro kommen die Funktionen unten dazu.

> **Beta:** Während der Beta ist jede Pro-Funktion für jedes Konto kostenlos freigeschaltet.

| | Nach Nutzung | Pro |
|---|---|---|
| Preis | keiner | 9 USDC / Monat |
| Nutzungsgebühr | 0,25 % der Ausgaben | 0,25 % der Ausgaben |
| Erteilen einer Ausgabefreigabe | 0.01 USDC, einmalig | 0.01 USDC, einmalig |
| Transaktionen | unbegrenzt | unbegrenzt |
| Orchestrator: Sub-Agenten mit eigenen Anteilen | – | ✓ |
| Mehrere Aufgaben gleichzeitig | – | ✓ |
| Warnungen bei ungewöhnlichem Verhalten und Pausieren | – | ✓ |
| Ausgabenverlauf im Panel | – | ✓ |
| Verkäuferprüfungen: Sperrliste, gemeinsame Reputation, Modus „nur verifizierte Verkäufer“ | ✓ | ✓ |

---

## So wird Pro bezahlt

Du bezahlst aus deiner Krypto-Wallet, ganz ohne Karte. Du erteilst Allotr eine Ausgabefreigabe über 9 USDC im Monat, und
zwar im selben SpendController-Vertrag, den auch deine Agenten nutzen; eingezogen wird einmal alle 30 Tage. Du kannst
jederzeit auf der Seite **Tarif** (im Profilmenü des Panels) kündigen: Pro bleibt bis zum Ende des bezahlten Zeitraums
aktiv, und es wird nichts mehr berechnet. Schlägt eine Zahlung fehl (weil die Freigabe widerrufen wurde oder in der Wallet zu wenig Geld ist),
bleibt Pro noch 3 Tage aktiv. In dieser Zeit versuchen wir es täglich erneut, danach endet Pro. Deine Agenten machen mit
„Nach Nutzung“ weiter; deine Freigaben, Limits und Rückerstattungen ändern sich nicht.

---

## Der Orchestrator

```
deine Krypto-Wallet ──Freigabe (Limits on-chain)──▶ Orchestrator (dein KI-Tool, über Allotr MCP)
                                                     ├─ Anteil ─▶ Sub-Agent A ──x402──▶ beliebige kostenpflichtige API
                                                     ├─ Anteil ─▶ Sub-Agent B ──x402──▶ beliebige kostenpflichtige API
                                                     └─ Anteil ─▶ Sub-Agent C ──x402──▶ beliebige kostenpflichtige API
```

Nenn deinem KI-Tool die Aufgabe, das Budget und die Zahl der Sub-Agenten, die es nutzen soll, zum Beispiel: *„Recherchiere
diese drei Firmen mit kostenpflichtigen Datenquellen. Budget 0.10 USDC, nutze bis zu drei Sub-Agenten.“* Zusätzlich zu
den üblichen Tools nutzt es dann:

| Tool | Was es macht |
|---|---|
| `allocate_budget` | gibt einem Sub-Agenten einen Anteil am Aufgabenbudget |
| `paid_fetch` mit `agent` | bezahlt im Namen des angegebenen Sub-Agenten, aus dessen Anteil |
| `release_budget` | nimmt den ungenutzten Anteil eines Sub-Agenten zurück, damit er an einen anderen gehen kann |
| `check_budget` | Ausgaben pro Sub-Agent: Zahlungen, verschiedene Verkäufer, meistgekaufte Inhalte und was übrig ist |

- **Anteile sind kostenlos.** Es sind Limits im MCP-Server, keine On-Chain-Freigaben. Budget aufzuteilen und zu
  verschieben kostet deshalb nichts.
- **Das Modell teilt auf, der Server setzt durch.** Das LLM entscheidet, wer wie viel bekommt; der MCP-Server lehnt jede
  Zahlung über dem Anteil eines Sub-Agenten ab, und über allem steht weiterhin die Grenze der On-Chain-Freigabe.
- Die Sub-Agenten kommen aus der Sub-Agenten-Funktion, die dein KI-Tool selbst mitbringt. Sie teilen sich eine
  MCP-Verbindung, deshalb sind Anteile nur eine logische Aufteilung; die eigentliche Sicherheitsgrenze ist deine
  Freigabe.

## Mehrere Aufgaben gleichzeitig

Mehrere Chats desselben Kontos können gleichzeitig je eine Aufgabe ausführen (standardmäßig bis zu 10). Jede Aufgabe hat
ihre eigene Nummer, ihr eigenes Budget und ihre eigenen Anteile; dabei kommt nichts durcheinander. Alle greifen auf
dieselbe Freigabe und denselben Puffer zu. Eine Aufgabe kann bis zu 50 Sub-Agenten haben.

---

## Warnungen bei ungewöhnlichem Verhalten

Der MCP-Server beobachtet jeden Sub-Agenten und informiert den Orchestrator (und dich, im Panel unter
**Aktivität → Zustimmungen**):

- **Information:** Ein Sub-Agent hat 50 %, 80 % oder 100 % seines Anteils ausgegeben, derselbe Inhalt wurde innerhalb
  von 10 Minuten von 3 verschiedenen Adressen gekauft, dieselbe URL wurde innerhalb von 10 Minuten 5-mal gekauft, oder
  es gab 30 Anfragen in 60 Sekunden.
- **Pause:** 3 Versuche innerhalb von 10 Minuten, den Anteil zu überschreiten, 3 Zahlungen, die innerhalb von
  10 Minuten nicht abgerechnet wurden, oder eine Zahlung an einen Verkäufer, für den auf der Sperrliste Verstöße
  vermerkt sind. Die Zahlungen eines pausierten Sub-Agenten warten auf deine Zustimmung; fortsetzen kannst du ihn im
  Panel.
- **Zustimmung beim Anteil (optional, standardmäßig aus; unter Einstellungen):** Würde ein Sub-Agent mit einer Zahlung
  einen von dir gewählten Prozentsatz seines Anteils überschreiten, wartet sie auf deine Zustimmung. Hast du zugestimmt,
  ist der Rest dieses Anteils für die Aufgabe freigegeben.

## Ausgabenverlauf

Auf der Seite **Aktivität** siehst du deine Aufgaben und was dabei jeweils gekauft wurde, dazu jede Aufladung und Rückerstattung. Du
kannst nach Datum, Website, Sub-Agent und Aufgabe filtern und zu jeder Zahlung die Transaktion öffnen.

## Verkäuferprüfungen

Verkäuferprüfungen sind nicht Teil von Pro: Deine eigene Sperrliste, die gemeinsame Reputation und der Modus „nur
verifizierte Verkäufer“ funktionieren in jedem Tarif. Beschrieben sind sie unter [Zustimmungen und
Schutz](/de/docs/agents/safeguards).

---

## Gebühren bei Pro

| | Pro |
|---|---|
| Abo | 9 USDC / Monat |
| Nutzungsgebühr (das Relay sendet die Aufladungen und zahlt das Gas) | 0,25 % dessen, was die Agenten ausgeben, ohne Minimum |
| Erteilen einer Ausgabefreigabe (einmal pro Freigabe) | 0.01 USDC |
| Widerrufe | kostenlos |
| Rückerstattungen | kostenlos, sobald die seit der letzten Rückerstattung gezahlten Gebühren 0.01 USDC erreichen (4 USDC Ausgaben); darunter wird die Differenz von der Rückerstattung abgezogen, zusammen mit einer noch offenen Nutzungsgebühr |

Die Nutzungsgebühr ist in beiden Tarifen gleich: 10 USDC Ausgaben kosten 0.025 USDC. Mit dem Abo bezahlst du die
Funktionen oben.
