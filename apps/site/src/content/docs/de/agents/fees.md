---
title: "Gebühren für Agenten"
description: "0,25 % der Ausgaben deiner Agenten und 0.01 USDC pro Limit. Was wann berechnet wird und was nicht."
---

| | Nach Nutzung |
|---|---|
| Nutzungsgebühr (das Relay sendet die Aufladungen aus deiner Freigabe an die Agenten-Wallet und zahlt das Gas) | 0,25 % dessen, was der Agent ausgibt, kein Minimum |
| Erteilen einer Ausgabefreigabe (einmal pro Freigabe) | 0.01 USDC |
| Widerrufe | kostenlos |
| Rückerstattungen | kostenlos, sobald die seit der letzten Rückerstattung gezahlten Gebühren 0.01 USDC erreichen (4 USDC Ausgaben); darunter wird die Differenz von der Rückerstattung abgezogen, zusammen mit einer noch offenen Nutzungsgebühr |
| Transaktionen, die du selbst sendest | kostenlos (du zahlst das Gas) |
| Anzahl der Transaktionen | unbegrenzt |

<a id="example"></a>

## Ein Beispiel

Du gibst ein Limit, und deine Agenten kaufen in einem Monat 1.000 Antworten zu je 0.01 USDC:

| | |
|---|---|
| An Verkäufer bezahlt | 10 USDC |
| Nutzungsgebühr, 0,25 % | 0.025 USDC |
| Limit erstellen | 0.01 USDC |
| **Gesamt** | **10.035 USDC** |

<a id="when"></a>

## Wann die Nutzungsgebühr eingezogen wird

Die Nutzungsgebühr fällt nur auf Geld an, das der Agent tatsächlich an Dienste auszahlt: 10 USDC Ausgaben kosten
0.025 USDC. Geld, das in der Agenten-Wallet wartet, und Geld, das an dich zurückgeht, kostet nichts. Das Relay liest die
Überweisungen, die die Wallet des Agenten verlassen, aus der Chain (was an dich zurückgeht, zählt nicht, egal wer es
sendet) und zieht 0,25 % vom Rest bei der nächsten Aufladung aus deiner Freigabe ein. Hörst du auf und der Rest wird
zurückerstattet, wird ein noch offener Teil von der Rückerstattung abgezogen.

<a id="check"></a>

## So kannst du es prüfen

Jede Gebühr und ihr Empfänger stehen in der signierten Nachricht und sind on-chain sichtbar, und eine Gebühr, die aus
deiner Freigabe kommt, zählt gegen deren Limits (außer den 0.01 USDC für das Erstellen). Der Satz selbst steht nicht im
Vertrag: Wir legen ihn fest und kündigen Änderungen mindestens 30 Tage vorher an ([Nutzungsbedingungen](/de/terms)). Zur
Sicherheit weigert sich unsere Software, eine Nutzungsgebühr über 1 % der Ausgaben zu signieren.

<div class="note">

Verkäufer zahlen eine andere Gebühr: [Gebühren und Kredit](/de/docs/sellers/fees). Pro kostet nach der Beta 9 USDC im Monat: [Pro](/de/docs/pro).

</div>
